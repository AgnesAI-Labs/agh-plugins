// AGH community plugin: MCP Apps host.
//
// Upstream (the host plugin in the source snapshot) connected one
// MCP server that declares the `io.modelcontextprotocol/ui` extension, registered
// every server tool on the host tool registry with `_meta` intact, rendered the
// card HTML in a sandboxed iframe through the `tool.call.toolview` slot, and
// proxied card `postMessage` traffic (`ui/initialize`, `tools/call`,
// `resources/read`, `ui/update-model-context`, `ui/message`) to an HTTP bridge
// route `/mcp-apps/<serverName>/bridge`.
//
// AGH has no embeddable conversation web view for community plugins, so the same
// protocol is exposed through the surfaces AGH does provide:
//
//   tools    mcp_apps_host_status   configuration and reachability report
//            mcp_apps_list_tools    tools/list with `_meta.ui` preserved
//            mcp_apps_call_tool     tools/call with `_meta.ui` preserved
//            mcp_apps_render_card   the CSP-carrying card document the iframe got
//            mcp_apps_bridge        the card-side JSON-RPC methods, gated the same way
//   skills   mcp-apps-host         configuration + card protocol conventions
//
// One connection per process, opened on first use, so an unconfigured or
// unreachable server only produces readable error text at call time.

import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  McpError,
  UI_EXTENSION,
  UI_MIME,
  PROTOCOL_VERSION,
  openSession,
  listTools,
  listResources,
  readResource,
  callTool,
} from './lib/mcp-client.mjs'
import {
  buildCardDocument,
  callToolResultShape,
  describeUi,
  extractText,
  isUiUri,
  parseToolArguments,
  publicToolName,
  readSessionId,
  resolveUiPayload,
} from './lib/cards.mjs'

const ROOT = dirname(fileURLToPath(import.meta.url))
const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const DEFAULT_TOOL_CALL_TIMEOUT_MS = 60_000
const MAX_TEXT_CHARS = 60_000
const MAX_CARD_CHARS = 400_000
const MAX_JSON_CHARS = 4_000
const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/

const CONFIG_HINT =
  'Set MCP_APPS_SERVER_NAME plus MCP_APPS_COMMAND (stdio) or MCP_APPS_URL (streamable-http) in the host environment, ' +
  'or pass the same fields as the plugin config object.'

// ── TypeBox schemas ────────────────────────────────────────────────────────

const str = (description, options = {}) => ({ [Kind]: 'String', type: 'string', description, ...options })
const optional = (schema) => ({ ...schema, [Optional]: 'Optional' })
const bool = (description) => optional({ [Kind]: 'Boolean', type: 'boolean', description })
const int = (description) => optional({ [Kind]: 'Integer', type: 'integer', minimum: 1000, description })
const objectSchema = (properties, options = {}) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  additionalProperties: false,
  ...options,
})

/** Free-form JSON object argument (a server tool's own argument bag). */
const jsonObject = (description) => optional({ [Kind]: 'Object', type: 'object', additionalProperties: true, description })

const statusParameters = objectSchema({
  probe: bool('Also connect to the configured server and report its tool count.'),
})

const listToolsParameters = objectSchema({
  includeResources: bool('Include the server resources/list entries (the ui:// card documents).'),
  includeSchemas: bool('Include each tool input schema (large for wide servers).'),
  publicNames: bool('Add the mcp__<serverName>__<tool> name each tool maps to. Defaults to true.'),
})

const callToolParameters = objectSchema({
  name: str('Raw MCP tool name exactly as listed by the server (not the public mcp__ prefixed form).'),
  arguments: jsonObject('Arguments object passed through to the server tool unchanged.'),
  includeCard: bool('Include the full card document in the reply instead of a one-line card summary.'),
  timeoutMs: int('Per-call timeout in milliseconds.'),
})

const renderCardParameters = objectSchema({
  uri: optional(str('ui:// resource holding the card HTML (referenced form).')),
  tool: optional(str('Server tool whose result or definition carries the card payload.')),
  arguments: jsonObject('Arguments used when `tool` is given. Defaults to an empty object.'),
  timeoutMs: int('Per-call timeout in milliseconds.'),
})

const bridgeParameters = objectSchema({
  method: {
    [Kind]: 'String',
    type: 'string',
    enum: ['ui/initialize', 'tools/list', 'tools/call', 'resources/read', 'ui/update-model-context', 'ui/message'],
    description: 'Card-side JSON-RPC method the iframe would have posted to the host.',
  },
  params: jsonObject('Parameters exactly as the card would send them (name/arguments, uri, text, sessionId).'),
  callId: optional(str('Card/tool-call identity used to stage ui/update-model-context for the next ui/message.')),
  tool: optional(str('Server tool that produced the card, used to rebuild the ui/initialize handshake payload.')),
  arguments: jsonObject('Arguments of the original tool call, replayed in ui/notifications/tool-input.'),
})

const READ_META = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true }
const OPEN_READ_META = { isReadOnly: true, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true }
const WRITE_META = { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true }

// ── Configuration ──────────────────────────────────────────────────────────

function parseJsonEnv(raw, label) {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw === 'object') return raw
  try {
    const parsed = JSON.parse(String(raw))
    return parsed && typeof parsed === 'object' ? parsed : undefined
  } catch {
    throw new McpError(`${label} must be a JSON object, got: ${String(raw).slice(0, 120)}`)
  }
}

function parseArgs(raw) {
  if (Array.isArray(raw)) return raw.map(String)
  if (typeof raw !== 'string' || raw.trim() === '') return []
  const trimmed = raw.trim()
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      return Array.isArray(parsed) ? parsed.map(String) : []
    } catch {
      return []
    }
  }
  return trimmed.split(/\s+/).filter((part) => part !== '')
}

/** Resolve one setting from the config object first, then the environment. */
function pick(config, key, envKey, fallback) {
  const fromConfig = config?.[key]
  if (fromConfig !== undefined && fromConfig !== null && fromConfig !== '') return fromConfig
  const fromEnv = process.env[envKey]
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv
  return fallback
}

/** Effective connection settings (never throws for a partial config). */
function readSettings(config = {}) {
  const transportRaw = String(pick(config, 'transport', 'MCP_APPS_TRANSPORT', 'stdio')).toLowerCase()
  const transport = transportRaw === 'streamable-http' || transportRaw === 'http' ? 'streamable-http' : 'stdio'
  const timeoutRaw = Number(pick(config, 'toolCallTimeoutMs', 'MCP_APPS_TOOL_TIMEOUT_MS', DEFAULT_TOOL_CALL_TIMEOUT_MS))
  const headers = parseJsonEnv(pick(config, 'headers', 'MCP_APPS_HEADERS', undefined), 'MCP_APPS_HEADERS') ?? {}
  const childEnv = parseJsonEnv(pick(config, 'env', 'MCP_APPS_ENV', undefined), 'MCP_APPS_ENV') ?? {}
  return {
    transport,
    serverName: String(pick(config, 'serverName', 'MCP_APPS_SERVER_NAME', '')),
    command: String(pick(config, 'command', 'MCP_APPS_COMMAND', '')),
    args: parseArgs(pick(config, 'args', 'MCP_APPS_ARGS', [])),
    cwd: String(pick(config, 'cwd', 'MCP_APPS_CWD', '')),
    url: String(pick(config, 'url', 'MCP_APPS_URL', '')),
    headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, String(v)])),
    env: Object.fromEntries(Object.entries(childEnv).map(([k, v]) => [k, String(v)])),
    toolCallTimeoutMs: Number.isFinite(timeoutRaw) && timeoutRaw >= 1_000 ? timeoutRaw : DEFAULT_TOOL_CALL_TIMEOUT_MS,
  }
}

/** Why this configuration cannot be used, or null when it is complete. */
function settingsProblem(settings) {
  if (settings.serverName === '') return `no MCP Apps server configured: serverName is empty. ${CONFIG_HINT}`
  if (!SERVER_NAME_PATTERN.test(settings.serverName)) {
    return `serverName "${settings.serverName}" must match ${String(SERVER_NAME_PATTERN)} (it also prefixes tool names and the card route).`
  }
  if (settings.transport === 'stdio' && settings.command === '') {
    return `transport is stdio but command is empty. ${CONFIG_HINT}`
  }
  if (settings.transport === 'streamable-http' && settings.url === '') {
    return `transport is streamable-http but url is empty. ${CONFIG_HINT}`
  }
  return null
}

function describeCommand(settings) {
  const args = settings.args.length > 0 ? ` ${settings.args.join(' ')}` : ''
  return `${settings.command}${args}`
}

// ── Connection lifecycle ───────────────────────────────────────────────────

/** One live session per process, keyed by the settings that produced it. */
const connection = { session: null, key: null, settings: null }

function connectionKey(settings) {
  return JSON.stringify(settings)
}

async function acquireSession(settings, { signal } = {}) {
  const problem = settingsProblem(settings)
  if (problem !== null) throw new McpError(problem)
  const key = connectionKey(settings)
  if (connection.session !== null && connection.key === key && connection.session.closed !== true) {
    return connection.session
  }
  if (connection.session !== null) {
    await connection.session.close().catch(() => {})
    connection.session = null
    connection.key = null
  }
  const session = await openSession(settings, { timeoutMs: settings.toolCallTimeoutMs, signal })
  connection.session = session
  connection.key = key
  connection.settings = settings
  return session
}

/** Run one operation against the connection, converting failures to McpError text. */
async function withServer(settings, signal, operation) {
  let session
  try {
    session = await acquireSession(settings, { signal })
    return await operation(session)
  } catch (error) {
    if (error instanceof McpError) throw error
    const reason = error instanceof Error ? error.message : String(error)
    const target = settings.transport === 'stdio' ? describeCommand(settings) : settings.url
    throw new McpError(`could not use MCP Apps server "${settings.serverName}" (${target}): ${reason}`)
  }
}

/** Drop a broken connection so the next call reconnects. */
function discardSession() {
  const session = connection.session
  connection.session = null
  connection.key = null
  if (session !== null) void session.close().catch(() => {})
}

// ── Result helpers ─────────────────────────────────────────────────────────

function text(value) {
  const body = typeof value === 'string' ? value : String(value)
  return { content: [{ type: 'text', text: body.slice(0, MAX_TEXT_CHARS) }] }
}

function failure(message, hint) {
  const body = hint ? `${message}\nNext: ${hint}` : message
  return { content: [{ type: 'text', text: body.slice(0, MAX_TEXT_CHARS) }], isError: true }
}

function clipJson(value, limit = MAX_JSON_CHARS) {
  let serialized
  try {
    serialized = JSON.stringify(value, null, 2)
  } catch {
    return '[unserializable value]'
  }
  if (typeof serialized !== 'string') return '[no value]'
  return serialized.length > limit ? `${serialized.slice(0, limit)}\n… (${serialized.length - limit} more characters)` : serialized
}

/** Strip the HTML out of a `_meta.ui` payload before printing it. */
function withoutHtml(ui) {
  if (!ui || typeof ui !== 'object') return ui
  const copy = { ...ui }
  if (copy.resource && typeof copy.resource === 'object' && typeof copy.resource.text === 'string') {
    copy.resource = { ...copy.resource, text: `[${copy.resource.text.length} characters of HTML — call mcp_apps_render_card to read it]` }
  }
  return copy
}

// ── Tool implementations ───────────────────────────────────────────────────

async function hostStatus(settings, args, signal) {
  const problem = settingsProblem(settings)
  const target = settings.transport === 'stdio' ? describeCommand(settings) : settings.url
  const demoServer = join(ROOT, 'demo', 'server.mjs')
  const lines = [
    'MCP Apps host',
    `transport: ${settings.transport}`,
    `serverName: ${settings.serverName === '' ? '(unset)' : settings.serverName}`,
    `${settings.transport === 'stdio' ? 'command' : 'url'}: ${target === '' ? '(unset)' : target}`,
    `toolCallTimeoutMs: ${settings.toolCallTimeoutMs}`,
    `ui extension capability: ${UI_EXTENSION} (mimeTypes: ${UI_MIME})`,
    `state: ${problem === null ? 'configured' : 'not configured'}`,
    `connection: ${connection.session !== null ? `open (${connection.session.transport})` : 'idle (opened on first call)'}`,
  ]
  if (problem !== null) lines.push(`problem: ${problem}`)
  if (settings.transport === 'stdio' && settings.command !== '') {
    lines.push(`command is on PATH or absolute: ${existsSync(settings.command) || !isAbsolute(settings.command) ? 'yes' : 'no'}`)
    if (settings.cwd !== '') lines.push(`cwd: ${settings.cwd}`)
  }
  lines.push(`bundled demo server: ${existsSync(demoServer) ? demoServer : 'missing'}`)
  lines.push('', 'Environment variables: MCP_APPS_TRANSPORT, MCP_APPS_SERVER_NAME, MCP_APPS_COMMAND, MCP_APPS_ARGS, MCP_APPS_CWD, MCP_APPS_ENV, MCP_APPS_URL, MCP_APPS_HEADERS, MCP_APPS_TOOL_TIMEOUT_MS.')

  if (problem === null && args?.probe === true) {
    try {
      const summary = await withServer(settings, signal, async (session) => {
        const tools = await listTools(session, { signal })
        const cards = tools.filter((tool) => tool.meta?.ui !== undefined).length
        return `${tools.length} tool(s), ${cards} with a card payload; server ${session.serverInfo?.name ?? '(unknown)'} ${session.serverInfo?.version ?? ''}`.trim()
      })
      lines.push(`probe: ok — ${summary}`)
    } catch (error) {
      lines.push(`probe: failed — ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return text(lines.join('\n'))
}

async function toolsListing(settings, args, signal) {
  return withServer(settings, signal, async (session) => {
    const tools = await listTools(session, { signal })
    const showPublicNames = args?.publicNames !== false
    const lines = [
      `MCP Apps server "${settings.serverName}" — ${tools.length} tool(s) discovered`,
      `server: ${session.serverInfo?.name ?? '(unknown)'} ${session.serverInfo?.version ?? ''}`.trim(),
      '',
    ]
    for (const tool of tools) {
      const ui = tool.meta?.ui
      const form = ui?.resourceUri !== undefined ? `referenced(${ui.resourceUri})` : ui !== undefined ? 'declared' : 'none'
      const publicName = showPublicNames ? ` → ${publicToolName(settings.serverName, tool.name)}` : ''
      lines.push(`- ${tool.name}${publicName}`)
      if (tool.description !== '') lines.push(`  description: ${tool.description.split('\n')[0].slice(0, 300)}`)
      lines.push(`  card: ${form}`)
      if (args?.includeSchemas === true) lines.push(`  inputSchema: ${clipJson(tool.inputSchema, 2_000)}`)
    }
    if (args?.includeResources === true) {
      const resources = await listResources(session, { signal })
      lines.push('', `resources: ${resources.length}`)
      for (const resource of resources) {
        lines.push(`- ${resource.uri}${resource.name !== '' ? ` (${resource.name})` : ''}${resource.mimeType ? ` [${resource.mimeType}]` : ''}`)
      }
    }
    return text(lines.join('\n'))
  })
}

async function callServerTool(settings, args, signal) {
  const rawName = typeof args?.name === 'string' ? args.name.trim() : ''
  if (rawName === '') return failure('name is required: pass the raw MCP tool name from mcp_apps_list_tools.')
  const timeoutMs = Number.isFinite(args?.timeoutMs) ? Math.max(1_000, Number(args.timeoutMs)) : settings.toolCallTimeoutMs
  return withServer(settings, signal, async (session) => {
    const tools = await listTools(session, { signal })
    const definition = tools.find((tool) => tool.name === rawName)
    if (definition === undefined) {
      const names = tools.map((tool) => tool.name).join(', ')
      return failure(`tool "${rawName}" is not provided by server "${settings.serverName}".`, names === '' ? 'The server listed no tools.' : `Known tools: ${names}`)
    }
    const callArgs = args?.arguments && typeof args.arguments === 'object' ? args.arguments : {}
    const result = await callTool(session, rawName, callArgs, { signal, timeoutMs })
    const body = extractText(result.content, rawName)
    if (result.isError === true) return { content: [{ type: 'text', text: body.slice(0, MAX_TEXT_CHARS) }], isError: true }

    const payload = await resolveUiPayload({
      result,
      toolMeta: definition.meta,
      readUiResource: (uri) => (isUiUri(uri) ? readResource(session, uri, { signal }).catch(() => undefined) : Promise.resolve(undefined)),
    })
    const sections = [body]
    if (payload !== undefined) {
      if (args?.includeCard === true) {
        const html = payload.ui?.resource?.text
        if (typeof html === 'string') {
          const card = buildCardDocument({
            html,
            csp: payload.ui?.csp,
            uri: payload.ui?.resource?.uri,
            mimeType: payload.ui?.resource?.mimeType,
          })
          sections.push(
            '',
            `<!-- MCP Apps card (${describeUi(payload)}) — sandbox="${card.sandbox}", CSP: ${card.csp} -->`,
            card.document.slice(0, MAX_CARD_CHARS),
          )
        } else {
          sections.push('', `MCP Apps card: ${describeUi(payload)} (no inline HTML available)`)
        }
      } else {
        sections.push('', `MCP Apps card: ${describeUi(payload)}`)
        sections.push('Full `_meta.ui` (HTML elided):', clipJson(withoutHtml(payload.ui), 2_000))
        sections.push('Read the renderable document with mcp_apps_render_card.')
      }
    }
    if (result.structuredContent !== undefined) {
      sections.push('', 'structuredContent:', clipJson(result.structuredContent))
    }
    return text(sections.join('\n'))
  })
}

async function renderCard(settings, args, signal) {
  const uri = typeof args?.uri === 'string' ? args.uri.trim() : ''
  const toolName = typeof args?.tool === 'string' ? args.tool.trim() : ''
  if (uri === '' && toolName === '') return failure('pass either uri (a ui:// resource) or tool (the server tool that produced the card).')
  if (uri !== '' && !isUiUri(uri)) {
    return failure(`resource ${uri} is not accessible from a card: only ui:// URIs are allowed.`)
  }
  return withServer(settings, signal, async (session) => {
    if (uri !== '') {
      const resource = await readResource(session, uri, { signal })
      if (resource === undefined) return failure(`resource ${uri} returned no text content.`)
      const card = buildCardDocument({ html: resource.text, uri: resource.uri, mimeType: resource.mimeType })
      return text(
        [
          `MCP Apps card from ${resource.uri} (${card.mimeType})`,
          `sandbox="${card.sandbox}"`,
          `Content-Security-Policy: ${card.csp}`,
          '',
          card.document.slice(0, MAX_CARD_CHARS),
        ].join('\n'),
      )
    }
    const tools = await listTools(session, { signal })
    const definition = tools.find((tool) => tool.name === toolName)
    if (definition === undefined) {
      return failure(`tool "${toolName}" is not provided by server "${settings.serverName}".`)
    }
    const result = await callTool(session, toolName, args?.arguments && typeof args.arguments === 'object' ? args.arguments : {}, {
      signal,
      timeoutMs: Number.isFinite(args?.timeoutMs) ? Math.max(1_000, Number(args.timeoutMs)) : settings.toolCallTimeoutMs,
    })
    const payload = await resolveUiPayload({
      result,
      toolMeta: definition.meta,
      readUiResource: (resourceUri) => (isUiUri(resourceUri) ? readResource(session, resourceUri, { signal }).catch(() => undefined) : Promise.resolve(undefined)),
    })
    if (payload === undefined) {
      return failure(`tool "${toolName}" returned no MCP Apps payload (no result _meta.ui and no definition _meta.ui).`)
    }
    const html = payload.ui?.resource?.text
    if (typeof html !== 'string') {
      return failure(`tool "${toolName}" declares a card (${describeUi(payload)}) but its HTML could not be resolved.`)
    }
    const card = buildCardDocument({
      html,
      csp: payload.ui?.csp,
      uri: payload.ui?.resource?.uri,
      mimeType: payload.ui?.resource?.mimeType,
    })
    return text(
      [
        `MCP Apps card for tool "${toolName}" (${describeUi(payload)})`,
        `sandbox="${card.sandbox}"`,
        `Content-Security-Policy: ${card.csp}`,
        '',
        card.document.slice(0, MAX_CARD_CHARS),
      ].join('\n'),
    )
  })
}

/** Staged `ui/update-model-context` text per card call (upstream `_stagedContext`). */
const stagedContext = new Map()

async function bridge(settings, args, signal) {
  const method = typeof args?.method === 'string' ? args.method : ''
  const params = args?.params && typeof args.params === 'object' ? args.params : {}
  const callId = typeof args?.callId === 'string' && args.callId !== '' ? args.callId : 'default'
  const reply = (result, extra = {}) => text(clipJson({ jsonrpc: '2.0', id: null, result, ...extra }, MAX_TEXT_CHARS - 200))
  const replyError = (code, message) => failure(`JSON-RPC error ${code}: ${message}`)

  if (method === 'ui/update-model-context') {
    const staged = typeof params.text === 'string' ? params.text : params.content
    if (typeof staged !== 'string' || staged.trim() === '') return replyError(-32602, 'missing or invalid text')
    stagedContext.set(callId, staged)
    return reply({})
  }

  if (method === 'ui/message') {
    const message = typeof params.text === 'string' ? params.text : ''
    if (message.trim() === '') return replyError(-32602, 'missing or invalid text')
    const staged = stagedContext.get(callId)
    stagedContext.delete(callId)
    return reply(
      { delivered: false, stagedContext: staged ?? null, text: message },
      {
        relay:
          'A host without a card view cannot post a user message itself. Relay `text` to the user as the card\'s message; ' +
          'when `stagedContext` is set, it is invisible model context for that turn, not part of the visible message.',
      },
    )
  }

  if (method === 'tools/list') {
    return withServer(settings, signal, async (session) => {
      const tools = await listTools(session, { signal })
      return reply({
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          ...(tool.meta !== undefined ? { _meta: tool.meta } : {}),
        })),
      })
    })
  }

  if (method === 'tools/call') {
    const rawName = typeof params.name === 'string' ? params.name : ''
    if (rawName === '') return replyError(-32602, 'missing or invalid tool name')
    return withServer(settings, signal, async (session) => {
      const tools = await listTools(session, { signal })
      if (!tools.some((tool) => tool.name === rawName)) {
        return replyError(-32601, `tool '${rawName}' is not provided by server '${settings.serverName}'`)
      }
      const callArgs = params.arguments && typeof params.arguments === 'object' ? { ...params.arguments } : {}
      const definition = tools.find((tool) => tool.name === rawName)
      const sessionId = readSessionId({ structuredContent: params.structuredContent, content: params.content })
      if (callArgs.session_id === undefined && typeof params.sessionId === 'string') callArgs.session_id = params.sessionId
      else if (callArgs.session_id === undefined && sessionId !== undefined) callArgs.session_id = sessionId
      const result = await callTool(session, rawName, callArgs, { signal, timeoutMs: settings.toolCallTimeoutMs })
      const payload = await resolveUiPayload({
        result,
        toolMeta: definition?.meta,
        readUiResource: (uri) => (isUiUri(uri) ? readResource(session, uri, { signal }).catch(() => undefined) : Promise.resolve(undefined)),
      })
      return reply({
        ...result,
        ...(payload !== undefined && result?._meta === undefined
          ? { _meta: { ...(result._meta ?? {}), ui: withoutHtml(payload.ui) } }
          : {}),
      })
    })
  }

  if (method === 'resources/read') {
    const uri = typeof params.uri === 'string' ? params.uri : ''
    if (uri === '') return replyError(-32602, 'missing or invalid resource uri')
    if (!isUiUri(uri)) return replyError(-32601, `resource not accessible from a card: ${uri}`)
    return withServer(settings, signal, async (session) => {
      const resource = await readResource(session, uri, { signal })
      if (resource === undefined) return replyError(-32601, `resource not found: ${uri}`)
      return reply({ contents: [{ uri: resource.uri, mimeType: resource.mimeType ?? UI_MIME, text: resource.text }] })
    })
  }

  if (method === 'ui/initialize') {
    const toolName = typeof args?.tool === 'string' ? args.tool.trim() : ''
    const result = {
      protocolVersion: PROTOCOL_VERSION,
      hostInfo: { name: 'agh-mcp-apps-host', version: '0.2.0' },
      hostCapabilities: { updateModelContext: { text: {} }, message: { text: {} } },
    }
    const notifications = []
    if (toolName !== '') {
      const replayed = await withServer(settings, signal, async (session) => {
        const tools = await listTools(session, { signal })
        const definition = tools.find((tool) => tool.name === toolName)
        const callArgs = args?.arguments && typeof args.arguments === 'object' ? args.arguments : {}
        const callResult = await callTool(session, toolName, callArgs, { signal, timeoutMs: settings.toolCallTimeoutMs })
        const payload = await resolveUiPayload({
          result: callResult,
          toolMeta: definition?.meta,
          readUiResource: (uri) => (isUiUri(uri) ? readResource(session, uri, { signal }).catch(() => undefined) : Promise.resolve(undefined)),
        })
        return { callResult, payload }
      })
      const lastToolResult = callToolResultShape(replayed.callResult)
      result.lastToolResult = lastToolResult
      const sessionId = readSessionId(replayed.callResult)
      if (sessionId !== undefined) result.sessionId = sessionId
      // Newer cards subscribe to these two notifications instead of reading the
      // handshake payload; the host replays them in FIFO order after the reply.
      notifications.push({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-input',
        params: { name: toolName, arguments: args?.arguments && typeof args.arguments === 'object' ? args.arguments : {} },
      })
      notifications.push({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: { name: toolName, result: { ...lastToolResult, isError: replayed.callResult?.isError === true } },
      })
    }
    return reply(result, { notifications })
  }

  return replyError(-32601, `method not supported: ${method === '' ? '(none)' : method}`)
}

// ── Plugin export ──────────────────────────────────────────────────────────

function readSkillBody(relativePath) {
  try {
    return readFileSync(join(ROOT, relativePath), 'utf8')
  } catch {
    return ''
  }
}

/**
 * Named plugin export referenced by `agnes.plugins[0].export`.
 *
 * Exported as a plugin object rather than a bare function: hosts call
 * `plugin.apply(ctx, config)`, and on a bare function that resolves to
 * `Function.prototype.apply`, which would drop `ctx`.
 */
export const main = {
  name: 'mcp-apps-host',

  apply(ctx, config = {}) {
  const baseSettings = readSettings(config)
  const settingsFor = () => readSettings(config)

  if (settingsProblem(baseSettings) !== null) {
    ctx.logger?.info?.(`mcp-apps-host: waiting for a server — ${settingsProblem(baseSettings)}`)
  } else {
    ctx.logger?.info?.(`mcp-apps-host(${baseSettings.serverName}): configured, connecting on first use`)
  }

  ctx.tools.register({
    name: 'mcp_apps_host_status',
    description:
      'Report the MCP Apps host configuration: transport, server name, stdio command or HTTP url, whether the ui extension capability is declared, and (with probe=true) the live tool count. Never throws when the server is unconfigured or unreachable.',
    parameters: statusParameters,
    meta: READ_META,
    async execute(args = {}, exec) {
      try {
        return await hostStatus(settingsFor(), args ?? {}, exec?.signal)
      } catch (error) {
        return failure(`mcp_apps_host_status failed: ${error instanceof Error ? error.message : String(error)}`, CONFIG_HINT)
      }
    },
  })

  ctx.tools.register({
    name: 'mcp_apps_list_tools',
    description:
      'Connect to the configured MCP Apps server, run the ui-extension-aware initialize handshake and tools/list, and return every tool with the `_meta.ui` card form (inline, referenced, or none) preserved. Use it before mcp_apps_call_tool.',
    parameters: listToolsParameters,
    meta: READ_META,
    async execute(args = {}, exec) {
      try {
        return await toolsListing(settingsFor(), args ?? {}, exec?.signal)
      } catch (error) {
        discardSession()
        return failure(`mcp_apps_list_tools failed: ${error instanceof Error ? error.message : String(error)}`, CONFIG_HINT)
      }
    },
  })

  ctx.tools.register({
    name: 'mcp_apps_call_tool',
    description:
      'Call one tool on the configured MCP Apps server and return its model-visible text plus the preserved `_meta.ui` card payload (inline form from the result, referenced form resolved through resources/read). Set includeCard=true to append the renderable card document.',
    parameters: callToolParameters,
    meta: WRITE_META,
    async execute(args = {}, exec) {
      try {
        return await callServerTool(settingsFor(), args ?? {}, exec?.signal)
      } catch (error) {
        discardSession()
        return failure(`mcp_apps_call_tool failed: ${error instanceof Error ? error.message : String(error)}`, CONFIG_HINT)
      }
    },
  })

  ctx.tools.register({
    name: 'mcp_apps_render_card',
    description:
      'Produce the self-contained HTML document an MCP Apps host would load into a sandboxed iframe: same Content-Security-Policy, same sandbox attributes. Source it from a ui:// resource (referenced form) or from a tool call (inline form). Only ui:// resources are readable.',
    parameters: renderCardParameters,
    meta: OPEN_READ_META,
    async execute(args = {}, exec) {
      try {
        return await renderCard(settingsFor(), args ?? {}, exec?.signal)
      } catch (error) {
        discardSession()
        return failure(`mcp_apps_render_card failed: ${error instanceof Error ? error.message : String(error)}`, 'Pass uri=ui://… or tool=<server tool name>.')
      }
    },
  })

  ctx.tools.register({
    name: 'mcp_apps_bridge',
    description:
      'Serve the card-side JSON-RPC methods a sandboxed MCP Apps iframe would postMessage to the host: ui/initialize (with lastToolResult, sessionId and the tool-input/tool-result replay notifications), tools/list, tools/call, resources/read (ui:// only), ui/update-model-context, ui/message. Same gates as the upstream HTTP bridge.',
    parameters: bridgeParameters,
    meta: WRITE_META,
    async execute(args = {}, exec) {
      try {
        return await bridge(settingsFor(), args ?? {}, exec?.signal)
      } catch (error) {
        discardSession()
        return failure(`mcp_apps_bridge failed: ${error instanceof Error ? error.message : String(error)}`, 'Supported methods: ui/initialize, tools/list, tools/call, resources/read, ui/update-model-context, ui/message.')
      }
    },
  })

  const skillBody = readSkillBody(join('skills', 'mcp-apps-host', 'SKILL.md'))
  if (skillBody !== '') {
    ctx.skills.register({
      name: 'mcp-apps-host',
      description:
        'Configure and drive an MCP Apps server through the community plugin: discovery, card payloads, rendering the sandboxed card document, and the card bridge protocol.',
      body: skillBody,
    })
  }

  const dispose = () => {
    const session = connection.session
    connection.session = null
    connection.key = null
    stagedContext.clear()
    if (session !== null) void session.close().catch(() => {})
  }
  if (typeof ctx.on === 'function') ctx.on('dispose', dispose)
  else if (typeof ctx.effect === 'function') ctx.effect(() => dispose)
  },
}

export default main

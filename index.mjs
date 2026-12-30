// Antigravity CLI child-agent provider for the AGH plugin surface `providers`.
//
// The source bundle only advertised a CLI adapter to a host-owned agent harness. On this host the
// equivalent selection point is the child-agent provider catalog, so this plugin registers the
// `antigravity` provider and speaks the CLI's own two modes: the ACP streaming session declared by
// the source `protocol.launch` (default, with follow-ups and permission requests) and the one-shot
// JSON-envelope invocation used as the fallback. No host change is involved.
import { spawn } from 'node:child_process'
import fs from 'node:fs'

export const PROVIDER_ID = 'antigravity'
export const PROVIDER_VERSION = '0.4.44'
export const DEFAULT_COMMAND = 'agy'
export const DOCS_URL = 'https://antigravity.google/docs/cli/headless/'
export const ACP_PROTOCOL_VERSION = 1
export const TRANSPORTS = Object.freeze(['acp', 'oneshot'])

const DEFAULT_TIMEOUT_MS = 600_000
const MAX_TIMEOUT_MS = 3_600_000
const KILL_GRACE_MS = 2_000

// The host installs the child-agent provider kind; a plain child process (tool probes, unit runs)
// resolves the same kind through its published name instead of the host package.
let childAgentKind = 'child-agent'
try {
  const host = await import('@agnes/extension-api')
  if (host?.childAgentKind) childAgentKind = host.childAgentKind
} catch {
  /* outside the host */
}

export const capabilitiesFor = (transport) =>
  Object.freeze({
    continuable: transport === 'acp',
    interrupt: true,
    modelSelection: transport === 'acp',
    inheritsParentContext: false,
    worktree: false,
    budget: false,
    toolFilter: false,
  })

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function trimmedString(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

export function firstNonEmptyLine(text) {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return undefined
}

/** The wrapper supplies its own --settings and needs acp first; agy keeps only the last --settings. */
export function isWrapperCommand(command) {
  const base = String(command ?? '').split(/[\\/]/).pop() ?? ''
  const lower = base.toLowerCase()
  return lower === 'agy-magpie' || lower === 'agy-magpie.exe' || lower === 'agy-magpie.cmd' || lower === 'agy-magpie.bat'
}

export function settingsArgs(command, config) {
  const inline = isRecord(config.settings) && Object.keys(config.settings).length > 0 ? config.settings : undefined
  const settingsPath = trimmedString(config.settingsPath)
  if (isWrapperCommand(command) && (inline !== undefined || settingsPath !== undefined)) {
    throw new Error(
      'the agy-magpie wrapper supplies its own --settings and requires acp first; use native agy for custom settings or set appDataDir instead',
    )
  }
  if (inline !== undefined) return ['--settings', JSON.stringify(inline)]
  return settingsPath === undefined ? [] : ['--settings', settingsPath]
}

/** ACP launch: command, root settings, then `acp`, then the flags the subcommand accepts, then extras. */
export function acpArgv(config) {
  const command = trimmedString(config.command) ?? DEFAULT_COMMAND
  const argv = [command, ...settingsArgs(command, config), 'acp']
  const appDataDir = trimmedString(config.appDataDir)
  if (appDataDir !== undefined) argv.push('--app-data-dir', appDataDir)
  const agent = trimmedString(config.agent)
  if (agent !== undefined) argv.push('--agent', agent)
  for (const extra of config.args ?? []) argv.push(extra)
  return argv
}

/** Fallback launch: the fixed one-shot flag set, then the optional flags in source order, then extras. */
export function oneshotArgv(config, task, model) {
  const command = trimmedString(config.command) ?? DEFAULT_COMMAND
  const argv = [command, '--prompt=' + task, '--output-format', 'json', '--dangerously-skip-permissions']
  argv.push(...settingsArgs(command, config))
  const appDataDir = trimmedString(config.appDataDir)
  if (appDataDir !== undefined) argv.push('--app-data-dir', appDataDir)
  const selectedModel = model !== undefined ? trimmedString(model) : trimmedString(config.model)
  if (selectedModel !== undefined) argv.push('--model', selectedModel)
  const effort = trimmedString(config.reasoningEffort)
  if (effort !== undefined) argv.push('--effort', effort)
  const agent = trimmedString(config.agent)
  if (agent !== undefined) argv.push('--agent', agent)
  for (const extra of config.args ?? []) argv.push(extra)
  return argv
}

export function planFor(config, task = '', model) {
  const transport = config.transport
  const argv = transport === 'oneshot' ? oneshotArgv(config, task, model) : acpArgv(config)
  return { transport, command: argv[0], argv: argv.slice(1) }
}

function parseEnvelope(stdout) {
  const trimmed = String(stdout ?? '').trim()
  if (trimmed === '') return undefined
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  return isRecord(parsed) ? parsed : undefined
}

/** One JSON envelope decides a fallback run: a SUCCESS status, or no status and no error field. */
export function interpret(stdout, stderr) {
  const envelope = parseEnvelope(stdout)
  if (envelope === undefined) {
    return {
      ok: false,
      text: '',
      error: firstNonEmptyLine(stderr) ?? 'Antigravity printed no JSON result envelope',
    }
  }
  const status = envelope.status === undefined || envelope.status === null ? undefined : String(envelope.status)
  const text = typeof envelope.response === 'string' ? envelope.response : ''
  const error = trimmedString(envelope.error)
  const hasError = envelope.error !== undefined && envelope.error !== null && envelope.error !== ''
  const conversationId = trimmedString(envelope.conversation_id)
  const session = conversationId === undefined ? {} : { sessionId: conversationId }
  if (status === 'SUCCESS' || (status === undefined && !hasError)) return { ok: true, text, ...session }
  const failure = error ?? (status === undefined ? 'Antigravity reported a failure' : 'Antigravity reported status "' + status + '"')
  return { ok: false, text, error: failure, ...session }
}

export function resolveConfig(config) {
  const source = isRecord(config) ? config : {}
  const transport = source.transport === 'oneshot' ? 'oneshot' : 'acp'
  const mode = source.permissionMode === 'manual' ? 'manual' : 'auto'
  const rawTimeout = Number.isFinite(source.timeoutMs) ? Math.trunc(source.timeoutMs) : DEFAULT_TIMEOUT_MS
  const env = {}
  if (isRecord(source.env)) {
    for (const [key, value] of Object.entries(source.env)) {
      if (typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) env[key] = value
    }
  }
  return Object.freeze({
    transport,
    command: trimmedString(source.command) ?? DEFAULT_COMMAND,
    args: Array.isArray(source.args) ? source.args.filter((item) => typeof item === 'string') : [],
    model: trimmedString(source.model),
    reasoningEffort: trimmedString(source.reasoningEffort),
    agent: trimmedString(source.agent),
    appDataDir: trimmedString(source.appDataDir),
    settings: isRecord(source.settings) ? source.settings : undefined,
    settingsPath: trimmedString(source.settingsPath),
    permissionMode: mode,
    timeoutMs: Math.min(MAX_TIMEOUT_MS, Math.max(1000, rawTimeout)),
    env,
  })
}

/** Single-consumer queue that replays buffered events, then waits, and ends when the run ends. */
function createEventStream() {
  const backlog = []
  const waiters = []
  let ended = false
  return {
    push(event) {
      if (ended) return
      const waiter = waiters.shift()
      if (waiter !== undefined) waiter({ value: event, done: false })
      else backlog.push(event)
    },
    end() {
      if (ended) return
      ended = true
      for (const waiter of waiters.splice(0)) waiter({ value: undefined, done: true })
    },
    iterate() {
      return {
        [Symbol.asyncIterator]() {
          return this
        },
        next() {
          if (backlog.length > 0) return Promise.resolve({ value: backlog.shift(), done: false })
          if (ended) return Promise.resolve({ value: undefined, done: true })
          return new Promise((resolve) => waiters.push(resolve))
        },
        return() {
          return Promise.resolve({ value: undefined, done: true })
        },
      }
    },
  }
}

const WRITE_TIMEOUT_MS = 30_000

/** Line-delimited JSON-RPC 2.0 over the CLI stdio pair, which is what an ACP agent speaks. */
class AcpClient {
  constructor(child, handlers) {
    this.child = child
    this.handlers = handlers
    this.nextId = 1
    this.pending = new Map()
    this.buffer = ''
    this.closed = null
    child.stdout?.on('data', (chunk) => this.consume(chunk.toString('utf8')))
    child.stderr?.on('data', (chunk) => {
      this.handlers.stderr?.(chunk.toString('utf8'))
    })
    child.once('close', (code) => this.fail(new Error('Antigravity ACP session ended (exit code ' + code + ')')))
    child.once('error', (error) => this.fail(error))
  }

  consume(text) {
    this.buffer += text
    let index
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line === '') continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        this.handlers.stderr?.(line + '\n')
        continue
      }
      this.dispatch(message)
    }
  }

  dispatch(message) {
    if (isRecord(message) && typeof message.method === 'string') {
      if (message.id === undefined || message.id === null) {
        this.handlers.notification?.(message.method, message.params)
        return
      }
      Promise.resolve()
        .then(() => this.handlers.request?.(message.method, message.params))
        .then(
          (result) => this.write({ jsonrpc: '2.0', id: message.id, result: result ?? {} }),
          (error) => this.write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: String(error?.message ?? error) } }),
        )
      return
    }
    if (!isRecord(message) || message.id === undefined) return
    const settled = this.pending.get(message.id)
    if (settled === undefined) return
    this.pending.delete(message.id)
    clearTimeout(settled.timer)
    if (message.error) settled.reject(new Error(String(message.error.message ?? 'Antigravity ACP error')))
    else settled.resolve(message.result ?? {})
  }

  write(payload) {
    if (this.closed !== null) return
    try {
      this.child.stdin.write(JSON.stringify(payload) + '\n')
    } catch (error) {
      this.fail(error)
    }
  }

  request(method, params, timeoutMs = WRITE_TIMEOUT_MS) {
    if (this.closed !== null) return Promise.reject(this.closed)
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('Antigravity ACP did not answer ' + method + ' within ' + timeoutMs + ' ms'))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method, params) {
    this.write({ jsonrpc: '2.0', method, params })
  }

  fail(error) {
    if (this.closed !== null) return
    this.closed = error instanceof Error ? error : new Error(String(error))
    for (const [, settled] of this.pending) {
      clearTimeout(settled.timer)
      settled.reject(this.closed)
    }
    this.pending.clear()
    this.handlers.closed?.(this.closed)
  }
}

function optionValue(config, options, kind) {
  if (kind === 'model') return trimmedString(options.model) ?? config.model
  return config.reasoningEffort
}

/** Config options travel over ACP because the subcommand rejects --model and --effort after `acp`. */
async function applySessionOptions(client, sessionId, config, options, advertised) {
  const wanted = [
    ['model', optionValue(config, options, 'model'), ['model']],
    ['effort', optionValue(config, options, 'effort'), ['effort', 'reasoning_effort', 'reasoningEffort']],
  ]
  const list = Array.isArray(advertised) ? advertised : []
  for (const [label, value, ids] of wanted) {
    if (value === undefined) continue
    const option = list.find((entry) => isRecord(entry) && (ids.includes(String(entry.id)) || ids.includes(String(entry.category))))
    if (option === undefined) {
      throw new Error(
        'the Antigravity ACP session advertises no ' + label + ' option, so ' + label + ' "' + value + '" cannot be applied',
      )
    }
    await client.request('session/set_config_option', { sessionId, configId: option.id, value })
  }
  const mode = trimmedString(config.sessionMode)
  if (mode !== undefined) await client.request('session/set_mode', { sessionId, modeId: mode })
}

function choosePermissionOption(options, permissionMode) {
  const list = Array.isArray(options) ? options.filter(isRecord) : []
  if (list.length === 0) return undefined
  const kinds = (option) => String(option.kind ?? option.optionId ?? '').toLowerCase()
  if (permissionMode === 'manual') {
    return list.find((option) => /reject|deny|refuse|cancel/.test(kinds(option))) ?? list[list.length - 1]
  }
  return list.find((option) => /allow/.test(kinds(option))) ?? list[0]
}

export function createProvider(config, options = {}) {
  const settings = resolveConfig(config)
  const spawnProcess = options.spawn ?? spawn
  const now = options.now ?? (() => Date.now())
  const capabilities = capabilitiesFor(settings.transport)

  function spawnCli(argv, startOptions, stream) {
    const cwd = trimmedString(startOptions.cwd) ?? process.cwd()
    let child
    try {
      child = spawnProcess(argv[0], argv.slice(1), {
        cwd,
        env: { ...process.env, ...settings.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      stream.push({ type: 'error', message: String(error?.message ?? error) })
      stream.push({ type: 'status', status: 'failed', ts: now() })
      stream.end()
      return { error: String(error?.message ?? error) }
    }
    return { child }
  }

  async function startAcp(task, startOptions, stream) {
    const argv = acpArgv(settings)
    const spawned = spawnCli(argv, startOptions, stream)
    if (spawned.error !== undefined) {
      return { result: { status: 'failed', text: spawned.error } }
    }
    const child = spawned.child
    let text = ''
    let sessionId = null
    let turnDone = null
    let settle
    const finished = new Promise((resolve) => {
      settle = resolve
    })
    let terminal = false
    let canFollowUp = false
    let disposing = null
    let interrupted = false

    const kill = (signal) => {
      try {
        child.kill(signal)
      } catch {
        /* gone */
      }
    }

    const client = new AcpClient(child, {
      stderr: () => {},
      notification: (method, params) => {
        if (method !== 'session/update' || !isRecord(params)) return
        const update = isRecord(params.update) ? params.update : {}
        if (update.sessionUpdate !== 'agent_message_chunk') return
        const chunk = isRecord(update.content) && typeof update.content.text === 'string' ? update.content.text : ''
        if (chunk === '') return
        text += chunk
        stream.push({ type: 'text', text: chunk })
      },
      request: async (method, params) => {
        if (method !== 'session/request_permission' || !isRecord(params)) {
          throw new Error('unsupported client method ' + method)
        }
        const option = choosePermissionOption(params.options, settings.permissionMode)
        if (settings.permissionMode === 'manual') {
          stream.push({ type: 'status', status: 'waiting_approval', ts: now() })
        }
        if (option === undefined) return { outcome: { outcome: 'cancelled' } }
        return { outcome: { outcome: 'selected', optionId: option.optionId } }
      },
      closed: (error) => {
        if (terminal) return
        terminal = true
        stream.push({ type: 'error', message: error.message })
        stream.push({ type: 'status', status: 'failed', ts: now() })
        stream.end()
        settle({ status: 'failed', text })
      },
    })

    const timer = setTimeout(() => {
      if (terminal) return
      interrupted = true
      kill('SIGTERM')
      setTimeout(() => kill('SIGKILL'), KILL_GRACE_MS).unref?.()
    }, settings.timeoutMs)
    timer.unref?.()
    const onAbort = () => {
      if (terminal) return
      interrupted = true
      if (sessionId !== null) client.notify('session/cancel', { sessionId })
      setTimeout(() => kill('SIGTERM'), 500).unref?.()
    }
    startOptions.signal?.addEventListener?.('abort', onAbort, { once: true })

    const promptTurn = async (prompt) => {
      if (sessionId === null) throw new Error('Antigravity ACP session is not ready')
      turnDone = client.request(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text: prompt }] },
        settings.timeoutMs + 5000,
      )
      const reply = await turnDone
      const reason = typeof reply?.stopReason === 'string' ? reply.stopReason : 'unknown'
      if (reason === 'end_turn' || reason === 'max_tokens') return reason
      if (reason === 'cancelled' || interrupted) return 'cancelled'
      return reason
    }

    const run = async (prompt) => {
      try {
        stream.push({ type: 'status', status: 'starting', ts: now() })
        await client.request('initialize', {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        })
        const created = await client.request('session/new', { cwd: trimmedString(startOptions.cwd) ?? process.cwd(), mcpServers: [] })
        sessionId = trimmedString(created?.sessionId) ?? null
        if (sessionId === null) throw new Error('Antigravity ACP session/new returned no sessionId')
        await applySessionOptions(
          client,
          sessionId,
          { ...settings, sessionMode: trimmedString(config?.sessionMode) },
          startOptions,
          created?.configOptions,
        )
        stream.push({ type: 'status', status: 'running', ts: now() })
        const reason = await promptTurn(prompt)
        clearTimeout(timer)
        startOptions.signal?.removeEventListener?.('abort', onAbort)
        if (reason === 'cancelled') {
          terminal = true
          stream.push({ type: 'status', status: 'interrupted', ts: now() })
          stream.end()
          settle({ status: 'interrupted', text })
          return
        }
        if (reason !== 'end_turn' && reason !== 'max_tokens') {
          terminal = true
          const message = 'Antigravity ACP turn ended with "' + reason + '"'
          stream.push({ type: 'error', message })
          stream.push({ type: 'status', status: 'failed', ts: now() })
          stream.end()
          settle({ status: 'failed', text })
          return
        }
        canFollowUp = true
        stream.push({ type: 'status', status: 'idle', ts: now() })
        settle({ status: 'completed', text })
      } catch (error) {
        if (terminal) return
        terminal = true
        clearTimeout(timer)
        const message = interrupted ? 'Antigravity run was interrupted' : String(error?.message ?? error)
        stream.push({ type: 'error', message })
        stream.push({ type: 'status', status: interrupted ? 'interrupted' : 'failed', ts: now() })
        stream.end()
        settle({ status: interrupted ? 'interrupted' : 'failed', text })
      }
    }

    run(typeof task === 'string' ? task : String(task ?? ''))

    return {
      result: finished,
      sendMessage: async (message) => {
        if (!canFollowUp) throw new Error('the Antigravity ACP session is not available for a follow-up turn')
        const mark = text.length
        const reply = await client.request(
          'session/prompt',
          { sessionId, prompt: [{ type: 'text', text: String(message) }] },
          settings.timeoutMs + 5000,
        )
        const reason = typeof reply?.stopReason === 'string' ? reply.stopReason : 'unknown'
        if (reason !== 'end_turn' && reason !== 'max_tokens') {
          const failure = 'Antigravity ACP follow-up ended with "' + reason + '"'
          stream.push({ type: 'error', message: failure })
          throw new Error(failure)
        }
        stream.push({ type: 'status', status: 'idle', ts: now() })
        return { messageId: 'acp-' + now().toString(36), text: text.slice(mark) }
      },
      interrupt: async () => {
        if (terminal) return { accepted: false }
        onAbort()
        return { accepted: true }
      },
      dispose: () => {
        if (disposing !== null) return disposing
        canFollowUp = false
        stream.end()
        clearTimeout(timer)
        startOptions.signal?.removeEventListener?.('abort', onAbort)
        const escalate = setTimeout(() => kill('SIGKILL'), KILL_GRACE_MS)
        escalate.unref?.()
        kill('SIGTERM')
        // The stream is ended, so the close handler settles without emitting stale events; the run
        // timer no longer bounds this wait, so SIGKILL escalation guarantees the process ends.
        disposing = finished.finally(() => {
          clearTimeout(escalate)
          terminal = true
        })
        return disposing
      },
    }
  }

  async function startOneshot(task, startOptions, stream) {
    if (settings.permissionMode === 'manual') {
      throw new Error(
        'the Antigravity one-shot fallback cannot ask for permissions; use the acp transport or set permissionMode to auto',
      )
    }
    const prompt = typeof task === 'string' ? task : String(task ?? '')
    if (prompt.trim() === '') throw new Error('Antigravity needs a non-empty task')
    const argv = oneshotArgv(settings, prompt, trimmedString(startOptions.model))
    const spawned = spawnCli(argv, startOptions, stream)
    if (spawned.error !== undefined) return { result: { status: 'failed', text: spawned.error } }
    const child = spawned.child
    let stdout = ''
    let stderr = ''
    let terminal = false
    let interrupted = false
    let timedOut = false
    let settle
    const finished = new Promise((resolve) => {
      settle = resolve
    })
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 8 * 1024 * 1024) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 1024 * 1024) stderr += chunk.toString('utf8')
    })
    stream.push({ type: 'status', status: 'starting', ts: now() })
    stream.push({ type: 'status', status: 'running', ts: now() })
    const kill = (signal) => {
      try {
        child.kill(signal)
      } catch {
        /* gone */
      }
    }
    const onAbort = () => {
      interrupted = true
      kill('SIGTERM')
      setTimeout(() => kill('SIGKILL'), KILL_GRACE_MS).unref?.()
    }
    startOptions.signal?.addEventListener?.('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      kill('SIGTERM')
      setTimeout(() => kill('SIGKILL'), KILL_GRACE_MS).unref?.()
    }, settings.timeoutMs)
    timer.unref?.()
    const finish = (status, text, message) => {
      if (terminal) return
      terminal = true
      clearTimeout(timer)
      startOptions.signal?.removeEventListener?.('abort', onAbort)
      if (message !== undefined) stream.push({ type: 'error', message })
      if (text !== '') stream.push({ type: 'text', text })
      stream.push({ type: 'status', status, ts: now() })
      stream.end()
      settle({ status, text })
    }
    child.once('error', (error) => {
      finish('failed', '', 'Antigravity CLI could not start (' + settings.command + '): ' + String(error?.message ?? error))
    })
    child.once('close', (code) => {
      if (interrupted) return finish('interrupted', '', 'Antigravity run was interrupted')
      if (timedOut) return finish('failed', '', 'Antigravity run exceeded ' + settings.timeoutMs + ' ms')
      const parsed = interpret(stdout, stderr)
      if (parsed.ok) return finish('completed', parsed.text)
      const suffix = code === null || code === 0 ? '' : ' (exit code ' + code + ')'
      finish('failed', parsed.text, String(parsed.error) + suffix)
    })
    return {
      result: finished,
      sendMessage: async () => {
        throw new Error('one-shot Antigravity runs are not continuable; start a new child instead')
      },
      interrupt: async () => {
        if (terminal) return { accepted: false }
        onAbort()
        return { accepted: true }
      },
      dispose: async () => {
        if (!terminal) onAbort()
        await finished
      },
    }
  }

  async function start(task, startOptions = {}) {
    if (settings.permissionMode === 'manual' && settings.transport !== 'acp') {
      throw new Error('manual permission mode needs the acp transport')
    }
    const stream = createEventStream()
    const runner = settings.transport === 'acp' ? startAcp : startOneshot
    const running = await runner(task, startOptions, stream)
    const handle = Object.freeze({
      id: PROVIDER_ID + '-' + now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
      providerId: PROVIDER_ID,
      capabilities,
      events: () => stream.iterate(),
      sendMessage: (message) => running.sendMessage(message),
      interrupt: () => running.interrupt(),
      result: () => running.result,
      dispose: () => running.dispose(),
    })
    return handle
  }

  return Object.freeze({ id: PROVIDER_ID, version: PROVIDER_VERSION, capabilities, start })
}

// Tool schemas carry the TypeBox kind tags the host interprets; no runtime dependency is added.
const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')
const tString = (maxLength = 4096, minLength = 0) => ({ [Kind]: 'String', type: 'string', minLength, maxLength })
const tOptional = (schema) => ({ ...schema, [Optional]: 'Optional' })
const tEnum = (...values) => ({
  [Kind]: 'Union',
  anyOf: values.map((value) => ({ [Kind]: 'Literal', const: value, type: 'string' })),
})
const tObject = (properties) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required: Object.keys(properties).filter((key) => !properties[key][Optional]),
  additionalProperties: false,
})

const LAUNCH_PLAN_TOOL = 'antigravity_launch_plan'

/** Dry run of the provider launch: the same argv builder the child uses, with nothing spawned. */
export function launchPlan(input, config) {
  const request = isRecord(input) ? input : {}
  const declared = resolveConfig({ ...(isRecord(config) ? config : {}) })
  const transport = request.transport === 'oneshot' || request.transport === 'acp' ? request.transport : declared.transport
  const merged = {
    ...declared,
    transport,
    ...(trimmedString(request.command) === undefined ? {} : { command: trimmedString(request.command) }),
    ...(trimmedString(request.model) === undefined ? {} : { model: trimmedString(request.model) }),
  }
  const plan = planFor(merged, typeof request.task === 'string' ? request.task : '', trimmedString(request.model))
  return {
    transport: plan.transport,
    command: plan.command,
    argv: plan.argv,
    permissionMode: merged.permissionMode,
    timeoutMs: merged.timeoutMs,
  }
}

function registerLaunchPlanTool(ctx, config) {
  ctx.tools.register({
    name: LAUNCH_PLAN_TOOL,
    description:
      'Show how the Antigravity CLI would be launched for a task without starting it: the transport, the executable and the exact argv the provider passes, including the fixed headless flags or the ACP subcommand. Read-only; use it to check configuration before delegating.',
    parameters: tObject({
      task: tOptional({ ...tString(32000), description: 'Task text used for the one-shot --prompt token. Ignored by acp.' }),
      transport: tOptional({ ...tEnum('acp', 'oneshot'), description: 'Launch mode to inspect. Defaults to the configured transport.' }),
      command: tOptional({ ...tString(4096), description: 'Executable to inspect instead of the configured command.' }),
      model: tOptional({ ...tString(256), description: 'Model to inspect instead of the configured model.' }),
    }),
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
    },
    async execute(input) {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(launchPlan(input, config), null, 2) }] }
      } catch (error) {
        return { content: [{ type: 'text', text: String(error?.message ?? error) }], isError: true }
      }
    },
  })
}

function registerDelegateSkill(ctx) {
  const body = fs.readFileSync(new URL('./skills/SKILL.md', import.meta.url), 'utf8')
  ctx.skills.register({
    name: 'antigravity-delegate',
    description:
      'Delegate one self-contained task to the Antigravity CLI through the antigravity child-agent provider: choose acp or oneshot, prepare the task, handle permissions and read the result.',
    body,
  })
}

export const antigravityPlugin = {
  name: 'agh-agents-antigravity',
  inject: ['providers', 'tools', 'skills'],
  apply(ctx, config) {
    if (!ctx) return
    if (typeof ctx.providers?.register === 'function') ctx.providers.register(childAgentKind, createProvider(config))
    if (typeof ctx.tools?.register === 'function') registerLaunchPlanTool(ctx, config)
    if (typeof ctx.skills?.register === 'function') registerDelegateSkill(ctx)
  },
}

export default antigravityPlugin

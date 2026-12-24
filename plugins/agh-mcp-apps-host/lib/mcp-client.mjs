// Minimal MCP client used by the MCP Apps host plugin.
//
// Upstream imported @modelcontextprotocol/sdk (Client + stdio/streamable-http
// transports). The community plugin runs inside the AGH host without an install
// step for npm dependencies, so the same wire protocol is spoken directly:
// JSON-RPC 2.0 over newline-delimited stdio, or over HTTP POST with either a
// JSON or an SSE response body (streamable HTTP). Method names, result shapes,
// the `io.modelcontextprotocol/ui` extension capability, `Mcp-Session-Id` and
// `MCP-Protocol-Version` headers are kept exactly as the spec defines them.

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

export const PROTOCOL_VERSION = '2025-06-18'
export const UI_EXTENSION = 'io.modelcontextprotocol/ui'
export const UI_MIME = 'text/html;profile=mcp-app'

const MAX_STDERR_CHARS = 4_000
const SENSITIVE_ENV = /(TOKEN|SECRET|CREDENTIAL|PASSWORD|API_?KEY|_KEY$|^KEY$|AUTH)/i

/** Protocol-level failure (carries the JSON-RPC error code when there is one). */
export class McpError extends Error {
  constructor(message, code = undefined) {
    super(message)
    this.name = 'McpError'
    this.code = code
  }
}

/** Parent environment minus anything that looks like a credential. */
export function scrubbedEnv(base = process.env) {
  const env = {}
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue
    if (SENSITIVE_ENV.test(key)) continue
    env[key] = value
  }
  return env
}

function withTimeout(promiseFactory, timeoutMs, label, signal) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort)
      }
      fn(value)
    }
    const timer = setTimeout(
      () => finish(reject, new McpError(`${label} timed out after ${timeoutMs} ms`)),
      Math.max(1_000, timeoutMs),
    )
    timer.unref?.()
    const onAbort = () => finish(reject, new McpError(`${label} aborted`))
    if (signal && typeof signal.addEventListener === 'function') {
      if (signal.aborted === true) {
        finish(reject, new McpError(`${label} aborted`))
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    Promise.resolve()
      .then(promiseFactory)
      .then(
        (value) => finish(resolve, value),
        (error) => finish(reject, error),
      )
  })
}

/** Newline-delimited JSON-RPC over a child process (stdio transport). */
class StdioSession {
  constructor(settings, timeoutMs) {
    this.settings = settings
    this.timeoutMs = timeoutMs
    this.pending = new Map()
    this.nextId = 1
    this.stderrTail = ''
    this.closed = false
    this.serverInfo = null
    this.transport = 'stdio'
  }

  async start() {
    const settings = this.settings
    const env = { ...scrubbedEnv(), ...(settings.env || {}) }
    this.child = spawn(settings.command, Array.isArray(settings.args) ? settings.args : [], {
      cwd: settings.cwd || undefined,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        this.child?.off('spawn', onSpawn)
        reject(new McpError(`spawn failed for "${settings.command}": ${error.message}`))
      }
      const onSpawn = () => {
        this.child?.off('error', onError)
        resolve()
      }
      this.child.once('error', onError)
      this.child.once('spawn', onSpawn)
    })
    this.child.stderr?.on('data', (chunk) => {
      this.stderrTail = `${this.stderrTail}${chunk.toString('utf8')}`.slice(-MAX_STDERR_CHARS)
    })
    this.child.on('exit', (code, signalName) => {
      this.closed = true
      const reason = `MCP server exited (code=${code ?? 'null'}${signalName ? `, signal=${signalName}` : ''})${this.stderrTail.trim() ? `\n${this.stderrTail.trim()}` : ''}`
      for (const [, entry] of this.pending) entry.reject(new McpError(reason))
      this.pending.clear()
    })
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      const trimmed = line.trim()
      if (trimmed === '') return
      let message
      try {
        message = JSON.parse(trimmed)
      } catch {
        return
      }
      if (message === null || typeof message !== 'object') return
      if (message.id !== undefined && this.pending.has(message.id)) {
        const entry = this.pending.get(message.id)
        this.pending.delete(message.id)
        if (message.error) {
          entry.reject(new McpError(message.error.message || 'MCP error', message.error.code))
        } else {
          entry.resolve(message.result)
        }
        return
      }
      // A server-initiated request: answer ping so a strict server keeps going.
      if (message.method === 'ping' && message.id !== undefined) {
        this.write({ jsonrpc: '2.0', id: message.id, result: {} })
      }
    })
    this.child.stdin.on('error', () => {})
  }

  write(message) {
    if (this.closed || !this.child?.stdin?.writable) {
      throw new McpError('MCP stdio transport is not writable (server already exited)')
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  request(method, params, { timeoutMs = this.timeoutMs, signal = undefined } = {}) {
    const id = this.nextId++
    const body = { jsonrpc: '2.0', id, method }
    if (params !== undefined) body.params = params
    return withTimeout(
      () =>
        new Promise((resolve, reject) => {
          this.pending.set(id, { resolve, reject })
          try {
            this.write(body)
          } catch (error) {
            this.pending.delete(id)
            reject(error)
          }
        }),
      timeoutMs,
      `MCP request ${method}`,
      signal,
    )
  }

  async notify(method, params) {
    const body = { jsonrpc: '2.0', method }
    if (params !== undefined) body.params = params
    this.write(body)
  }

  async close() {
    this.closed = true
    try {
      this.child?.stdin?.end()
    } catch {}
    try {
      this.child?.kill('SIGTERM')
    } catch {}
    const child = this.child
    if (child) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 750)
        timer.unref?.()
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
      try {
        child.kill('SIGKILL')
      } catch {}
    }
  }
}

/** JSON-RPC over HTTP POST (streamable HTTP transport). */
class HttpSession {
  constructor(settings, timeoutMs) {
    this.settings = settings
    this.timeoutMs = timeoutMs
    this.nextId = 1
    this.sessionId = null
    this.protocolVersion = null
    this.serverInfo = null
    this.transport = 'streamable-http'
  }

  async start() {
    let parsed
    try {
      parsed = new URL(this.settings.url)
    } catch {
      throw new McpError(`invalid MCP server url: ${this.settings.url}`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new McpError('MCP server url must be absolute http(s)')
    }
    this.url = parsed.toString()
  }

  headers() {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.settings.headers || {}),
    }
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId
    if (this.protocolVersion) headers['mcp-protocol-version'] = this.protocolVersion
    return headers
  }

  async post(body, { signal = undefined, timeoutMs = this.timeoutMs } = {}) {
    const response = await withTimeout(
      () =>
        fetch(this.url, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify(body),
          ...(signal ? { signal } : {}),
        }),
      timeoutMs,
      'MCP HTTP request',
      signal,
    )
    const sessionHeader = response.headers.get('mcp-session-id')
    if (sessionHeader) this.sessionId = sessionHeader
    return response
  }

  async request(method, params, { timeoutMs = this.timeoutMs, signal = undefined } = {}) {
    const id = this.nextId++
    const body = { jsonrpc: '2.0', id, method }
    if (params !== undefined) body.params = params
    const response = await this.post(body, { signal, timeoutMs })
    const text = await response.text()
    if (!response.ok) {
      throw new McpError(`MCP HTTP ${response.status} ${response.statusText} for ${method}: ${text.slice(0, 400)}`)
    }
    const contentType = response.headers.get('content-type') || ''
    let message
    if (contentType.includes('text/event-stream')) {
      const events = text
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .filter((line) => line !== '')
      for (const event of events) {
        let parsed
        try {
          parsed = JSON.parse(event)
        } catch {
          continue
        }
        if (parsed && parsed.id === id) message = parsed
        else if (parsed && parsed.id === undefined && parsed.error === undefined) message = message ?? parsed
      }
    } else if (text.trim() !== '') {
      message = JSON.parse(text)
    }
    if (!message) {
      if (method.startsWith('notifications/')) return {}
      throw new McpError(`MCP server returned no JSON-RPC message for ${method}`)
    }
    if (message.error) throw new McpError(message.error.message || 'MCP error', message.error.code)
    return message.result
  }

  async notify(method, params) {
    const body = { jsonrpc: '2.0', method }
    if (params !== undefined) body.params = params
    const response = await this.post(body)
    await response.text().catch(() => '')
  }

  async close() {
    // Stateless for our purposes: the session id is only a server-side hint.
    this.sessionId = null
  }
}

/** Open a session, run the `initialize` handshake and announce completion. */
export async function openSession(settings, { timeoutMs = 60_000, signal = undefined } = {}) {
  const session = settings.transport === 'streamable-http'
    ? new HttpSession(settings, timeoutMs)
    : new StdioSession(settings, timeoutMs)
  await session.start()
  try {
    const result = await session.request(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { extensions: { [UI_EXTENSION]: { mimeTypes: [UI_MIME] } } },
        clientInfo: { name: 'agh-mcp-apps-host', version: '0.2.0' },
      },
      { signal },
    )
    session.serverInfo = result?.serverInfo ?? null
    session.protocolVersion = typeof result?.protocolVersion === 'string' ? result.protocolVersion : PROTOCOL_VERSION
    if (session.transport === 'streamable-http') session.protocolVersion = session.protocolVersion
    await session.notify('notifications/initialized', {}).catch(() => {})
    return session
  } catch (error) {
    await session.close().catch(() => {})
    throw error
  }
}

/** `tools/list` across all pages. */
export async function listTools(session, { signal = undefined } = {}) {
  const all = []
  let cursor
  for (let page = 0; page < 50; page += 1) {
    const result = await session.request('tools/list', cursor === undefined ? undefined : { cursor }, { signal })
    const tools = Array.isArray(result?.tools) ? result.tools : []
    for (const tool of tools) {
      if (!tool || typeof tool.name !== 'string') continue
      all.push({
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
        outputSchema: tool.outputSchema,
        meta: tool._meta && typeof tool._meta === 'object' ? tool._meta : undefined,
      })
    }
    cursor = typeof result?.nextCursor === 'string' && result.nextCursor !== '' ? result.nextCursor : undefined
    if (cursor === undefined) break
  }
  return all
}

/** `resources/list` across all pages (empty when the server has no resources). */
export async function listResources(session, { signal = undefined } = {}) {
  const all = []
  let cursor
  for (let page = 0; page < 50; page += 1) {
    let result
    try {
      result = await session.request('resources/list', cursor === undefined ? undefined : { cursor }, { signal })
    } catch {
      return all
    }
    for (const resource of Array.isArray(result?.resources) ? result.resources : []) {
      if (!resource || typeof resource.uri !== 'string') continue
      all.push({
        uri: resource.uri,
        name: typeof resource.name === 'string' ? resource.name : '',
        mimeType: typeof resource.mimeType === 'string' ? resource.mimeType : undefined,
      })
    }
    cursor = typeof result?.nextCursor === 'string' && result.nextCursor !== '' ? result.nextCursor : undefined
    if (cursor === undefined) break
  }
  return all
}

/** `resources/read` for one URI, returning the first text content entry. */
export async function readResource(session, uri, { signal = undefined } = {}) {
  const result = await session.request('resources/read', { uri }, { signal })
  const contents = Array.isArray(result?.contents) ? result.contents : []
  for (const entry of contents) {
    if (entry && typeof entry.text === 'string') {
      return {
        uri: typeof entry.uri === 'string' ? entry.uri : uri,
        mimeType: typeof entry.mimeType === 'string' ? entry.mimeType : undefined,
        text: entry.text,
      }
    }
  }
  return undefined
}

/** `tools/call`, returned verbatim (the `_meta.ui` payload is the point). */
export async function callTool(session, name, args, { signal = undefined, timeoutMs = 60_000 } = {}) {
  const result = await session.request(
    'tools/call',
    { name, arguments: args && typeof args === 'object' ? args : {} },
    { signal, timeoutMs },
  )
  return result && typeof result === 'object' ? result : { content: [] }
}

import net from 'node:net'
import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Wire values are part of the OpenPets desktop contract and stay unchanged.
export const IPC_PROTOCOL = 'openpets-ipc'
export const IPC_VERSION = 1
export const AUTOMATIC_CONNECT_TIMEOUT_MS = 500
export const DEFAULT_CONNECT_TIMEOUT_MS = 2_000
export const DEFAULT_RESPONSE_TIMEOUT_MS = 5_000

export const ALLOWED_REACTIONS = Object.freeze([
  'idle',
  'thinking',
  'working',
  'editing',
  'running',
  'testing',
  'waiting',
  'waving',
  'success',
  'error',
  'celebrating',
])

export class OpenPetsError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'OpenPetsError'
    this.code = code
  }
}

// The desktop app prefers a secure XDG runtime directory on Linux, so the
// runtime file is checked before the persistent config location.
function secureRuntimeDirectory() {
  const directory = process.env.XDG_RUNTIME_DIR
  if (!directory || typeof directory !== 'string') return undefined
  try {
    const stats = lstatSync(directory)
    if (!stats.isDirectory() || stats.isSymbolicLink()) return undefined
    if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) return undefined
    if ((stats.mode & 0o777) !== 0o700) return undefined
    return directory
  } catch {
    return undefined
  }
}

export function getDiscoveryFile() {
  const override = process.env.OPENPETS_DISCOVERY_FILE
  if (typeof override === 'string' && override.trim()) return override.trim()
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'OpenPets', 'runtime', 'ipc.json')
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming')
    return join(appData, 'OpenPets', 'runtime', 'ipc.json')
  }
  const runtime = secureRuntimeDirectory()
  if (runtime) return join(runtime, 'openpets', 'ipc.json')
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'OpenPets', 'runtime', 'ipc.json')
}

function isPrivateHost(host) {
  if (host === '::1' || host === 'localhost') return true
  const parts = host.split('.')
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) {
    // ULA addresses and plain hostnames are accepted; the endpoint is user-owned.
    return /^[a-z0-9.-]+$/i.test(host) && host.length <= 253
  }
  const octets = parts.map(Number)
  if (octets.some((octet) => octet > 255)) return false
  if (octets[0] === 127 || octets[0] === 10) return true
  if (octets[0] === 192 && octets[1] === 168) return true
  if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true
  if (octets[0] === 169 && octets[1] === 254) return true
  if (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) return true
  return false
}

export function parseEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length < 1 || endpoint.length > 240) {
    throw new OpenPetsError('invalid_discovery', 'The OpenPets discovery endpoint length is invalid.')
  }
  if (endpoint.includes('\0')) {
    throw new OpenPetsError('invalid_discovery', 'The OpenPets discovery endpoint contains a NUL byte.')
  }
  if (endpoint.startsWith('tcp://')) {
    const match = /^tcp:\/\/(\[[0-9A-Fa-f:.]+\]|[^:/?#]+):(\d{1,5})\/?$/.exec(endpoint)
    if (!match) {
      throw new OpenPetsError('invalid_discovery', 'The OpenPets TCP endpoint must be tcp://host:port.')
    }
    const host = match[1].startsWith('[') ? match[1].slice(1, -1) : match[1]
    const port = Number(match[2])
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new OpenPetsError('invalid_discovery', 'The OpenPets TCP endpoint port is invalid.')
    }
    if (!isPrivateHost(host)) {
      throw new OpenPetsError('invalid_discovery', 'The OpenPets TCP endpoint host is not local or private.')
    }
    return { kind: 'tcp', host, port }
  }
  if (endpoint.startsWith('\\\\.\\pipe\\')) {
    // win32 named pipe published by the desktop app.
    if (!endpoint.startsWith('\\\\.\\pipe\\openpets-') || endpoint.includes('/')) {
      throw new OpenPetsError('invalid_discovery', 'The OpenPets named pipe endpoint is not an OpenPets pipe.')
    }
    return { kind: 'path', path: endpoint }
  }
  if (!endpoint.startsWith('/') || endpoint.includes('://') || endpoint.includes('..')) {
    throw new OpenPetsError('invalid_discovery', 'The OpenPets endpoint is not an absolute socket path.')
  }
  return { kind: 'path', path: endpoint }
}

export function validateDiscovery(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new OpenPetsError('invalid_discovery', 'The OpenPets discovery data is not an object.')
  }
  if (value.protocol !== IPC_PROTOCOL) {
    throw new OpenPetsError('invalid_discovery', 'The OpenPets discovery protocol is invalid.')
  }
  if (value.protocolVersion !== IPC_VERSION) {
    throw new OpenPetsError('invalid_discovery', 'The OpenPets discovery protocol version is not supported.')
  }
  if (typeof value.endpoint !== 'string') {
    throw new OpenPetsError('invalid_discovery', 'The OpenPets discovery endpoint is invalid.')
  }
  parseEndpoint(value.endpoint)
  if (typeof value.token !== 'string' || value.token.length < 16 || value.token.length > 256) {
    throw new OpenPetsError('invalid_discovery', 'The OpenPets discovery token is invalid.')
  }
  return {
    protocol: IPC_PROTOCOL,
    protocolVersion: IPC_VERSION,
    endpoint: value.endpoint,
    token: value.token,
    appVersion: typeof value.appVersion === 'string' ? value.appVersion : 'unknown',
    pid: typeof value.pid === 'number' ? value.pid : 0,
    platform: typeof value.platform === 'string' ? value.platform : process.platform,
  }
}

export function readDiscovery(file = getDiscoveryFile()) {
  let raw
  try {
    if (!statSync(file).isFile()) throw new Error('not a file')
    raw = readFileSync(file, 'utf8')
  } catch {
    throw new OpenPetsError('unavailable', 'The OpenPets desktop app is not running.')
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new OpenPetsError('invalid_discovery', 'The OpenPets discovery data is malformed.')
  }
  return validateDiscovery(parsed)
}

export function parseResponse(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new OpenPetsError('invalid_response', 'The OpenPets response is not an object.')
  }
  if (typeof value.id !== 'string' && value.id !== null) {
    throw new OpenPetsError('invalid_response', 'The OpenPets response id is invalid.')
  }
  if (value.ok === true) return { id: value.id, ok: true, result: value.result }
  if (
    value.ok === false &&
    typeof value.error === 'object' &&
    value.error !== null &&
    typeof value.error.code === 'string' &&
    typeof value.error.message === 'string'
  ) {
    return { id: value.id, ok: false, error: { code: value.error.code, message: value.error.message } }
  }
  throw new OpenPetsError('invalid_response', 'The OpenPets response shape is invalid.')
}

export function sendRequest(discovery, method, params = {}, options = {}) {
  return new Promise((resolve, reject) => {
    let endpoint
    try {
      endpoint = parseEndpoint(discovery.endpoint)
    } catch (error) {
      reject(error)
      return
    }
    const request = { id: randomUUID(), version: IPC_VERSION, token: discovery.token, method, params }
    let socket
    try {
      socket =
        endpoint.kind === 'tcp'
          ? net.createConnection({ host: endpoint.host, port: endpoint.port })
          : net.createConnection(endpoint.path)
    } catch {
      reject(new OpenPetsError('unavailable', 'The OpenPets desktop app is not reachable.'))
      return
    }
    let buffer = ''
    let settled = false
    const finish = (error, result) => {
      if (settled) return
      settled = true
      clearTimeout(connectTimer)
      clearTimeout(responseTimer)
      socket.destroy()
      if (error) reject(error)
      else resolve(result)
    }
    const connectTimer = setTimeout(
      () => finish(new OpenPetsError('connect_timeout', 'Timed out connecting to OpenPets.')),
      options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
    )
    const responseTimer = setTimeout(
      () => finish(new OpenPetsError('response_timeout', 'Timed out waiting for OpenPets.')),
      options.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS,
    )
    socket.setEncoding('utf8')
    socket.once('connect', () => {
      clearTimeout(connectTimer)
      socket.write(`${JSON.stringify(request)}\n`)
    })
    socket.on('data', (chunk) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      let parsed
      try {
        parsed = parseResponse(JSON.parse(buffer.slice(0, newline)))
      } catch (error) {
        finish(error)
        return
      }
      if (parsed.ok) finish(undefined, parsed.result)
      else finish(new OpenPetsError(parsed.error.code, parsed.error.message))
    })
    socket.once('error', () => finish(new OpenPetsError('unavailable', 'The OpenPets desktop app is not reachable.')))
    socket.once('end', () => finish(new OpenPetsError('connection_closed', 'OpenPets closed the connection early.')))
  })
}

export function createOpenPetsClient(options = {}) {
  const discovery = options.discovery ?? (() => readDiscovery(options.discoveryFile))
  const timeouts = {
    connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
    responseTimeoutMs: options.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS,
  }
  return {
    async status() {
      try {
        const found = discovery()
        await sendRequest(found, 'status', {}, timeouts)
        return { ok: true, appRunning: true, appVersion: found.appVersion }
      } catch (error) {
        return { ok: false, appRunning: false, reason: describeUnavailable(error) }
      }
    },
    async react(reaction) {
      if (!ALLOWED_REACTIONS.includes(reaction)) throw new OpenPetsError('invalid_reaction', 'Unknown OpenPets reaction.')
      await sendRequest(discovery(), 'pet.react', { reaction }, timeouts)
    },
    async say(message, sayOptions = {}) {
      const params = { message }
      if (sayOptions.reaction !== undefined) {
        if (!ALLOWED_REACTIONS.includes(sayOptions.reaction)) throw new OpenPetsError('invalid_reaction', 'Unknown OpenPets reaction.')
        params.reaction = sayOptions.reaction
      }
      await sendRequest(discovery(), 'pet.say', params, timeouts)
    },
  }
}

export function describeUnavailable(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  switch (code) {
    case 'unavailable':
      return 'the desktop app is not running'
    case 'connect_timeout':
      return 'the connection timed out'
    case 'connection_closed':
      return 'the connection closed early'
    case 'invalid_discovery':
      return 'the local discovery data could not be read'
    case 'remote_method_not_supported':
      return 'this action is unavailable in remote mode'
    default:
      return code === 'response_timeout' ? 'the desktop app did not answer in time' : 'the local connection failed'
  }
}

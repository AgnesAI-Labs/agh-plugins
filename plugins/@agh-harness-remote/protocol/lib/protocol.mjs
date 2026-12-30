// Dependency-free port of the upstream protocol package (src/*.ts).
//
// Only the published, side-effect-free parts are ported: the wire envelope
// catalogs and byte limits, duplicate-key-safe JSON parsing, base64url
// codecs, close-code classification and capability/version negotiation. Every
// constant below is copied from the upstream source with the same value.

// ── §24 default limits ─────────────────────────────────────────────────────
export const PROTOCOL_VERSION = 1
export const MAX_CONTROL_FRAME_BYTES = 64 * 1024
export const MAX_RELAY_FRAME_BYTES = 1024 * 1024
export const SECURE_FRAGMENT_CHUNK_BYTES = 48 * 1024
export const MAX_SECURE_MESSAGE_BYTES = 4 * 1024 * 1024
export const NEGOTIATED_SECURE_MESSAGE_BYTES = 16 * 1024 * 1024
export const HARNESS_API_TRANSFER_CHUNK_BYTES = 512 * 1024
export const MAX_COMPLETE_WORKSPACE_READ_BYTES = 32 * 1024 * 1024
export const MAX_HARNESS_API_TRANSFER_BYTES = 288 * 1024 * 1024
export const MAX_DEVICE_NAME_LENGTH = 128
export const MAX_DEVICE_PLATFORM_LENGTH = 64
export const MAX_DEVICE_VERSION_LENGTH = 64
export const MAX_AUTH_TOKEN_LENGTH = 8 * 1024
export const MAX_REMOTE_CAPABILITY_ENTRIES = 128
export const MAX_REMOTE_WORKSPACE_TYPE_ENTRIES = 32
export const HELLO_TIMEOUT_MS = 5_000
export const HOST_REGISTRATION_CODE_TTL_MS = 10 * 60_000
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000
export const HEARTBEAT_DISCONNECT_MS = 75_000
export const MAX_PENDING_RPC_PER_CONNECTION = 128
export const MAX_PENDING_PERMISSION_PER_SESSION = 16
export const MAX_ICE_CANDIDATES_PER_CONNECTION = 256
export const MAX_ACTIVE_TRANSFERS_PER_DIRECTION = 2
export const TRANSFER_IDLE_MS = 2 * 60_000
export const MAX_RPC_TEXT_INPUT_BYTES = 64 * 1024
export const MAX_FILEVIEWER_RANGE_BYTES = 512 * 1024
export const MAX_FILEVIEWER_DIRECTORY_ENTRIES = 1_000
export const MIN_REPLAY_WINDOW_EVENTS = 10_000
export const MIN_REPLAY_WINDOW_MS = 15 * 60_000
export const MAX_ALPHA_STREAMS_PER_CONNECTION = 16
export const MAX_ACP_PROMPT_BYTES = 64 * 1024
export const MAX_ACP_UPDATE_BYTES = 512 * 1024

/** Named limits in the order the upstream §24 section declares them. */
export const LIMITS = [
  { id: 'MAX_CONTROL_FRAME_BYTES', value: MAX_CONTROL_FRAME_BYTES, unit: 'bytes', scope: 'control frame ceiling' },
  { id: 'MAX_RELAY_FRAME_BYTES', value: MAX_RELAY_FRAME_BYTES, unit: 'bytes', scope: 'relay data frame ceiling' },
  { id: 'SECURE_FRAGMENT_CHUNK_BYTES', value: SECURE_FRAGMENT_CHUNK_BYTES, unit: 'bytes', scope: 'secure message fragment' },
  { id: 'MAX_SECURE_MESSAGE_BYTES', value: MAX_SECURE_MESSAGE_BYTES, unit: 'bytes', scope: 'default secure message' },
  { id: 'NEGOTIATED_SECURE_MESSAGE_BYTES', value: NEGOTIATED_SECURE_MESSAGE_BYTES, unit: 'bytes', scope: 'negotiated secure message' },
  { id: 'MAX_RPC_TEXT_INPUT_BYTES', value: MAX_RPC_TEXT_INPUT_BYTES, unit: 'bytes', scope: 'rpc text input' },
  { id: 'MAX_FILEVIEWER_RANGE_BYTES', value: MAX_FILEVIEWER_RANGE_BYTES, unit: 'bytes', scope: 'file viewer range' },
  { id: 'MAX_AUTH_TOKEN_LENGTH', value: MAX_AUTH_TOKEN_LENGTH, unit: 'bytes', scope: 'auth token length' },
  { id: 'HELLO_TIMEOUT_MS', value: HELLO_TIMEOUT_MS, unit: 'ms', scope: 'hello deadline' },
  { id: 'DEFAULT_HEARTBEAT_INTERVAL_MS', value: DEFAULT_HEARTBEAT_INTERVAL_MS, unit: 'ms', scope: 'heartbeat interval' },
  { id: 'HEARTBEAT_DISCONNECT_MS', value: HEARTBEAT_DISCONNECT_MS, unit: 'ms', scope: 'pong deadline' },
  { id: 'TRANSFER_IDLE_MS', value: TRANSFER_IDLE_MS, unit: 'ms', scope: 'transfer idle cleanup' },
  { id: 'MAX_PENDING_RPC_PER_CONNECTION', value: MAX_PENDING_RPC_PER_CONNECTION, unit: 'count', scope: 'in-flight rpc' },
  { id: 'MAX_ACTIVE_TRANSFERS_PER_DIRECTION', value: MAX_ACTIVE_TRANSFERS_PER_DIRECTION, unit: 'count', scope: 'active transfers' },
  { id: 'MIN_REPLAY_WINDOW_EVENTS', value: MIN_REPLAY_WINDOW_EVENTS, unit: 'events', scope: 'event replay window' },
]

// ── wire catalogs ──────────────────────────────────────────────────────────
export const messageTypes = ['rpc.request', 'rpc.response', 'rpc.error', 'event']

export const controlFrameTypes = [
  'hello', 'hello.ack', 'connect.request', 'connect.incoming', 'connect.accepted',
  'connect.rejected', 'secure.handshake', 'relay', 'signal.offer', 'signal.answer',
  'signal.ice', 'transport.selected', 'connection.lease.request', 'agent-share.lease',
  'agent-share.closed', 'connection.lease.ack', 'connection.lease.close',
  'host.attention.signal', 'ping', 'pong', 'error',
]

export const transportCapabilities = ['transport.lan', 'transport.p2p', 'transport.turn', 'transport.relay']
export const FAST_LAN_CAPABILITY = 'transport.lan.fast.v1'
export const ICE_PREFETCH_CAPABILITY = 'transport.ice.prefetch.v1'
export const WEBRTC_RESUME_CAPABILITY = 'transport.webrtc.resume.v1'
export const RELAY_RESUME_CAPABILITY = 'transport.relay.resume.v1'
export const ATTENTION_SIGNAL_CAPABILITY = 'attention.signal.v1'
export const PUSH_WAKE_CAPABILITY = 'push.wake.v1'
export const LARGE_SECURE_MESSAGES_CAPABILITY = 'remote.secure.16m.v1'
export const ACP_CAPABILITY = 'agent.acp.v1'

/** Control-channel capabilities negotiated in `hello` / `hello.ack`. */
export const controlCapabilities = [
  ...transportCapabilities,
  FAST_LAN_CAPABILITY,
  ICE_PREFETCH_CAPABILITY,
  WEBRTC_RESUME_CAPABILITY,
  RELAY_RESUME_CAPABILITY,
  ATTENTION_SIGNAL_CAPABILITY,
  PUSH_WAKE_CAPABILITY,
]

/** Universe of known harness/transfer capability values (§17). */
export const harnessCapabilityValues = [
  'session.transfer.export.v1', 'session.transfer.import.v1', 'remote.history.compact.v1',
  'remote.history.filter-tools.v1', 'remote.compaction.async.v1', 'remote.session.events.v1',
  'remote.session.list.archive-filter.v1', 'workspace.upload.v1', 'workspace.upload.binary.v1',
  'harness.api.v1', 'harness.api.transfer.v1', 'harness.remote.v1', 'harness.remote.v3',
  'harness.remote.transfer.v1', 'harness.remote.stream.transfer.v1',
  'workspace.download.binary.v1', 'workspace.download.office.v1',
  'workspace.download.chunk.1m.v1', 'workspace.download.window.4.v1',
  'workspace.read.binary.v1', 'codex.appserver.v1', 'codex.appserver.transfer.v1',
  'codex.project.manage.v1', 'codex.commands.v1', 'plugin.route.v1', 'plugin.stream.v1',
  'agent.backends.v1',
]

/** `remote.transport.upgrade.*` (src/transport-upgrade.ts). */
export const TRANSPORT_UPGRADE_METHODS = [
  'remote.transport.upgrade.offer',
  'remote.transport.upgrade.ice',
  'remote.transport.upgrade.activate',
  'remote.transport.upgrade.drain',
  'remote.transport.upgrade.abort',
]

/** `session.transfer.*` (src/index.ts). */
export const sessionTransferMethods = [
  'session.transfer.export.open', 'session.transfer.export.read', 'session.transfer.export.close',
  'session.transfer.import.open', 'session.transfer.import.chunk', 'session.transfer.import.commit',
  'session.transfer.import.status', 'session.transfer.import.abort',
]

/** Attention subscription rpc (src/attention.ts). */
export const attentionRpcMethods = [
  'attention.list',
  'attention.follow',
  'attention.unfollow',
  'attention.resolveToken',
  'attention.ackUnread',
]

/** `workspace.git.*` (src/workspace-git.ts). */
export const WORKSPACE_GIT_METHODS = [
  'workspace.git.status',
  'workspace.git.diff',
  'workspace.git.turns',
]

/** `model.share.*` (src/model-share.ts). */
export const MODEL_SHARE_METHODS = [
  'model.share.list',
  'model.share.open',
  'model.share.chunk',
  'model.share.close',
  'model.share.attach',
]

/**
 * The full upstream rpc catalog, in the same composition order as
 * src/index.ts: transport upgrade, session transfer, attention, workspace git,
 * model share, then the remaining business methods. The four `web` method
 * names below are wire values and stay byte-identical.
 */
export const rpcMethods = [
  ...TRANSPORT_UPGRADE_METHODS,
  ...sessionTransferMethods,
  ...attentionRpcMethods,
  ...WORKSPACE_GIT_METHODS,
  ...MODEL_SHARE_METHODS,
  'workspace.upload.lan.open', 'workspace.upload.open', 'workspace.upload.chunk',
  'workspace.upload.chunk.binary', 'workspace.upload.commit', 'workspace.upload.abort',
  'harness.transport.describe', 'remote.secure.negotiate',
  'dsh.web.open', 'dsh.web.close', 'dsh.web.lan.direct.open', 'dsh.web.lan.direct.close',
  'remote.history.configure',
  'harness.api.call', 'harness.api.transfer.open', 'harness.api.transfer.chunk',
  'harness.api.transfer.commit', 'harness.api.transfer.read', 'harness.api.transfer.close',
  'harness.api.respond', 'harness.api.stream.open', 'harness.api.stream.close',
  'harness.remote.call', 'harness.remote.transfer.open', 'harness.remote.transfer.chunk',
  'harness.remote.transfer.commit', 'harness.remote.transfer.read',
  'workspace.read.binary.open', 'workspace.read.binary.chunk',
  'workspace.download.open', 'workspace.download.chunk', 'workspace.download.close',
  'harness.remote.transfer.close', 'harness.remote.stream.open', 'harness.remote.stream.close',
  'harness.remote.compaction.submit', 'harness.remote.compaction.status',
  'harness.remote.compaction.cancel', 'loopback.call', 'codex.app.call', 'codex.app.respond',
  'codex.app.stream.open', 'codex.app.stream.close', 'codex.app.transfer.open',
  'codex.app.transfer.chunk', 'codex.app.transfer.commit', 'codex.app.transfer.read',
  'codex.app.transfer.close', 'agent.acp.call', 'agent.acp.respond', 'agent.acp.stream.open',
  'agent.acp.stream.close', 'agent.acp.transfer.open', 'agent.acp.transfer.chunk',
  'agent.acp.transfer.commit', 'agent.acp.transfer.read', 'agent.acp.transfer.close',
  'acp.initialize', 'acp.session.new', 'acp.session.load', 'acp.session.prompt',
  'acp.session.respond_permission', 'acp.session.cancel', 'acp.session.set_mode',
  'plugin.route.call', 'plugin.stream',
]

export const remoteEvents = [
  'harness.api.frame', 'harness.api.stream.closed', 'harness.remote.frame',
  'harness.remote.stream.closed', 'codex.app.frame', 'codex.app.stream.closed',
  'agent.acp.frame', 'agent.acp.stream.closed', 'agent.acp.catalog.changed',
  'acp.session.update', 'acp.session.request_permission', 'acp.session.closed',
  'remote.transport.upgrade.ice', 'attention.follow.event', 'plugin.stream.frame',
]

/** §23 error codes grouped by the section comments of the upstream source. */
export const errorCodeGroups = [
  { group: 'protocol', codes: ['INVALID_MESSAGE', 'UNSUPPORTED_VERSION', 'CAPABILITY_NOT_SUPPORTED', 'METHOD_NOT_FOUND', 'METHOD_NOT_ALLOWED', 'REQUEST_CONFLICT', 'FRAME_TOO_LARGE', 'RATE_LIMITED'] },
  { group: 'auth', codes: ['AUTH_REQUIRED', 'AUTH_INVALID', 'ACCOUNT_AUTH_REQUIRED', 'TOKEN_EXPIRED', 'DEVICE_NOT_FOUND', 'DEVICE_REVOKED', 'DEVICE_OWNERSHIP_REQUIRED', 'AGENT_SHARE_REVOKED', 'AGENT_SHARE_FORBIDDEN', 'MEMBERSHIP_REQUIRED', 'PEER_IDENTITY_MISMATCH', 'HOST_REGISTRATION_CODE_NOT_FOUND', 'HOST_REGISTRATION_CODE_EXPIRED', 'HOST_REGISTRATION_CODE_CONSUMED'] },
  { group: 'transport', codes: ['HOST_OFFLINE', 'CONNECTION_NOT_FOUND', 'CONNECTION_FAILED', 'CONNECTION_REPLACED', 'P2P_FAILED', 'TURN_UNAVAILABLE', 'RELAY_UNAVAILABLE', 'SLOW_CONSUMER', 'SECURE_CHANNEL_FAILED'] },
  { group: 'harness', codes: ['HARNESS_UNAVAILABLE', 'HARNESS_VERSION_INCOMPATIBLE', 'RESPONSE_TOO_LARGE', 'SESSION_NOT_FOUND', 'SESSION_NOT_READY', 'AGENT_BUSY', 'PERMISSION_DENIED', 'PERMISSION_NOT_PENDING', 'RPC_TIMEOUT', 'FULL_RESYNC_REQUIRED', 'INTERNAL_ERROR'] },
]

export const errorCodes = errorCodeGroups.flatMap(entry => entry.codes)

// ── duplicate-key-safe wire JSON (src/wire-json.ts) ────────────────────────
/**
 * Reject duplicate keys before callers use parsed wire values.
 * Any parse failure is replaced by a fixed message so parser errors can never
 * echo credentials or business content.
 */
export function parseWireJson(text) {
  try {
    if (typeof text !== 'string') throw new Error('not text')
    const value = JSON.parse(text)
    const objects = []
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index]
      if (char === '{') objects.push(new Set())
      else if (char === '[') objects.push(undefined)
      else if (char === '}' || char === ']') objects.pop()
      else if (char === '"') {
        const start = index
        for (index += 1; index < text.length; index += 1) {
          if (text[index] === '\\') index += 1
          else if (text[index] === '"') break
        }
        let next = index + 1
        while (next < text.length && /\s/u.test(text[next])) next += 1
        if (text[next] !== ':') continue
        const keys = objects[objects.length - 1]
        const key = JSON.parse(text.slice(start, index + 1))
        if (!keys) continue
        if (keys.has(key)) throw new Error('Duplicate JSON field.')
        keys.add(key)
      }
    }
    return value
  } catch {
    throw new Error('Invalid wire JSON.')
  }
}

// ── base64url (src/base64url.ts) ──────────────────────────────────────────
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/

export function toBase64Url(bytes) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url')
}

export function fromBase64Url(value) {
  if (value.length % 4 === 1 || !BASE64URL_PATTERN.test(value)) {
    throw new Error('Invalid base64url input')
  }
  return new Uint8Array(Buffer.from(value, 'base64url'))
}

// ── close semantics (src/close-semantics.ts) ──────────────────────────────
export const SERVER_SHUTDOWN_REASON = 'server shutdown'
export const SERVER_SHUTDOWN_CLOSE_CODES = [4009, 4001, 1013]
export const HEARTBEAT_TIMEOUT_CLOSE_CODE = 4009
export const HEARTBEAT_TIMEOUT_REASON = 'heartbeat timeout'
export const HEARTBEAT_CONNECTION_FAILED_REASON = 'CONNECTION_FAILED'
export const TRANSIENT_CONTROL_CLOSE_CODES = [1000, 1001, 1006, 1011, 1012, 1013]
export const TERMINAL_CONTROL_CLOSE_CODES = [4003, 4004]

function normalizeReason(reason) {
  return typeof reason === 'string' ? reason.trim() : ''
}

export function isServerShutdownClose(code, reason) {
  return SERVER_SHUTDOWN_CLOSE_CODES.includes(code) && normalizeReason(reason) === SERVER_SHUTDOWN_REASON
}

export function isHeartbeatTimeoutClose(code, reason) {
  return (code === HEARTBEAT_TIMEOUT_CLOSE_CODE && normalizeReason(reason) === HEARTBEAT_TIMEOUT_REASON)
    || (code === 4001 && normalizeReason(reason) === HEARTBEAT_CONNECTION_FAILED_REASON)
}

/** One classifier shared by every endpoint; unknown codes are not retryable. */
export function classifyControlClose(code, reason) {
  const serverShutdown = isServerShutdownClose(code, reason)
  const heartbeatTimeout = isHeartbeatTimeoutClose(code, reason)
  return {
    serverShutdown,
    heartbeatTimeout,
    retryable: serverShutdown || heartbeatTimeout || TRANSIENT_CONTROL_CLOSE_CODES.includes(code),
    replaced: code === 4003,
  }
}

// ── negotiation (src/index.ts) ────────────────────────────────────────────
export function selectProtocolVersion(offered, supported = [PROTOCOL_VERSION]) {
  const supportedVersions = new Set(supported)
  return [...offered]
    .filter(version => supportedVersions.has(version))
    .sort((left, right) => right - left)[0]
}

export function selectCapabilities(offered, supported) {
  const offeredCapabilities = new Set(offered)
  return [...new Set(supported)].filter(capability => offeredCapabilities.has(capability))
}

export function acceptNegotiatedCapabilities(offered, negotiated) {
  const accepted = negotiated ?? ['transport.relay']
  if (selectCapabilities(accepted, offered).length !== accepted.length) {
    throw new Error('Server selected a capability that the peer did not offer.')
  }
  return [...accepted]
}

// ── envelope inspection ───────────────────────────────────────────────────
/**
 * Decode one wire frame and describe it. Sizes are byte lengths of the UTF-8
 * text, matching the frame ceilings the transport enforces.
 */
export function inspectFrame(text) {
  const bytes = Buffer.byteLength(text, 'utf8')
  const value = parseWireJson(text)
  const notes = []
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    const shape = value === null ? 'null' : Array.isArray(value) ? 'an array' : typeof value
    return {
      ok: false,
      bytes,
      ceiling: MAX_CONTROL_FRAME_BYTES,
      kind: 'unknown',
      type: undefined,
      id: undefined,
      v: undefined,
      timestamp: undefined,
      payloadKeys: [],
      notes: [`frame is ${shape}, not a JSON object with the envelope fields`],
    }
  }
  if (value.v !== PROTOCOL_VERSION) notes.push(`v is ${JSON.stringify(value.v)}, expected ${PROTOCOL_VERSION}`)
  if (typeof value.id !== 'string' || !value.id) notes.push('id must be a non-empty string')
  if (typeof value.timestamp !== 'number' || !Number.isFinite(value.timestamp)) notes.push('timestamp must be a finite number')
  if (!controlFrameTypes.includes(value.type) && !messageTypes.includes(value.type)) {
    notes.push(`type ${JSON.stringify(value.type)} is not a control frame or remote message type`)
  }
  if (messageTypes.includes(value.type) && value.v !== undefined && value.v !== PROTOCOL_VERSION) {
    notes.push('remote messages carry v but no control-only fields')
  }
  const isControl = controlFrameTypes.includes(value.type)
  const ceiling = isControl ? MAX_CONTROL_FRAME_BYTES : MAX_RELAY_FRAME_BYTES
  if (bytes > ceiling) notes.push(`frame is ${bytes} bytes and exceeds the ${ceiling} byte ceiling`)
  const payload = value.payload
  return {
    ok: notes.length === 0,
    bytes,
    ceiling,
    kind: isControl ? 'control' : messageTypes.includes(value.type) ? 'message' : 'unknown',
    type: value.type,
    id: value.id,
    v: value.v,
    timestamp: value.timestamp,
    payloadKeys: payload && typeof payload === 'object' && !Array.isArray(payload) ? Object.keys(payload) : [],
    notes,
  }
}

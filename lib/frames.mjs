// Protocol v1 frame surface: one text frame is one JSON object, at most 10 MiB.
// Wire names, field names and capability strings are protocol values and stay verbatim.

export const WS_PATH = '/ios/v1'
export const PAIR_TOKEN_PATH = '/remote-bridge/pair/token'
export const PROTOCOL_VERSION = 1
export const PROTOCOL_MINOR = 23
export const SERVER_ID = 'agh-remote-bridge'
export const MAX_FRAME_BYTES = 10485760
export const MAX_SEQ = Number.MAX_SAFE_INTEGER

export const FRAME_REQUEST = 'req'
export const FRAME_RESPONSE = 'res'
export const FRAME_EVENT = 'ev'
export const FRAME_PING = 'ping'
export const FRAME_PONG = 'pong'

export const UNPAIRED_METHODS = Object.freeze(['hello', 'pair.begin', 'pair.finish'])

export const KNOWN_METHODS = Object.freeze([
  'hello',
  'session.list',
  'session.titles',
  'session.snapshot',
  'session.history',
  'session.history.deep',
  'session.prompt',
  'session.interrupt',
  'session.attachment',
  'session.attachment.path',
  'session.permissions',
  'session.setPermission',
  'session.models',
  'session.setModel',
  'session.setEffort',
  'pair.begin',
  'pair.finish',
  'approval.resolve',
  'question.answer',
  'question.list',
  'jobs.list',
  'presets.list',
  'session.create',
  'session.fork',
  'session.commands',
  'session.command',
  'session.rename',
  'session.pin',
  'session.unpin',
  'session.archive',
  'session.unarchive',
  'workspace.list',
  'squads.state',
  'squads.list',
  'squads.runs',
  'squads.runMember',
  'squads.runSquad',
  'push.register',
  'usage.session',
  'usage.balance',
  'usage.stats',
  'ui.event',
  'ui.list',
  'relay.grant',
  'approval.list',
  'push.prefs',
  'host.readiness',
  'devices.list',
  'devices.revoke',
  'jobs.output',
  'jobs.kill',
  'schedule.deliveryLimits',
  'schedule.catalog',
  'schedule.create',
  'schedule.list',
  'schedule.view',
  'schedule.history',
  'schedule.run',
  'schedule.deleteInactive',
  'schedule.edit',
  'session.queue',
  'session.queue.update',
  'session.queue.resume',
  'search.global',
  'session.fileReferences',
  'session.fileStage',
  'files.list',
  'files.read',
  'files.stat',
  'files.readBytes',
  'files.search',
  'diagnostics.link',
  'plugins.list',
  'terminal.list',
  'terminal.shells',
  'terminal.create',
  'terminal.attach',
  'terminal.input',
  'terminal.detach',
  'terminal.close',
  'terminal.rename',
  'terminal.handBack',
])

// Only capabilities this host actually serves are advertised in hello.
export const SERVED_CAPABILITIES = Object.freeze(['ui.v1', 'ui.list.v1', 'host.ops.v1'])

// Every capability string the upstream protocol defines; the directory lists
// them beside the served subset instead of advertising them as available.
export const PROTOCOL_CAPABILITIES = Object.freeze([
  'session.snapshot.trim.v1',
  'session.snapshot.page.v1',
  'questions.v1',
  'questions.list.v1',
  'subagent.thread.v1',
  'jobs.v1',
  'agents.v1',
  'delta.v1',
  'session.list.omit-archived.v1',
  'session.deep-history.v1',
  'frame.deflate.v1',
  'session.list.compact.v1',
  'session.snapshot.since.v1',
  'session.fork.v1',
  'commands.v1',
  'workspace.v1',
  'session.admin.v1',
  'squads.v1',
  'push.v1',
  'usage.v1',
  'usage.stats.v1',
  'ui.v1',
  'ui.list.v1',
  'session.attachment.path.v1',
  'approvals.query.v1',
  'push.prefs.v1',
  'push.fcm.v1',
  'host.ops.v1',
  'jobs.output.v1',
  'jobs.kill.v1',
  'schedule.v1',
  'queue.v1',
  'queue.edit.v1',
  'search.v1',
  'session.file-references.v1',
  'prompt.file.v1',
  'files.read.v1',
  'diagnostics.v1',
  'terminal.v1',
])

export class FrameError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'FrameError'
    this.code = code
  }
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isUint = (value) => Number.isSafeInteger(value) && value >= 0

export function byteLengthOf(text) {
  return Buffer.byteLength(text, 'utf8')
}

function assertSize(text) {
  if (byteLengthOf(text) > MAX_FRAME_BYTES) {
    throw new FrameError('frame-too-large', `frame exceeds ${MAX_FRAME_BYTES} bytes`)
  }
}

function stringify(payload) {
  const text = JSON.stringify(payload)
  assertSize(text)
  return text
}

export function encodeRequest({ id, method, params }) {
  if (!isUint(id)) throw new FrameError('frame-invalid', 'request id must be a non-negative safe integer')
  if (typeof method !== 'string' || method === '') throw new FrameError('frame-invalid', 'request needs a method')
  return stringify({ t: FRAME_REQUEST, id, m: method, p: params ?? {} })
}

export function encodeResponse({ id, result }) {
  if (!isUint(id)) throw new FrameError('frame-invalid', 'response id must be a non-negative safe integer')
  return stringify({ t: FRAME_RESPONSE, id, ok: true, r: result ?? {} })
}

export function encodeErrorResponse({ id, code, msg }) {
  if (!isUint(id)) throw new FrameError('frame-invalid', 'response id must be a non-negative safe integer')
  if (typeof code !== 'string' || code === '') throw new FrameError('frame-invalid', 'error response needs a code')
  return stringify({ t: FRAME_RESPONSE, id, ok: false, e: { code, msg: String(msg ?? '') } })
}

export function encodeEvent({ seq, method, payload }) {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new FrameError('frame-invalid', 'event seq starts at 1')
  if (typeof method !== 'string' || method === '') throw new FrameError('frame-invalid', 'event needs a topic')
  return stringify({ t: FRAME_EVENT, seq, m: method, p: payload ?? {} })
}

export function encodePing(ts) {
  return stringify({ t: FRAME_PING, ts })
}

export function encodePong(ts) {
  return stringify({ t: FRAME_PONG, ts })
}

// Decode one text frame. Returns a normalized descriptor; every unknown or
// malformed shape is a FrameError, never a partially accepted frame.
export function decodeFrame(text) {
  if (typeof text !== 'string') throw new FrameError('frame-invalid', 'frames are text')
  assertSize(text)
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new FrameError('frame-not-json', 'frame is not one JSON object')
  }
  if (!isRecord(parsed)) throw new FrameError('frame-invalid', 'frame is not one JSON object')
  const type = parsed.t
  if (type === FRAME_REQUEST) {
    if (!isUint(parsed.id)) throw new FrameError('frame-invalid', 'request id must be a non-negative safe integer')
    if (typeof parsed.m !== 'string' || parsed.m === '') throw new FrameError('frame-invalid', 'request needs a method')
    if (parsed.p !== undefined && !isRecord(parsed.p)) throw new FrameError('frame-invalid', 'request params must be an object')
    return { kind: 'request', id: parsed.id, method: parsed.m, params: parsed.p ?? {} }
  }
  if (type === FRAME_RESPONSE) {
    if (!isUint(parsed.id)) throw new FrameError('frame-invalid', 'response id must be a non-negative safe integer')
    if (typeof parsed.ok !== 'boolean') throw new FrameError('frame-invalid', 'response needs a boolean ok')
    if (parsed.ok === true) return { kind: 'response', id: parsed.id, ok: true, result: parsed.r ?? {} }
    const error = isRecord(parsed.e) ? parsed.e : {}
    return {
      kind: 'response',
      id: parsed.id,
      ok: false,
      error: { code: typeof error.code === 'string' ? error.code : 'unknown', msg: typeof error.msg === 'string' ? error.msg : '' },
    }
  }
  if (type === FRAME_EVENT) {
    if (!Number.isSafeInteger(parsed.seq) || parsed.seq < 1) throw new FrameError('frame-invalid', 'event seq starts at 1')
    if (typeof parsed.m !== 'string' || parsed.m === '') throw new FrameError('frame-invalid', 'event needs a topic')
    return { kind: 'event', seq: parsed.seq, method: parsed.m, payload: parsed.p ?? {} }
  }
  if (type === FRAME_PING || type === FRAME_PONG) {
    if (!Number.isFinite(parsed.ts)) throw new FrameError('frame-invalid', `${type} needs a numeric ts`)
    return { kind: type, ts: parsed.ts }
  }
  throw new FrameError('frame-invalid', `unknown frame type ${JSON.stringify(type)}`)
}

// seq numbers the events one connection received, starting at 1. It is per
// connection state, never a resumed history cursor.
export function createEventSequencer(start = 0) {
  let last = Number.isSafeInteger(start) && start >= 0 ? start : 0
  return {
    next() {
      last += 1
      return last
    },
    get last() {
      return last
    },
  }
}

export function isMethodKnown(method) {
  return KNOWN_METHODS.includes(method)
}

export function isMethodUnpaired(method) {
  return UNPAIRED_METHODS.includes(method)
}

export function helloFrame({ capabilities = [], extensions = [], auth = 'unpaired' } = {}) {
  const extensionNames = new Set(extensions)
  for (const name of capabilities) {
    if (!SERVED_CAPABILITIES.includes(name)) extensionNames.add(name)
  }
  return {
    proto: PROTOCOL_VERSION,
    minor: PROTOCOL_MINOR,
    server: SERVER_ID,
    capabilities: [...SERVED_CAPABILITIES],
    extensions: [...extensionNames].filter((name) => !SERVED_CAPABILITIES.includes(name)),
    resume: 'snapshot',
    auth,
  }
}

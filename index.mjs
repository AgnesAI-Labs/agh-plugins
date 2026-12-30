// Offline planning tools derived from the remote transport library:
// relay token-bucket pacing, serialized encrypted send queue, control lease audit.

const KIND = Symbol.for('TypeBox.Kind')

// The host loads this module with its own TypeBox resolver. Fall back to an equivalent
// schema builder when the module is evaluated without that resolver (author test, preview).
const fallbackType = {
  Object: (properties, options = {}) => ({
    [KIND]: 'Object',
    type: 'object',
    properties,
    required: options.required ?? [],
    additionalProperties: options.additionalProperties ?? false,
  }),
  Optional: (schema) => schema,
  Array: (items, options = {}) => ({ [KIND]: 'Array', type: 'array', items, ...options }),
  Integer: (options = {}) => ({ [KIND]: 'Integer', type: 'integer', ...options }),
  String: (options = {}) => ({ [KIND]: 'String', type: 'string', ...options }),
  Union: (anyOf) => ({ [KIND]: 'Union', anyOf }),
  Literal: (value) => ({ [KIND]: 'Literal', const: value, type: typeof value }),
}

let Type = fallbackType
try {
  const typebox = await import('@sinclair/typebox')
  if (typebox?.Type) Type = typebox.Type
} catch { /* keep the fallback builder */ }

const DEFAULT_BURST_BYTES = 384 * 1024
const DEFAULT_BYTES_PER_SECOND = 1024 * 1024
const DEFAULT_HIGH_WATER_BYTES = 512 * 1024
const DEFAULT_SERIAL_MAX_BYTES = 8 * 1024 * 1024
const DEFAULT_SERIAL_MAX_COUNT = 256
const DEFAULT_SERIAL_MAX_CONSECUTIVE_HIGH = 8
const ACK_WINDOW_MS = 30_000
const LEASE_MS = 300_000

const textResult = (text, extra = {}) => ({ content: [{ type: 'text', text }], ...extra })
const failResult = (text) => textResult(text, { isError: true })
const round = (value, digits = 3) => {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch { /* fall through to empty input */ }
  }
  return {}
}

function positiveInt(value, fallback) {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback
}

// Mirrors RelaySendPacer.consume: burst-sized token bucket, refilled by rate.
export function relaySendPlan({ frameBytes = [], frameCount, bytesPerFrame, burstBytes, bytesPerSecond, bufferedBytes, highWaterBytes } = {}) {
  const burst = positiveInt(burstBytes, DEFAULT_BURST_BYTES)
  const rate = positiveInt(bytesPerSecond, DEFAULT_BYTES_PER_SECOND)
  const highWater = positiveInt(highWaterBytes, DEFAULT_HIGH_WATER_BYTES)
  const perFrame = Math.floor(Number(bytesPerFrame) || 0)
  const count = Math.min(64, Math.max(0, Math.floor(Number(frameCount) || 0)))
  const source = Array.isArray(frameBytes) && frameBytes.length > 0
    ? frameBytes
    : count > 0 && perFrame > 0
      ? Array.from({ length: count }, () => perFrame)
      : []
  const frames = source
    .map((bytes) => Number(bytes))
    .filter((bytes) => Number.isFinite(bytes) && bytes >= 0)
    .slice(0, 64)
    .map((bytes) => Math.floor(bytes))

  let tokens = burst
  let clockMs = 0
  const rows = frames.map((bytes, index) => {
    const cost = Math.max(0, bytes)
    const target = Math.min(cost, burst)
    let waitMs = 0
    while (tokens < target) {
      const deficit = target - tokens
      const step = Math.max(1, Math.ceil((deficit / rate) * 1000))
      waitMs += step
      clockMs += step
      tokens = Math.min(burst, tokens + (step * rate) / 1000)
    }
    tokens -= cost
    return {
      frame: index + 1,
      bytes: cost,
      queuedAboveBurst: cost > burst,
      waitMs,
      elapsedMs: clockMs,
    }
  })

  const buffered = Number.isFinite(Number(bufferedBytes)) ? Math.max(0, Math.floor(Number(bufferedBytes))) : null
  const summary = {
    frames: rows.length,
    totalBytes: rows.reduce((sum, row) => sum + row.bytes, 0),
    totalWaitMs: clockMs,
    theoreticalSeconds: round(rows.reduce((sum, row) => sum + row.bytes, 0) / rate, 3),
    burstBytes: burst,
    bytesPerSecond: rate,
  }
  if (buffered !== null) {
    summary.bufferedBytes = buffered
    summary.highWaterBytes = highWater
    summary.capacityBlocked = buffered > highWater
    summary.capacityNote = buffered > highWater
      ? 'socket buffer is above the high-water mark; waitForRelayCapacity polls until it drains or the stall timeout fires'
      : 'socket buffer is below the high-water mark; the next send proceeds immediately'
  }
  return { rows, summary }
}

// Mirrors SerialSend: byte/count admission limits plus high/normal interleaving.
export function serialSendPlan({ items = [], maxBytes, maxCount, maxConsecutiveHigh } = {}) {
  const limitBytes = positiveInt(maxBytes, DEFAULT_SERIAL_MAX_BYTES)
  const limitCount = positiveInt(maxCount, DEFAULT_SERIAL_MAX_COUNT)
  const maxHigh = positiveInt(maxConsecutiveHigh, DEFAULT_SERIAL_MAX_CONSECUTIVE_HIGH)
  const queued = (Array.isArray(items) ? items : [])
    .slice(0, 256)
    .map((item, index) => {
      const source = item && typeof item === 'object' ? item : {}
      const bytes = Math.max(0, Math.floor(Number(source.bytes) || 0))
      return {
        seq: index + 1,
        bytes,
        priority: source.priority === 'high' ? 'high' : 'normal',
      }
    })

  let bytes = 0
  let count = 0
  const accepted = []
  for (const item of queued) {
    if (bytes + item.bytes > limitBytes || count >= limitCount) {
      item.rejected = 'Encrypted send queue exceeds its limit'
      continue
    }
    bytes += item.bytes
    count += 1
    accepted.push(item)
  }

  const high = []
  const normal = []
  for (const item of accepted) (item.priority === 'high' ? high : normal).push(item)
  let consecutiveHigh = 0
  const order = []
  const take = (queue, kind) => {
    const item = queue.shift()
    consecutiveHigh = kind === 'high' ? consecutiveHigh + 1 : 0
    order.push(item)
  }
  while (high.length > 0 || normal.length > 0) {
    if (high.length > 0 && normal.length === 0) take(high, 'high')
    else if (high.length > 0 && normal.length > 0) {
      if (consecutiveHigh < maxHigh) take(high, 'high')
      else take(normal, 'normal')
    } else take(normal, 'normal')
  }
  order.forEach((item, index) => { item.drainPosition = index + 1 })

  const rows = [...accepted, ...queued.filter((item) => item.rejected !== undefined)].map((item) => ({
    seq: item.seq,
    priority: item.priority,
    bytes: item.bytes,
    admitted: item.rejected === undefined,
    drainPosition: item.drainPosition ?? 0,
    note: item.rejected ?? 'queued',
  }))
  return {
    rows,
    summary: {
      submitted: queued.length,
      admitted: accepted.length,
      rejected: queued.length - accepted.length,
      queuedBytes: accepted.reduce((sum, item) => sum + item.bytes, 0),
      maxBytes: limitBytes,
      maxCount: limitCount,
      maxConsecutiveHigh: maxHigh,
    },
  }
}

export function controlLeaseAudit({ connectionId = 'conn-1', events = [] } = {}) {
  const timeline = (Array.isArray(events) ? events : [])
    .slice(0, 128)
    .map((event) => (event && typeof event === 'object' ? event : {}))
    .map((event, index) => ({
      atMs: Math.max(0, Math.floor(Number(event.atMs) || 0)),
      type: event.type === 'ack' ? 'ack' : 'request',
      requestId: event.requestId === undefined ? undefined : String(event.requestId),
      connectionId: event.connectionId === undefined ? undefined : String(event.connectionId),
      ackLeaseMs: event.ackLeaseMs === undefined ? LEASE_MS : Number(event.ackLeaseMs),
      ticket: event.ticket === undefined ? 'ticket-ok' : String(event.ticket),
      index,
    }))
    .sort((left, right) => left.atMs - right.atMs || left.index - right.index)

  let confirmed = false
  let deadline
  const inFlight = new Map() // requestId -> sentAt
  const rows = []

  for (const event of timeline) {
    if (event.type === 'request') {
      const requestId = event.requestId ?? String(inFlight.size + 1)
      if (confirmed && deadline !== undefined && event.atMs >= deadline) {
        rows.push({
          atMs: event.atMs,
          event: 'request',
          requestId,
          decision: 'rejected',
          reason: 'lease-expired',
          remainingMs: 0,
        })
        continue
      }
      inFlight.set(requestId, event.atMs)
      rows.push({
        atMs: event.atMs,
        event: 'request',
        requestId,
        decision: 'sent',
        reason: 'renewal',
        remainingMs: deadline === undefined ? 0 : Math.max(0, deadline - event.atMs),
      })
      continue
    }

    const requestId = event.requestId ?? ''
    const base = { atMs: event.atMs, event: 'ack', requestId }
    const reject = (reason) => rows.push({ ...base, decision: 'rejected', reason, remainingMs: deadline === undefined ? 0 : Math.max(0, deadline - event.atMs) })
    const expired = deadline !== undefined && event.atMs >= deadline
    if (!confirmed && deadline === undefined && inFlight.size === 0) {
      reject('lease-inactive')
      continue
    }
    if (expired) {
      reject('lease-inactive')
      continue
    }
    const ackConnection = event.connectionId ?? connectionId
    if (ackConnection !== connectionId) {
      reject('connection-mismatch')
      continue
    }
    if (Math.floor(event.ackLeaseMs) !== LEASE_MS) {
      inFlight.delete(requestId)
      reject('invalid-lease-ms')
      continue
    }
    if (event.ticket.length === 0) {
      inFlight.delete(requestId)
      reject('invalid-ticket')
      continue
    }
    const sentAt = inFlight.get(requestId)
    if (sentAt === undefined) {
      reject('unknown-request-id')
      continue
    }
    if (event.atMs - sentAt >= ACK_WINDOW_MS) {
      inFlight.delete(requestId)
      reject('late-ack')
      continue
    }
    for (const [id, time] of inFlight) if (time <= sentAt) inFlight.delete(id)
    deadline = confirmed && deadline !== undefined
      ? Math.max(deadline, sentAt + LEASE_MS)
      : sentAt + LEASE_MS
    confirmed = true
    rows.push({ ...base, decision: 'accepted', reason: 'lease-confirmed', remainingMs: deadline - event.atMs })
  }

  return {
    rows,
    summary: {
      connectionId,
      events: timeline.length,
      accepted: rows.filter((row) => row.decision === 'accepted').length,
      rejected: rows.filter((row) => row.decision === 'rejected').length,
      confirmed,
      remainingMs: deadline === undefined ? 0 : Math.max(0, deadline - (timeline.at(-1)?.atMs ?? 0)),
    },
  }
}

const frameSchema = Type.Object(
  {
    frameBytes: Type.Optional(
      Type.Array(Type.Integer({ minimum: 0, maximum: 1048576 }), {
        maxItems: 64,
        description: 'Encrypted frame sizes in bytes, in send order.',
      }),
    ),
    frameCount: Type.Optional(
      Type.Integer({ minimum: 1, maximum: 64, description: 'Number of equal-sized frames, used when frameBytes is empty.' }),
    ),
    bytesPerFrame: Type.Optional(
      Type.Integer({ minimum: 1, maximum: 1048576, description: 'Size of each frame when frameCount is used.' }),
    ),
    burstBytes: Type.Optional(Type.Integer({ minimum: 1, description: 'Token bucket burst size in bytes (default 384 KiB).' })),
    bytesPerSecond: Type.Optional(Type.Integer({ minimum: 1, description: 'Relay token refill rate in bytes per second (default 1 MiB/s).' })),
    bufferedBytes: Type.Optional(Type.Integer({ minimum: 0, description: 'Current socket bufferedAmount, if known.' })),
    highWaterBytes: Type.Optional(Type.Integer({ minimum: 1, description: 'Backpressure high-water mark (default 512 KiB).' })),
  },
  { additionalProperties: false },
)

const serialSchema = Type.Object(
  {
    items: Type.Optional(
      Type.Array(
        Type.Object(
          {
            bytes: Type.Optional(Type.Integer({ minimum: 0, maximum: 268435456 })),
            priority: Type.Optional(Type.Union([Type.Literal('high'), Type.Literal('normal')])),
          },
          { additionalProperties: false },
        ),
        { maxItems: 256, description: 'Queued sends with byte size and priority.' },
      ),
    ),
    maxBytes: Type.Optional(Type.Integer({ minimum: 1, description: 'Queue byte ceiling (default 8 MiB).' })),
    maxCount: Type.Optional(Type.Integer({ minimum: 1, description: 'Queue entry ceiling (default 256).' })),
    maxConsecutiveHigh: Type.Optional(
      Type.Integer({ minimum: 1, description: 'High-priority burst before one normal send (default 8).' }),
    ),
  },
  { additionalProperties: false },
)

const leaseSchema = Type.Object(
  {
    connectionId: Type.Optional(Type.String({ maxLength: 128, description: 'Connection identifier the lease belongs to.' })),
    events: Type.Optional(
      Type.Array(
        Type.Object(
          {
            atMs: Type.Integer({ minimum: 0, maximum: 86400000 }),
            type: Type.Union([Type.Literal('request'), Type.Literal('ack')]),
            requestId: Type.Optional(Type.String({ maxLength: 64 })),
            connectionId: Type.Optional(Type.String({ maxLength: 128 })),
            ackLeaseMs: Type.Optional(Type.Integer({ minimum: 0 })),
            ticket: Type.Optional(Type.String({ maxLength: 256 })),
          },
          { additionalProperties: false },
        ),
        { maxItems: 128, description: 'Ordered lease requests and acknowledgements with relative times in milliseconds.' },
      ),
    ),
  },
  { additionalProperties: false },
)

const ROWS_META = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
}

function render(toolName, plan, extraLines = []) {
  const header = [
    `# ${toolName}`,
    '',
    '```json',
    JSON.stringify(plan.rows),
    '```',
    '',
  ]
  const summary = Object.entries(plan.summary).map(([key, value]) => `- ${key}: ${value}`)
  return [...header, ...extraLines.filter(Boolean), ...summary].join('\n')
}

export const main = {
  name: 'remote-webrtc-planner',
  apply(ctx) {
    ctx.tools.register({
      name: 'webrtc_relay_send_plan',
      description:
        'Plan relay send pacing for encrypted frames: token-bucket waits, burst overflow and socket backpressure state. Pure arithmetic, no network access.',
      parameters: frameSchema,
      meta: ROWS_META,
      async execute(raw) {
        try {
          const plan = relaySendPlan(parseArgs(raw))
          const bufferState = plan.summary.capacityBlocked ? 'above-high-water' : 'ok'
          const rows = plan.rows.map((row) => ({ ...row, bufferState }))
          if (rows.length === 0) {
            return textResult('No frames to plan: pass frameBytes with the encrypted frame sizes in send order.')
          }
          return textResult(JSON.stringify(rows))
        } catch (error) {
          return failResult(`relay send plan failed: ${error?.message || String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'webrtc_serial_send_plan',
      description:
        'Plan the serialized encrypted send queue: admission against byte/count ceilings, rejection order and the resulting high/normal drain order.',
      parameters: serialSchema,
      meta: ROWS_META,
      async execute(raw) {
        try {
          const plan = serialSendPlan(parseArgs(raw))
          const notes = plan.summary.rejected > 0 ? ['> rejected entries never enter the queue and do not consume byte budget.'] : []
          return textResult(render('webrtc_serial_send_plan', plan, notes))
        } catch (error) {
          return failResult(`serial send plan failed: ${error?.message || String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'webrtc_control_lease_audit',
      description:
        'Audit a control lease timeline: which acknowledgements are accepted, which are rejected and why (mismatch, bad lease, late or unknown ACK), and when the lease expires.',
      parameters: leaseSchema,
      meta: ROWS_META,
      async execute(raw) {
        try {
          const plan = controlLeaseAudit(parseArgs(raw))
          const notes = plan.summary.confirmed
            ? ['> confirmed lease may detach only until remainingMs reaches zero; socket activity does not renew it.']
            : ['> no acknowledgement confirmed the lease: the session stays control-attached.']
          return textResult(render('webrtc_control_lease_audit', plan, notes))
        } catch (error) {
          return failResult(`control lease audit failed: ${error?.message || String(error)}`)
        }
      },
    })
  },
}

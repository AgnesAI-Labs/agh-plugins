/* Team hub wire vocabulary (protocol v1).
 *
 * The hub owns collaboration state; this plugin owns execution. These constants are the
 * frozen values the hub's gates are calibrated against, so they stay exactly as the protocol
 * fixes them: the header name and version, the API prefix, the cadence, and the two byte caps.
 */

export const HUB_PROTOCOL_VERSION = '1.0.0'

export const HUB_PROTOCOL_HEADER = 'X-Team-Hub-Protocol-Version'

export const HUB_API_PREFIX = '/api/v1'

export const CLIENT_VERSION = '0.4.41'

export const HEARTBEAT_INTERVAL_MS = 15_000

export const LEASE_RENEW_INTERVAL_MS = 20_000

export const EXECUTION_SUMMARY_LIMIT = 4_000

export const COMMENT_LIMIT_BYTES = 32_768

export const QUESTION_REPORT_MAX_LENGTH = 4_000

export const ISSUE_STATUSES = [
  'todo',
  'assigned',
  'waiting_host',
  'running',
  'in_review',
  'done',
  'canceled',
  'failed',
]

/** Statuses a host may still claim: an issue is handed out before anyone runs it. */
export const CLAIMABLE_STATUSES = 'assigned,waiting_host'

/**
 * Refusals that can still land on a retry. 401 matters because a rotated Host Token makes the
 * same settlement valid again, 408 and 429 are transport pressure, and a 4xx without the hub's
 * error envelope comes from a CDN or firewall in front of the hub rather than from its gates.
 */
export const RETRYABLE_4XX = new Set([401, 408, 429])

/** Byte length in UTF-8, which is what the hub caps comments by. */
export function byteLength(text) {
  return new TextEncoder().encode(text).length
}

/** No client may echo a token; every surface reports only whether one is configured. */
export function redactToken(text) {
  return typeof text === 'string' ? text.replace(/\b[A-Za-z0-9._~+/=-]{24,}\b/g, '[redacted]') : ''
}

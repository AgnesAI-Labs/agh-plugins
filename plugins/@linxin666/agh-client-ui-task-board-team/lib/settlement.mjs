/* Settlement mapping.
 *
 * Only a succeeded execution enters review; every other outcome is `failed` with the recorded
 * reason, and the summary is clipped to the protocol's 4000-character cap. Every write-back
 * names the attempt that ran, so a settlement can be attributed after a long run.
 */

import { EXECUTION_SUMMARY_LIMIT, RETRYABLE_4XX } from './protocol.mjs'

export function settleOutcome(outcome) {
  return outcome === 'succeeded' ? 'succeeded' : 'failed'
}

export function clipSummary(text) {
  const value = typeof text === 'string' ? text : ''
  if (value.length <= EXECUTION_SUMMARY_LIMIT) return value
  return `${value.slice(0, EXECUTION_SUMMARY_LIMIT - 3)}...`
}

export function buildSettleBody({ title, executionId, outcome, error, attemptId }) {
  const verdict = settleOutcome(outcome)
  const lines = [
    `${title === '' ? 'team issue' : title} — ${verdict === 'succeeded' ? 'execution succeeded' : 'execution failed'}`,
    `attempt: ${executionId}`,
  ]
  const reason = typeof error === 'string' ? error.trim() : ''
  if (reason !== '') lines.push(`reason: ${reason}`)
  const body = { outcome: verdict, summary: clipSummary(lines.join('\n')) }
  if (reason !== '') body.error = clipSummary(reason)
  if (attemptId !== undefined && attemptId !== '') body.execution_attempt_id = attemptId
  body.verification_evidence = { execution_id: executionId, outcome: verdict }
  return body
}

/**
 * A refusal that can never change is final: 412 LEASE_EXPIRED, and any other deterministic 4xx
 * except the four that may still land (401, 408, 429, and a 4xx without the hub's envelope).
 * Transport failures, 5xx and those exceptions stay retryable.
 */
export function isFinalRefusal(error) {
  const status = typeof error?.status === 'number' ? error.status : 0
  if (status === 0) return false
  if (status >= 500) return false
  if (status < 400) return false
  if (RETRYABLE_4XX.has(status)) return false
  if (error?.enveloped === false) return false
  return true
}

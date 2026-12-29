/* Team hub REST client.
 *
 * Same wire shape the hub's Go tests are calibrated against: a Bearer Host Token, the protocol
 * version header on every call, JSON on every request including bodyless ones, snake_case
 * registration bodies, and the hub's `{ error: { code, message } }` envelope read as the refusal
 * reason. Settings and the token are resolved per call so a rotated token applies at once.
 */

import {
  HUB_API_PREFIX,
  HUB_PROTOCOL_HEADER,
  HUB_PROTOCOL_VERSION,
} from './protocol.mjs'

export class HubError extends Error {
  constructor(code, message, status) {
    super(message)
    this.name = 'HubError'
    this.code = code
    this.status = status
  }
}

function readRefusal(body, status) {
  if (body !== null && typeof body === 'object') {
    const error = body.error
    if (error !== null && typeof error === 'object') {
      return {
        code: typeof error.code === 'string' ? error.code : `HTTP_${status}`,
        message: typeof error.message === 'string' ? error.message : 'the hub refused the request',
        enveloped: true,
      }
    }
  }
  // No envelope: an intermediary answered, not the hub itself.
  return { code: `HTTP_${status}`, message: 'the hub refused the request', enveloped: false }
}

export class TeamHubClient {
  #options

  constructor(options) {
    this.#options = options
  }

  base() {
    const raw = this.#options.settings().hubUrl
    const team = this.#options.settings().teamId
    if (raw === '' || team === '') return { ok: false }
    let parsed
    try {
      parsed = new URL(raw)
    } catch {
      return { ok: false }
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false }
    return { ok: true, url: `${raw.replace(/\/+$/, '')}${HUB_API_PREFIX}/teams/${encodeURIComponent(team)}` }
  }

  async call(method, apiPath, body, signal) {
    const base = this.base()
    if (!base.ok) {
      throw new HubError('NOT_CONFIGURED', 'the team hub URL and team id are not configured', 0)
    }
    const token = this.#options.settings().token
    if (token === '') throw new HubError('UNAUTHORIZED', 'no Host Token is configured', 401)
    const headers = {
      authorization: `Bearer ${token}`,
      [HUB_PROTOCOL_HEADER]: HUB_PROTOCOL_VERSION,
      accept: 'application/json',
      'content-type': 'application/json',
    }
    const url = base.url + apiPath
    let response
    try {
      response = await this.#fetch()(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: signal ?? AbortSignal.timeout(30_000),
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new HubError('TRANSPORT', `the team hub is unreachable: ${reason}`, 0)
    }
    const text = await response.text()
    let parsed
    try {
      parsed = text === '' ? {} : JSON.parse(text)
    } catch {
      parsed = undefined
    }
    if (!response.ok) {
      const refusal = readRefusal(parsed, response.status)
      const error = new HubError(refusal.code, refusal.message, response.status)
      error.enveloped = refusal.enveloped
      throw error
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HubError('INVALID_RESPONSE', 'the hub returned a body this client cannot read', response.status)
    }
    return parsed
  }

  register(body, signal) {
    return this.call('POST', '/hosts/register', body, signal)
  }

  heartbeat(hostId, signal) {
    return this.call('POST', `/hosts/${encodeURIComponent(hostId)}/heartbeat`, undefined, signal)
  }

  async listIssues(hostId, statuses, signal) {
    const query = `?assignee_host_id=${encodeURIComponent(hostId)}&status=${encodeURIComponent(statuses)}`
    const body = await this.call('GET', `/issues${query}`, undefined, signal)
    return Array.isArray(body.issues) ? body.issues : []
  }

  claim(issueId, credentials, signal) {
    return this.call('POST', `/issues/${encodeURIComponent(issueId)}/claim`, credentials ?? {}, signal)
  }

  renewLease(issueId, leaseToken, signal) {
    return this.call('POST', `/issues/${encodeURIComponent(issueId)}/renew-lease`, { lease_token: leaseToken }, signal)
  }

  settle(issueId, body, signal) {
    return this.call('POST', `/issues/${encodeURIComponent(issueId)}/settle`, body, signal)
  }

  async createQuestion(issueId, body, signal) {
    const response = await this.call('POST', `/issues/${encodeURIComponent(issueId)}/questions`, body, signal)
    if (response.question === undefined) throw new HubError('INVALID_RESPONSE', 'the hub returned no question', 200)
    return response.question
  }

  withdrawQuestion(questionId, signal) {
    return this.call('POST', `/questions/${encodeURIComponent(questionId)}/withdraw`, {}, signal)
  }

  async createComment(issueId, body, signal) {
    const response = await this.call('POST', `/issues/${encodeURIComponent(issueId)}/comments`, body, signal)
    if (response.comment === undefined) throw new HubError('INVALID_RESPONSE', 'the hub returned no comment', 200)
    return response.comment
  }

  async comments(issueId, signal) {
    const body = await this.call('GET', `/issues/${encodeURIComponent(issueId)}/comments`, undefined, signal)
    return Array.isArray(body.comments) ? body.comments : []
  }

  #fetch() {
    return this.#options.fetch ?? fetch
  }
}

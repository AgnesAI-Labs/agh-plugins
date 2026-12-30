// GitHub REST client for the host half. Every request is bounded, idempotent
// methods get one transport retry, and failures surface as readable errors
// instead of bare socket exceptions.

import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'

export const GITHUB_API_BASE_URL = 'https://api.github.com'
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
export const TRANSPORT_ATTEMPTS = 2
export const TRANSPORT_RETRY_DELAY_MS = 250
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024

export const PROXY_MODES = ['auto', 'custom', 'direct']

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'])

export class GitHubError extends Error {
  constructor(kind, message, detail = {}) {
    super(message)
    this.name = 'GitHubError'
    this.kind = kind
    this.status = detail.status
    this.endpoint = detail.endpoint
    this.retryable = detail.retryable === true
  }
}

/** Proxy settings are shared by the settings report and the transport. */
export function sanitizeProxySettings(raw) {
  if (raw === null || typeof raw !== 'object') return undefined
  const mode = raw.mode
  if (mode !== undefined && !PROXY_MODES.includes(mode)) return undefined
  if (raw.url !== undefined && typeof raw.url !== 'string') return undefined
  const url = typeof raw.url === 'string' ? raw.url.trim() : ''
  if (url.length > 512) return undefined
  return { mode: mode ?? 'auto', url }
}

function proxyUrlOf(value) {
  let text = value.trim()
  if (text === '') return undefined
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = 'http://' + text
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  return parsed
}

function noProxyMatches(noProxy, host) {
  if (typeof noProxy !== 'string' || noProxy.trim() === '') return false
  const target = host.toLowerCase()
  for (const rawEntry of noProxy.split(',')) {
    let entry = rawEntry.trim().toLowerCase()
    if (entry === '') continue
    if (entry === '*') return true
    const withoutPort = entry.replace(/:\d+$/, '')
    if (withoutPort.startsWith('.')) entry = withoutPort.slice(1)
    else entry = withoutPort
    if (target === entry) return true
    if (target.endsWith('.' + entry)) return true
  }
  return false
}

/**
 * Resolve the proxy a request would actually use, and say where it came from.
 * `custom` with an empty url is not a decision, so it falls back to `auto`.
 */
export function resolveProxy(settings, env, baseUrl) {
  const config = settings ?? { mode: 'auto', url: '' }
  const mode = PROXY_MODES.includes(config.mode) ? config.mode : 'auto'
  const host = (() => {
    try {
      return new URL(baseUrl).hostname
    } catch {
      return 'api.github.com'
    }
  })()
  if (mode === 'direct') return { mode, source: 'direct', url: undefined, effective: 'direct', note: 'proxyMode is direct: every request dials GitHub directly.' }
  const noProxy = env.NO_PROXY ?? env.no_proxy
  if (noProxyMatches(noProxy, host)) {
    return { mode, source: 'no-proxy', url: undefined, effective: 'direct', note: 'NO_PROXY covers ' + host + ', so the request goes direct.' }
  }
  if (mode === 'custom' && typeof config.url === 'string' && config.url.trim() !== '') {
    const parsed = proxyUrlOf(config.url)
    if (parsed === undefined) {
      return {
        mode,
        source: 'custom',
        url: undefined,
        effective: 'direct',
        note: 'proxyUrl "' + config.url.trim() + '" is not an http or https URL (a socks proxy needs a different handshake), so the request goes direct.',
      }
    }
    return { mode, source: 'custom', url: parsed.toString(), effective: 'proxy', note: 'custom mode dials ' + parsed.host + '.' }
  }
  const candidates = host === 'api.github.com'
    ? ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']
    : ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'HTTP_PROXY', 'http_proxy']
  for (const name of candidates) {
    const value = env[name]
    if (typeof value !== 'string' || value.trim() === '') continue
    const parsed = proxyUrlOf(value)
    if (parsed === undefined) continue
    return { mode, source: 'env', url: parsed.toString(), effective: 'proxy', note: 'auto picked ' + name + ' (' + parsed.host + ').' }
  }
  return { mode, source: 'auto', url: undefined, effective: 'direct', note: 'auto found no proxy variable and no pinned url, so the request goes direct.' }
}

function basicAuthHeader(proxyUrl) {
  if (proxyUrl.username === '' && proxyUrl.password === '') return {}
  const credentials = decodeURIComponent(proxyUrl.username) + ':' + decodeURIComponent(proxyUrl.password)
  return { 'proxy-authorization': 'Basic ' + Buffer.from(credentials).toString('base64') }
}

function connectTunnel(proxyUrl, host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const proxy = new URL(proxyUrl)
    const secureProxy = proxy.protocol === 'https:'
    const lib = secureProxy ? https : http
    const authority = host + ':' + String(port)
    const request = lib.request({
      host: proxy.hostname,
      port: proxy.port === '' ? (secureProxy ? 443 : 80) : Number(proxy.port),
      method: 'CONNECT',
      path: authority,
      timeout: timeoutMs,
      headers: { host: authority, ...basicAuthHeader(proxy) },
    })
    request.on('connect', (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy()
        reject(new GitHubError('transport', 'proxy refused the CONNECT tunnel: ' + String(response.statusCode ?? 'unknown')))
        return
      }
      if (head !== undefined && head.length > 0) socket.unshift(head)
      resolve(socket)
    })
    request.on('timeout', () => {
      request.destroy()
      reject(new GitHubError('timeout', 'proxy tunnel to ' + proxy.host + ' timed out'))
    })
    request.on('error', (error) => reject(new GitHubError('transport', 'proxy tunnel failed: ' + error.message)))
    request.end()
  })
}

function readBody(response, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    response.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        response.destroy()
        reject(new GitHubError('transport', 'response exceeded ' + String(limit) + ' bytes'))
        return
      }
      chunks.push(chunk)
    })
    response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    response.on('error', (error) => reject(new GitHubError('transport', error.message)))
  })
}

async function sendOnce(urlText, { method, headers, body, proxyUrl, timeoutMs }) {
  const target = new URL(urlText)
  const secure = target.protocol === 'https:'
  const lib = secure ? https : http
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8')
  const finalHeaders = { ...headers }
  if (payload !== undefined) {
    finalHeaders['content-type'] = 'application/json'
    finalHeaders['content-length'] = String(payload.length)
  }

  let createConnection
  if (proxyUrl !== undefined) {
    const port = target.port === '' ? (secure ? 443 : 80) : Number(target.port)
    const raw = await connectTunnel(proxyUrl, target.hostname, port, timeoutMs)
    if (secure) {
      createConnection = () => tls.connect({ socket: raw, servername: target.hostname })
    } else {
      createConnection = () => raw
    }
  }

  return await new Promise((resolve, reject) => {
    const request = lib.request(
      {
        host: target.hostname,
        port: target.port === '' ? undefined : Number(target.port),
        path: target.pathname + target.search,
        method,
        headers: finalHeaders,
        timeout: timeoutMs,
        agent: false,
        ...(createConnection === undefined ? {} : { createConnection }),
      },
      async (response) => {
        try {
          const text = await readBody(response, MAX_RESPONSE_BYTES)
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text })
        } catch (error) {
          reject(error)
        }
      },
    )
    request.on('timeout', () => {
      request.destroy(new GitHubError('timeout', 'request timed out after ' + String(timeoutMs) + 'ms'))
    })
    request.on('error', (error) => {
      reject(error instanceof GitHubError ? error : new GitHubError('transport', error.message, { retryable: true }))
    })
    if (payload !== undefined) request.write(payload)
    request.end()
  })
}

function parseJson(text) {
  if (typeof text !== 'string' || text.trim() === '') return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function apiMessage(status, text, headers) {
  const parsed = parseJson(text)
  const detail = parsed !== null && typeof parsed === 'object' && typeof parsed.message === 'string' ? parsed.message : ''
  const remaining = headers?.['x-ratelimit-remaining']
  if (status === 403 && typeof remaining === 'string' && remaining === '0') {
    return 'GitHub rate limit reached for this token; retry after the reset time or use a token with a higher limit'
  }
  if (status === 401) return 'GitHub rejected the token (401). Check that the credential is a valid personal access token.'
  if (status === 403) return 'GitHub refused the request (403)' + (detail === '' ? '' : ': ' + detail) + '. The token needs the repository scopes required for this call.'
  if (status === 404) return 'GitHub answered 404: the repository, issue or pull request was not found, or the token cannot see it.'
  if (status === 422) return 'GitHub refused the payload (422)' + (detail === '' ? '' : ': ' + detail)
  if (status === 410) return 'GitHub answered 410: issues are disabled for this repository.'
  return 'GitHub API error (' + String(status) + ')' + (detail === '' ? '' : ': ' + detail)
}

export function createGitHubClient({ token, baseUrl, proxyUrl, timeoutMs, userAgent } = {}) {
  const root = (baseUrl ?? GITHUB_API_BASE_URL).replace(/\/+$/, '')
  const bound = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_REQUEST_TIMEOUT_MS

  async function request(endpoint, options = {}) {
    const method = (options.method ?? 'GET').toUpperCase()
    const url = root + (endpoint.startsWith('/') ? endpoint : '/' + endpoint)
    const headers = {
      accept: 'application/vnd.github+json',
      'user-agent': userAgent ?? 'agh-task-board-github',
      'x-github-api-version': '2022-11-28',
      ...(options.headers ?? {}),
    }
    if (token !== undefined && token !== '') headers.authorization = 'Bearer ' + token
    const retryable = IDEMPOTENT_METHODS.has(method)
    let attempt = 1
    for (;;) {
      try {
        const response = await sendOnce(url, {
          method,
          headers,
          body: options.body,
          proxyUrl,
          timeoutMs: bound,
        })
        if (response.status < 200 || response.status >= 300) {
          throw new GitHubError('api', apiMessage(response.status, response.text, response.headers), {
            status: response.status,
            endpoint: url,
          })
        }
        return parseJson(response.text)
      } catch (error) {
        const failure = error instanceof GitHubError ? error : new GitHubError('transport', String(error?.message ?? error), { retryable: true })
        if (failure.kind !== 'transport' || !retryable || attempt >= TRANSPORT_ATTEMPTS) throw failure
        attempt += 1
        await new Promise((resolve) => setTimeout(resolve, TRANSPORT_RETRY_DELAY_MS))
      }
    }
  }

  const repoPath = (owner, repository) =>
    '/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repository)

  return {
    request,
    tokenConfigured: token !== undefined && token !== '',

    async getAuthenticatedUser() {
      return await request('/user')
    },

    async getRepository(owner, repository) {
      return await request(repoPath(owner, repository))
    },

    async listIssues(owner, repository, { state = 'open', labels = [], perPage = 100 } = {}) {
      const params = new URLSearchParams({ state, per_page: String(Math.min(Math.max(perPage, 1), 100)) })
      if (labels.length > 0) params.set('labels', labels.join(','))
      const raw = await request(repoPath(owner, repository) + '/issues?' + params.toString())
      const list = Array.isArray(raw) ? raw : []
      return list.filter((item) => item !== null && typeof item === 'object' && item.pull_request === undefined)
    },

    async getIssue(owner, repository, issueNumber) {
      return await request(repoPath(owner, repository) + '/issues/' + String(issueNumber))
    },

    async countComments(owner, repository, issueNumber) {
      const raw = await request(repoPath(owner, repository) + '/issues/' + String(issueNumber) + '/comments?per_page=100')
      return Array.isArray(raw) ? raw.length : 0
    },

    async updateIssue(owner, repository, issueNumber, patch) {
      return await request(repoPath(owner, repository) + '/issues/' + String(issueNumber), { method: 'PATCH', body: patch })
    },

    async createComment(owner, repository, issueNumber, body) {
      return await request(repoPath(owner, repository) + '/issues/' + String(issueNumber) + '/comments', {
        method: 'POST',
        body: { body },
      })
    },

    async getBranch(owner, repository, branch) {
      try {
        return await request(repoPath(owner, repository) + '/branches/' + encodeURIComponent(branch))
      } catch (error) {
        if (error instanceof GitHubError && error.status === 404) return null
        throw error
      }
    },

    async createPullRequest(owner, repository, input) {
      return await request(repoPath(owner, repository) + '/pulls', { method: 'POST', body: input })
    },

    async getPullRequest(owner, repository, pullNumber) {
      return await request(repoPath(owner, repository) + '/pulls/' + String(pullNumber))
    },
  }
}

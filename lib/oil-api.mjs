import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { win32, posix } from 'node:path'
import { randomUUID } from 'node:crypto'

const DEFAULT_API = 'https://api.oiloil.org'
export const DEFAULT_IMAGE_TIMEOUT_MS = 250_000
export const DEFAULT_QUERY_TIMEOUT_MS = 10_000
const OIL_REQUEST_ID_RE = /^req_[0-9a-f]+$/i
const UNSAFE_DETAIL_RE =
  /(?:上游|模型服务|供应商|渠道|线路)|(?:yir|zenmux|openai|anthropic|gemini|aigocode|vertex|cloudflare|provider|upstream|google|replicate|midjourney)|(?:^|[^a-z])(?:traceback|stack|exception|syntaxerror|typeerror|referenceerror|econnreset|etimedout|enotfound|socket)(?:$|[^a-z])|(?:https?:|file:|at\s+\S+\s*\(|<\/?[a-z]|\\n)/i

export function sanitizeErrorDetail(message) {
  if (typeof message !== 'string' || /[\r\n]/.test(message)) return ''
  const text = message.replace(/\s+/g, ' ').trim()
  if (!text || text.length > 160 || !/[\u4e00-\u9fff]/.test(text) || UNSAFE_DETAIL_RE.test(text)) return ''
  return text
}

export class OilApiError extends Error {
  constructor(status, code, message, meta = {}) {
    super(message)
    this.name = 'OilApiError'
    this.status = status
    this.code = code
    const retryAfter = typeof meta.retryAfter === 'string' ? meta.retryAfter.trim() : ''
    this.retryAfter = /^\d+$/.test(retryAfter) ? retryAfter : null
    this.detail = meta.detail ?? ''
    this.requestId =
      typeof meta.requestId === 'string' && OIL_REQUEST_ID_RE.test(meta.requestId) ? meta.requestId : null
  }
}

function oilConfigDir(env = process.env, platform = process.platform, home = homedir()) {
  const paths = platform === 'win32' ? win32 : posix
  const root =
    platform === 'win32'
      ? env.APPDATA || paths.join(home, 'AppData', 'Roaming')
      : env.XDG_CONFIG_HOME || paths.join(home, '.config')
  return paths.join(paths.join(root, 'oil'), 'config.json')
}

export function oilPreferencesPath(env = process.env, platform = process.platform, home = homedir()) {
  return oilConfigDir(env, platform, home).replace(/config\.json$/, 'preferences.json')
}

export async function readOilImagePreference(env = process.env, platform = process.platform, home = homedir()) {
  try {
    const parsed = JSON.parse(await readFile(oilPreferencesPath(env, platform, home), 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const value = parsed.image_tool
    return value === 'oiloil' || value === 'host' ? value : null
  } catch {
    return null
  }
}

export async function readOilToken() {
  const envToken = process.env.OIL_TOKEN?.trim()
  if (envToken) return envToken
  try {
    const config = JSON.parse(await readFile(oilConfigDir(), 'utf8'))
    if (!config || typeof config !== 'object' || Array.isArray(config)) return null
    return typeof config.token === 'string' && config.token.trim() ? config.token.trim() : null
  } catch {
    return null
  }
}

export function oilApiRoot() {
  return (process.env.OIL_API?.trim() || DEFAULT_API).replace(/\/+$/, '')
}

export async function requestOilApi(path, options = {}) {
  if (options.signal?.aborted) throw new Error('Tool invocation aborted')
  const token = options.token ?? (await readOilToken())
  if (!token) throw new OilApiError(401, 'not_logged_in', '尚未登录 oiloil。')
  const headers = { Authorization: `Bearer ${token}` }
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'
  if (typeof options.idempotencyKey === 'string' && options.idempotencyKey.trim()) {
    headers['Idempotency-Key'] = options.idempotencyKey.trim()
  } else if (options.idempotencyKey === true) {
    headers['Idempotency-Key'] = randomUUID()
  }
  const timeoutSignal = AbortSignal.timeout(
    options.timeoutMs ?? (options.method === 'POST' ? DEFAULT_IMAGE_TIMEOUT_MS : DEFAULT_QUERY_TIMEOUT_MS),
  )
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal
  const response = await fetch(`${oilApiRoot()}/v1${path}`, {
    method: options.method ?? 'GET',
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    signal,
  })
  let payload
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (!response.ok) {
    const record = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : undefined
    const error = record?.error && typeof record.error === 'object' ? record.error : undefined
    const requestId = typeof record?.request_id === 'string' ? record.request_id : undefined
    const retryAfter = response.headers.get('retry-after') ?? undefined
    const detail = response.status < 500 ? sanitizeErrorDetail(error?.message) : ''
    throw new OilApiError(
      response.status,
      typeof error?.code === 'string' ? error.code : 'api_error',
      detail || `Oil API request failed (${response.status}).`,
      { requestId, retryAfter, detail },
    )
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Oil API returned an invalid JSON response.')
  }
  return payload
}

export async function readOilCredits(token) {
  const result = await requestOilApi('/credits', { token })
  if (typeof result.balance !== 'number' || !Number.isFinite(result.balance)) {
    throw new Error('Oil API returned an invalid credits balance.')
  }
  return result.balance
}

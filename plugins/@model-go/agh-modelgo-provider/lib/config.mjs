export const DEFAULT_BASE_URL = 'https://api.modelgo.ai'
export const DEFAULT_KEY_ENV = 'MODELGO_API_KEY'
export const CONSOLE_URL = 'https://console.modelgo.ai'
export const ROUTE_ID = 'modelgo'
export const WIRE_ID = 'modelgo'
export const DEFAULT_CONTEXT_WINDOW = 128000
export const DEFAULT_MAX_TOKENS = 32768
export const MAX_MODELS = 256

export function siteRoot(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return DEFAULT_BASE_URL
  return raw.replace(/\/+$/, '').replace(/\/v\d+$/i, '')
}

export function settingsOf(config = {}) {
  return {
    baseURL: siteRoot(config?.baseURL || DEFAULT_BASE_URL),
    apiKeyEnv: typeof config?.apiKeyEnv === 'string' && config.apiKeyEnv.trim() ? config.apiKeyEnv.trim() : DEFAULT_KEY_ENV,
    catalogTtlMs: Number.isFinite(config?.catalogTtlMs) && config.catalogTtlMs >= 10000 ? config.catalogTtlMs : 600000,
    imageModel: typeof config?.imageModel === 'string' ? config.imageModel.trim() : '',
  }
}

export function apiKeyFor(settings, override) {
  if (typeof override === 'string' && override.trim()) return override.trim()
  const name = settings?.apiKeyEnv || DEFAULT_KEY_ENV
  const value = process.env[name]
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

export function redact(text, secret) {
  let out = String(text ?? '')
  if (secret) out = out.split(secret).join('<redacted>')
  return out.replace(/\bmgk_[A-Za-z0-9_-]{8,}\b/g, 'mgk_<redacted>')
}

const CHAT_EXCLUDE = /(embedding|rerank|whisper|tts|speech|transcri|image|imagen|video|veo|seedance|seedream|kling|wan\d|t2a|sora)/i

function modelRecord(id, baseURL, known = {}) {
  const contextWindow = Number.isInteger(known.contextWindow) && known.contextWindow > 0 ? known.contextWindow : DEFAULT_CONTEXT_WINDOW
  const maxTokens = Number.isInteger(known.maxTokens) && known.maxTokens > 0
    ? known.maxTokens
    : Math.min(DEFAULT_MAX_TOKENS, Math.floor(contextWindow / 2))
  const input = Array.isArray(known.input)
    ? known.input.filter((item) => item === 'text' || item === 'image')
    : ['text']
  return {
    id,
    name: id,
    api: WIRE_ID,
    route: ROUTE_ID,
    baseUrl: baseURL,
    reasoning: known.reasoning === true,
    input: input.length ? input : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens,
    toolCallFormats: ['native'],
    thinkingReplay: 'drop',
    contract_id: null,
  }
}

export function shippedModels(baseURL, shipped = {}) {
  const table = shipped?.models && typeof shipped.models === 'object' ? shipped.models : {}
  return Object.entries(table)
    .filter(([id]) => typeof id === 'string' && id && !CHAT_EXCLUDE.test(id))
    .slice(0, MAX_MODELS)
    .map(([id, known]) => modelRecord(id, baseURL, known))
}

export function modelsFromList(body, baseURL, shipped = {}) {
  const data = Array.isArray(body?.data) ? body.data : []
  const out = []
  const seen = new Set()
  for (const item of data) {
    const id = typeof item?.id === 'string' ? item.id.trim() : ''
    if (!id || seen.has(id) || CHAT_EXCLUDE.test(id)) continue
    if (Array.isArray(item?.output_modalities) && item.output_modalities.length && !item.output_modalities.every((m) => m === 'text')) continue
    const known = shipped?.models?.[id] ?? {}
    const contextWindow = Number.isInteger(item?.context_length) && item.context_length > 0
      ? item.context_length
      : known.contextWindow
    const input = Array.isArray(item?.input_modalities) && item.input_modalities.length
      ? item.input_modalities
      : known.input
    seen.add(id)
    out.push(modelRecord(id, baseURL, { ...known, contextWindow, input }))
    if (out.length >= MAX_MODELS) break
  }
  return out
}

export async function fetchModels({ baseURL, apiKey, signal, timeoutMs = 10000 }) {
  const url = `${siteRoot(baseURL)}/v1/models`
  const timeout = AbortSignal.timeout(Math.max(1000, timeoutMs))
  const joined = signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      accept: 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      'x-modelgo-client': 'agh-modelgo-provider/0.10.0',
    },
    signal: joined,
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`)
  return response.json()
}

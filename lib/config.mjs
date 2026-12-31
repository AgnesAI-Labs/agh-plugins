/**
 * Site settings, the model catalog and per-model resolution.
 *
 * A model is served over the protocol it advertises: the gateway refuses a call
 * made on a protocol the model does not offer, so the listing's
 * `public_protocols` (`GET /v1/models/{model}/endpoints`) decide the wire API,
 * with the shipped profile's choice honoured while the site allows it.
 */
export const DEFAULT_BASE_URL = 'https://api.modelgo.ai'
export const DEFAULT_KEY_ENV = 'MODELGO_API_KEY'
export const CONSOLE_URL = 'https://console.modelgo.ai'
export const ROUTE_ID = 'modelgo'
export const WIRE_ID = 'modelgo'
export const DEFAULT_CONTEXT_WINDOW = 128000
export const DEFAULT_MAX_TOKENS = 32768
export const OUTPUT_CEILING = 128000
export const MAX_MODELS = 256

/** Gateway protocol code -> wire API. Only the chat surfaces this plugin speaks. */
export const PROTOCOL_TO_API = Object.freeze({
  openai_chat_completions: 'openai-completions',
  anthropic_messages: 'anthropic-messages',
  openai_responses: 'openai-responses',
})
/** Wire protocol chosen per model id; the contributed model keeps the adapter's own api id. */
export const protocolOf = new Map()
export const APIS = Object.freeze(['openai-completions', 'anthropic-messages', 'openai-responses'])
export const LEVELS = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

export function siteRoot(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return DEFAULT_BASE_URL
  return raw.replace(/\/+$/, '').replace(/\/v\d+$/i, '')
}

/** Where a model of this wire API is reached from the site root. */
export function baseUrlFor(baseURL, api) {
  const root = siteRoot(baseURL)
  return api === 'anthropic-messages' ? root : `${root}/v1`
}

export function settingsOf(config = {}) {
  return {
    baseURL: siteRoot(config?.baseURL || DEFAULT_BASE_URL),
    apiKeyEnv: typeof config?.apiKeyEnv === 'string' && config.apiKeyEnv.trim() ? config.apiKeyEnv.trim() : DEFAULT_KEY_ENV,
    catalogTtlMs: Number.isFinite(config?.catalogTtlMs) && config.catalogTtlMs >= 10000 ? config.catalogTtlMs : 600000,
    imageModel: typeof config?.imageModel === 'string' ? config.imageModel.trim() : '',
    imageDir: typeof config?.imageDir === 'string' ? config.imageDir.trim() : '',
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

const NON_CHAT_ID = /(embedding|rerank|whisper|tts|speech|transcri|video|veo|seedance|kling|wan\d|t2a|sora)/i
const stringList = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === 'string') : undefined)
const positiveInt = (value) => (Number.isInteger(value) && value > 0 ? value : undefined)
const isClaude = (id) => /(^|\/)claude/i.test(id)
const defaultApi = (id) => (isClaude(id) ? 'anthropic-messages' : 'openai-completions')

/** The shipped snapshot: imported profiles plus manual corrections, which replace a field whole. */
export function mergeProfiles(file = {}) {
  const merged = { ...(file.models ?? {}) }
  for (const [id, fields] of Object.entries(file.manual ?? {})) merged[id] = { ...merged[id], ...fields }
  return merged
}

/**
 * Published list prices per million tokens.
 *
 * The file keeps two tables: `models` (the vendor's own list) and
 * `catalog_verified` (prices read back from the site's public catalog). Both are
 * published prices, so both are used — an entry priced in another currency than
 * the file's own is left out rather than compared as if it were converted.
 */
export function priceTable(file = {}) {
  const currency = (typeof file.currency === 'string' && file.currency.trim() ? file.currency.trim() : 'USD').toUpperCase()
  const table = {}
  const rate = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined)
  const add = (id, entry) => {
    if (typeof id !== 'string' || !id || !entry || typeof entry !== 'object') return
    const own = typeof entry.currency === 'string' && entry.currency.trim() ? entry.currency.trim().toUpperCase() : currency
    if (own !== currency) return
    const input = rate(entry.input)
    const output = rate(entry.output)
    // A price that does not say both ends is not a price this plugin can estimate with.
    if (input === undefined || output === undefined || input === 0 || output === 0) return
    const cacheRead = rate(entry.cache_read)
    table[id] = { input, output, cacheRead: cacheRead ?? 0, cacheWrite: rate(entry.cache_write) ?? 0 }
  }
  for (const [id, entry] of Object.entries(file.models ?? {})) add(id, entry)
  for (const [id, entry] of Object.entries(file.catalog_verified ?? {})) if (!table[id]) add(id, entry)
  return table
}

export function costOf(prices, id) {
  const found = prices?.[id]
  if (!found) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  const { tiers: _tiers, ...flat } = found
  return flat
}

/** Protocol codes from a `/v1/models/{model}/endpoints` body. */
export function parseEndpoints(body) {
  const data = Array.isArray(body?.data) ? body.data : []
  return data.map((item) => item?.code).filter((code) => typeof code === 'string')
}

/** The gateway takes the query form for ids containing `/`. */
export function endpointsUrl(baseURL, model) {
  const root = siteRoot(baseURL)
  return model.includes('/')
    ? `${root}/v1/models/endpoints?model=${encodeURIComponent(model)}`
    : `${root}/v1/models/${encodeURIComponent(model)}/endpoints`
}

export function pickApi(id, protocols, preferred) {
  const fallback = preferred ?? defaultApi(id)
  if (!protocols) return fallback
  const offered = protocols.map((code) => PROTOCOL_TO_API[code]).filter(Boolean)
  if (!offered.length) return undefined
  if (offered.includes(fallback)) return fallback
  return APIS.find((api) => offered.includes(api))
}

function ownCeiling(limit, context) {
  if (!limit) return { tokens: OUTPUT_CEILING, why: 'unknown' }
  if (context && limit > context * 0.9) return { tokens: Math.floor(context / 2), why: 'context' }
  return { tokens: limit, why: 'model' }
}

/**
 * One model as the picker and the adapter see it.
 * @returns the model, or `undefined` when the site offers it on no chat protocol.
 */
export function modelRecord(entry, { baseURL, profiles = {}, prices = {}, outputLimits = {}, protocols } = {}) {
  const known = profiles[entry.id] ?? {}
  const api = pickApi(entry.id, protocols ?? entry.protocols, known.api)
  // A profile that names an image or video protocol is not a chat model.
  if (!api || !APIS.includes(api)) return undefined
  const published = Array.isArray(entry.input) ? entry.input.filter((m) => m === 'text' || m === 'image') : undefined
  const input = published?.length ? published : known.input ?? ['text']
  protocolOf.set(entry.id, api)
  const contextWindow = entry.contextWindow ?? known.contextWindow ?? DEFAULT_CONTEXT_WINDOW
  const limit = entry.maxTokens ?? outputLimits[entry.id] ?? known.maxTokens
  const own = ownCeiling(limit, entry.contextWindow ?? contextWindow)
  const maxTokens = Math.min(
    entry.maxTokens ?? known.maxTokens ?? Math.min(DEFAULT_MAX_TOKENS, Math.floor(contextWindow / 2)),
    Math.min(OUTPUT_CEILING, own.tokens),
  )
  return {
    id: entry.id,
    name: entry.id,
    api: WIRE_ID,
    provider: ROUTE_ID,
    route: ROUTE_ID,
    baseUrl: baseUrlFor(baseURL, api),
    reasoning: Boolean(known.reasoning),
    input,
    cost: costOf(prices, entry.id),
    contextWindow,
    maxTokens,
    toolCallFormats: ['native'],
    ...(known.reasoning && known.thinkingLevelMap ? { thinkingLevelMap: { ...known.thinkingLevelMap } } : {}),
    ...(known.compat ? { compat: { ...known.compat } } : {}),
    ...(known.fixedParams ? { fixedParams: { ...known.fixedParams } } : {}),
    contract_id: null,
  }
}

/** Listing entries that could be chat models, judged from the listing alone. */
export function chatEntries(body) {
  const data = Array.isArray(body?.data) ? body.data : []
  const seen = new Set()
  const out = []
  for (const item of data) {
    const id = typeof item?.id === 'string' ? item.id.trim() : ''
    if (!id || seen.has(id) || NON_CHAT_ID.test(id)) continue
    const output = stringList(item?.output_modalities)
    if (output?.length && !output.every((m) => m === 'text')) continue
    seen.add(id)
    out.push({
      id,
      contextWindow: positiveInt(item?.context_length),
      maxTokens: positiveInt(item?.max_output_tokens),
      protocols: stringList(item?.public_protocols),
      input: stringList(item?.input_modalities),
      output,
    })
    if (out.length >= MAX_MODELS) break
  }
  return out
}

/** Models from a `/v1/models` body, resolved in site order. */
export function modelsFromList(body, options = {}) {
  const models = []
  for (const entry of chatEntries(body)) {
    const model = modelRecord(entry, options)
    if (model) models.push(model)
  }
  return models
}

/** The shipped catalog, offered before (or without) a site read. */
export function shippedModels(options = {}) {
  const models = []
  for (const id of Object.keys(options.profiles ?? {})) {
    if (NON_CHAT_ID.test(id)) continue
    const model = modelRecord({ id }, options)
    if (model) models.push(model)
    if (models.length >= MAX_MODELS) break
  }
  return models
}

async function fetchJson(url, { apiKey, signal, timeoutMs = 10000, body, headers = {} } = {}) {
  const timeout = AbortSignal.timeout(Math.max(1000, timeoutMs))
  const joined = signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      'x-modelgo-client': 'agh-modelgo-provider/0.16.0',
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: joined,
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`)
  return response.json()
}

export { fetchJson }

export async function fetchModels({ baseURL, apiKey, signal }) {
  return fetchJson(`${siteRoot(baseURL)}/v1/models`, { apiKey, signal })
}

/** The protocols one model advertises, or `undefined` when the site could not be asked. */
export async function fetchProtocols({ baseURL, apiKey, model, signal }) {
  try {
    return parseEndpoints(await fetchJson(endpointsUrl(baseURL, model), { apiKey, signal, timeoutMs: 6000 }))
  } catch {
    return undefined
  }
}

/** Attach advertised protocols to every entry the listing left without them. */
export async function fillProtocols(entries, { baseURL, apiKey, signal }) {
  const pending = entries.filter((entry) => !entry.protocols)
  if (!pending.length) return entries
  const deadline = AbortSignal.timeout(20000)
  const bound = signal ? AbortSignal.any([signal, deadline]) : deadline
  for (let at = 0; at < pending.length; at += 8) {
    await Promise.all(pending.slice(at, at + 8).map(async (entry) => {
      entry.protocols = await fetchProtocols({ baseURL, apiKey, model: entry.id, signal: bound })
    }))
  }
  return entries
}

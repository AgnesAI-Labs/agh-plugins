// Agnes community plugin: Command Code model provider.
//
// Upstream registers the `commandcode` provider route on the host LLM service,
// exposes a /commandcode usage command, an account pool, web search, usage
// projections, a settings page and a TUI section.
//
// Mapped onto Agnes:
//   - providers: one model adapter (`commandcode`) speaking the Command Code
//     Provider API — the OpenAI-compatible `/provider/v1/chat/completions`
//     surface the upstream adapter uses for its provider transport — with the
//     upstream Authorization bearer, `CommandCode-Session-Id` and `x-cmd-zdr`
//     headers preserved, image blocks forwarded as `image_url` parts, and an
//     idle-stream guard separate from the header budget.
//   - tools: `commandcode_usage` (the /commandcode report over the pure-HTTP
//     `/v1/usage/summary`), `commandcode_models` (catalog) and
//     `commandcode_account` (the `/v1/whoami` identity probe).
//   - skills: `commandcode-setup`.
// Multiple API keys (`accounts`) rotate on a pre-stream 401/403/429, like the
// upstream account pool. The CLI transport (`/v1/generate`), the browser login
// callback server, web search, projections and the settings page have no Agnes
// seam and are not ported; README says so.
// Tool failures are readable text; the provider route is registered without a
// catch, so a host without `providers` fails the load instead of reporting
// ready with a dead route.

import { readFileSync } from 'node:fs'
import { CATALOG } from './catalog.mjs'
import { PRICES, PRICE_SLUG_OVERRIDES } from './prices.mjs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const here = path.dirname(fileURLToPath(import.meta.url))
const SKILL_BODY = readFileSync(path.join(here, 'SKILL.md'), 'utf8')

const PROVIDER = 'commandcode'
const PLUGIN_VERSION = '0.21.7'
/** Upstream `src/connection-defaults.ts`, unchanged on the wire. */
const DEFAULT_API_BASE = 'https://api.commandcode.ai'
const DEFAULT_API_KEY_ENV = 'COMMANDCODE_API_KEY'
const DEFAULT_REQUEST_TIMEOUT_MS = 300_000
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000
/** Provider API conversation header (upstream `generate-connection.ts`). */
const PROVIDER_SESSION_HEADER = 'CommandCode-Session-Id'

/**
 * Built-in catalog: every id the source snapshot knows, with the upstream plan
 * tier, the output-token ceiling where the snapshot states one, and image input
 * where the snapshot lists it. `models` config replaces the list.
 */
const DEFAULT_MODELS = CATALOG

/** Per-apply plugin config, mirrored from the manifest `configSchema`. */
const pluginConfig = Object.create(null)
let providerStatus = { ok: false, detail: 'not registered yet' }
let projectionStatus = { ok: false, detail: 'not attempted' }

function configValue(name) {
  const fromConfig = pluginConfig[name]
  if (fromConfig !== undefined && fromConfig !== null && String(fromConfig).trim() !== '') return fromConfig
  const fromEnv = process.env[`COMMANDCODE_${name.toUpperCase()}`]
  return fromEnv !== undefined && fromEnv.trim() !== '' ? fromEnv : undefined
}

function apiBase() {
  const raw = typeof pluginConfig['apiBase'] === 'string' ? pluginConfig['apiBase'].trim() : ''
  return (raw !== '' ? raw : DEFAULT_API_BASE).replace(/\/+$/, '')
}

function apiKeyEnvName() {
  const raw = typeof pluginConfig['apiKeyEnv'] === 'string' ? pluginConfig['apiKeyEnv'].trim() : ''
  return raw !== '' ? raw : DEFAULT_API_KEY_ENV
}

/**
 * Key slots, in order: the primary `apiKeyEnv` slot, then every `accounts`
 * entry (`apiKeyEnv` or literal `apiKey`) — the upstream `accounts` config
 * reduced to what a provider route can use. Rotation is passive: a key is only
 * skipped after the gateway rejected it in this stream.
 */
function keySlots() {
  const slots = [{ id: 'default', label: 'Default', env: apiKeyEnvName(), literal: undefined }]
  const accounts = Array.isArray(pluginConfig['accounts']) ? pluginConfig['accounts'] : []
  for (const [index, account] of accounts.entries()) {
    if (account === null || typeof account !== 'object') continue
    const env = typeof account.apiKeyEnv === 'string' && account.apiKeyEnv.trim() !== '' ? account.apiKeyEnv.trim() : undefined
    const literal = typeof account.apiKey === 'string' && account.apiKey.trim() !== '' ? account.apiKey.trim() : undefined
    if (env === undefined && literal === undefined) continue
    slots.push({
      id: env ?? `account-${index + 2}`,
      label: typeof account.label === 'string' && account.label.trim() !== '' ? account.label.trim() : `Account ${index + 2}`,
      env,
      literal,
    })
  }
  return slots
}

function keyOf(slot) {
  if (slot.literal !== undefined) return slot.literal
  const value = slot.env === undefined ? undefined : process.env[slot.env]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function configuredKeys() {
  return keySlots().map((slot) => ({ slot, key: keyOf(slot) })).filter((entry) => entry.key !== undefined)
}

function missingKeyText() {
  const names = keySlots().map((slot) => slot.env ?? `${slot.label} (config.apiKey)`).join(', ')
  return [
    `未配置 Command Code API 密钥：${names} 都为空。`,
    '修复步骤（任选其一）：',
    '  1. 在启动 Agnes 的环境里导出密钥变量（写入 shell profile 或 .env 后重启）；',
    '  2. 在插件配置里把 apiKeyEnv 指向已保存密钥的变量，或用 accounts 追加账号。',
    '密钥来自 Command Code 账号页面；本插件不写任何凭据文件。',
  ].join('\n')
}

function timeoutMs() {
  const n = Number(configValue('requestTimeoutMs'))
  return Number.isFinite(n) && n >= 1000 ? n : DEFAULT_REQUEST_TIMEOUT_MS
}

function idleTimeoutMs() {
  const n = Number(configValue('streamIdleTimeoutMs'))
  return Number.isFinite(n) && n >= 1000 ? n : DEFAULT_STREAM_IDLE_TIMEOUT_MS
}

function maxTokensCeiling() {
  const n = Number(configValue('maxTokens'))
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : undefined
}

function zdrEnabled() {
  const raw = configValue('zdr')
  return raw === true || raw === 'true'
}

function catalogEntry(row) {
  const id = typeof row === 'string' ? row : row.id
  const extra = typeof row === 'string' ? {} : row
  return {
    id,
    name: id,
    input: extra.image === true ? ['text', 'image'] : ['text'],
    ...(extra.tier === undefined ? {} : { tier: extra.tier }),
    ...(extra.maxTokens === undefined ? {} : { maxTokens: extra.maxTokens }),
    ...(id.endsWith(':free') || extra.tier === 'free' ? { free: true } : {}),
  }
}

function modelList() {
  const raw = configValue('models')
  if (typeof raw === 'string' && raw.trim() !== '') {
    const ids = raw.split(',').map((id) => id.trim()).filter((id) => id !== '')
    if (ids.length > 0) return ids.map(catalogEntry)
  }
  return DEFAULT_MODELS.map(catalogEntry)
}

function textOf(blocks) {
  if (typeof blocks === 'string') return blocks
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/**
 * One image block -> an OpenAI `image_url` part, or a thrown user-facing
 * error. Only blocks whose bytes are inline can be sent from here; a block
 * carrying an attachment `ref` is refused by name instead of being dropped.
 */
function imagePart(block) {
  const data = typeof block.data === 'string' ? block.data.trim() : ''
  const mimeType = typeof block.mimeType === 'string' && block.mimeType.trim() !== ''
    ? block.mimeType.trim()
    : typeof block.mime === 'string' ? block.mime.trim() : ''
  if (data !== '' && mimeType !== '') return { type: 'image_url', image_url: { url: `data:${mimeType};base64,${data}` } }
  const ref = typeof block.ref === 'string' ? block.ref : ''
  throw new Error(
    `有一个图片附件无法发送（ref=${ref === '' ? '无' : ref}，没有内联 base64 数据）：本插件不读附件存储。`
    + '请重新附加图片（让请求带上内联数据），或先用文字描述图片内容。',
  )
}

function toUserParts(blocks) {
  if (typeof blocks === 'string') return blocks
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push({ type: 'text', text: block.text })
    else if (block.type === 'image') parts.push(imagePart(block))
  }
  if (parts.length > 0 && parts.every((part) => part.type === 'text')) return parts.map((part) => part.text).join('\n')
  return parts
}

/** Agnes request blocks -> Provider API (OpenAI) chat messages. */
function toWireMessages(request) {
  const messages = []
  const system = typeof request.system === 'string' ? request.system.trim() : ''
  if (system !== '') messages.push({ role: 'system', content: system })
  for (const message of request.messages ?? []) {
    if (message === null || typeof message !== 'object') continue
    const text = textOf(message.content)
    if (message.role === 'tool_result') {
      const toolUseId = typeof message.toolUseId === 'string' ? message.toolUseId : ''
      if (toolUseId === '') continue
      messages.push({ role: 'tool', tool_call_id: toolUseId, content: text })
      continue
    }
    if (message.role === 'assistant') {
      const calls = Array.isArray(message.toolCalls) ? message.toolCalls : []
      if (text === '' && calls.length === 0) continue
      const entry = { role: 'assistant', content: text === '' ? null : text }
      if (calls.length > 0) {
        entry.tool_calls = calls.map((call, index) => ({
          id: typeof call?.toolUseId === 'string' && call.toolUseId !== '' ? call.toolUseId : `call_${index}`,
          type: 'function',
          function: { name: typeof call?.name === 'string' ? call.name : '', arguments: JSON.stringify(call?.args ?? {}) },
        }))
      }
      messages.push(entry)
      continue
    }
    const content = toUserParts(message.content)
    const empty = content === '' || (Array.isArray(content) && content.length === 0)
    if (empty) continue
    messages.push({ role: 'user', content })
  }
  return messages
}

function toWireTools(request) {
  const out = []
  for (const tool of Array.isArray(request.tools) ? request.tools : []) {
    if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string' || tool.name === '') continue
    out.push({
      type: 'function',
      function: {
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters: tool.parameters !== null && typeof tool.parameters === 'object' ? tool.parameters : { type: 'object', properties: {} },
      },
    })
  }
  return out
}

function buildBody(request) {
  const body = { model: typeof request.model === 'string' ? request.model : '', messages: toWireMessages(request), stream: true }
  const tools = toWireTools(request)
  if (tools.length > 0) body.tools = tools
  const maxTokens = maxTokensCeiling()
  if (maxTokens !== undefined) body.max_tokens = maxTokens
  if (typeof request.reasoning_effort === 'string' && request.reasoning_effort !== '') body.reasoning_effort = request.reasoning_effort
  return body
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Failure text for the request that actually failed (chat stream vs probe). */
function describeFailure(status, bodyText, base, kind = 'chat') {
  const detail = bodyText.trim().slice(0, 600)
  const tail = detail === '' ? '' : `\n响应：${detail}`
  const endpoint = {
    chat: { path: '/provider/v1/chat/completions', label: '聊天请求' },
    account: { path: '/v1/whoami', label: '身份查询' },
    usage: { path: '/v1/usage/summary', label: '用量查询' },
  }[kind] ?? { path: '/provider/v1/chat/completions', label: '请求' }
  const pathText = endpoint.path
  if (status === 401 || status === 403) {
    return `Command Code 拒绝了密钥（HTTP ${status}，${endpoint.label} ${pathText}）：${apiKeyEnvName()} 或 accounts 里的密钥已失效。重新登录 Command Code 账号换取新密钥并更新该变量。${tail}`
  }
  if (status === 404) {
    return `Command Code 网关 ${base} 上没有 ${pathText}（HTTP 404）。若填的是自建反代，请确认它转发该路径；官方地址是 ${DEFAULT_API_BASE}。${tail}`
  }
  if (status === 429) {
    return `Command Code 限流（HTTP ${status}）：套餐额度或并发已到上限，稍后重试、换模型或换账号。${tail}`
  }
  if (status === 422) {
    return kind === 'chat'
      ? `Command Code 拒绝了该请求（HTTP 422，${pathText}）：模型可能不支持当前能力组合，或 ZDR 容量不足。换模型或在配置里关掉 zdr。${tail}`
      : `Command Code 拒绝了${endpoint.label}（HTTP 422，${pathText}）。${tail}`
  }
  return `Command Code 返回 HTTP ${status}（${endpoint.label} ${pathText}）。${detail === '' ? '响应正文为空。' : `响应：${detail}`}`
}

function connectHeaders(key) {
  return {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    Authorization: `Bearer ${key}`,
    [PROVIDER_SESSION_HEADER]: randomUUID(),
    ...(zdrEnabled() ? { 'x-cmd-zdr': '1' } : {}),
  }
}

/**
 * One connect attempt. The merged signal (caller + header budget) is the fetch
 * signal for the WHOLE response, so a cancel after the headers still aborts the
 * body read; only the header timer is cleared once headers arrive.
 */
async function connectOnce(url, key, body, signal) {
  const headerBudget = new AbortController()
  const timer = setTimeout(
    () => headerBudget.abort(new Error(`Command Code 在 ${timeoutMs()}ms 内没有响应头（网关排队或链路中断）。`)),
    timeoutMs(),
  )
  timer.unref?.()
  const merged = AbortSignal.any([signal, headerBudget.signal])
  try {
    const response = await fetch(url, { method: 'POST', headers: connectHeaders(key), body, signal: merged })
    clearTimeout(timer)
    return response
  } catch (error) {
    clearTimeout(timer)
    if (signal.aborted) throw signal.reason ?? error
    if (headerBudget.signal.aborted && headerBudget.signal.reason instanceof Error) throw headerBudget.signal.reason
    throw new Error(`连不上 Command Code 网关（${error?.cause?.code ?? error?.message ?? String(error)}）。检查网络/代理与 apiBase。`)
  }
}

/** Connect with passive account rotation on 401/403/429 only. */
async function connectWithRotation(url, body, signal) {
  const pool = configuredKeys()
  if (pool.length === 0) throw new Error(missingKeyText())
  const tried = new Set()
  let last = { status: 0, detail: '' }
  for (const entry of pool) {
    if (tried.has(entry.key)) continue
    tried.add(entry.key)
    const response = await connectOnce(url, entry.key, body, signal)
    if (response.ok) return response
    let detail = ''
    try {
      detail = await response.text()
    } catch {
      detail = ''
    }
    last = { status: response.status, detail }
    if (response.status !== 401 && response.status !== 403 && response.status !== 429) {
      throw new Error(describeFailure(response.status, detail, apiBase(), 'chat'))
    }
  }
  const suffix = pool.length > 1 ? `（已尝试 ${tried.size} 个账号，全部被拒绝）` : ''
  throw new Error(describeFailure(last.status, last.detail, apiBase(), 'chat') + suffix)
}

/** POST the Provider API chat stream and yield Agnes stream events. */
async function* streamChat(request, options) {
  const lifetime = new AbortController()
  const signal = options?.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal
  signal.throwIfAborted()
  const url = `${apiBase()}/provider/v1/chat/completions`
  const response = await connectWithRotation(url, JSON.stringify(buildBody(request)), signal)
  if (response.body === null) throw new Error('Command Code 返回了空响应体。')

  const decoder = new TextDecoder()
  let buffer = ''
  let finishReason = 'stop'
  let sawText = false
  const drafts = new Map()
  const pending = []

  // Separate idle budget: a gateway that sends headers and then stalls must not
  // hang the turn, and this covers the body only (upstream
  // DEFAULT_STREAM_IDLE_TIMEOUT_MS has the same job).
  const idle = { timer: null, fired: false }
  const armIdle = () => {
    clearTimeout(idle.timer)
    idle.timer = setTimeout(() => {
      idle.fired = true
      lifetime.abort(new Error('idle'))
    }, idleTimeoutMs())
    idle.timer.unref?.()
  }

  const consume = (payload) => {
    if (payload === '[DONE]') return true
    let parsed
    try {
      parsed = JSON.parse(payload)
    } catch {
      return false
    }
    if (!isRecord(parsed)) return false
    if (isRecord(parsed['error'])) {
      const message = typeof parsed['error']['message'] === 'string' ? parsed['error']['message'] : 'upstream error'
      throw new Error(`Command Code 在流中返回错误：${message.slice(0, 400)}`)
    }
    for (const choice of Array.isArray(parsed['choices']) ? parsed['choices'] : []) {
      if (!isRecord(choice)) continue
      if (typeof choice['finish_reason'] === 'string' && choice['finish_reason'] !== '') finishReason = choice['finish_reason']
      const delta = isRecord(choice['delta']) ? choice['delta'] : {}
      if (typeof delta['content'] === 'string' && delta['content'] !== '') {
        sawText = true
        pending.push({ type: 'text_delta', delta: delta['content'] })
      }
      const reasoning = typeof delta['reasoning_content'] === 'string'
        ? delta['reasoning_content']
        : typeof delta['reasoning'] === 'string' ? delta['reasoning'] : ''
      if (reasoning !== '') pending.push({ type: 'reasoning_delta', delta: reasoning })
      for (const call of Array.isArray(delta['tool_calls']) ? delta['tool_calls'] : []) {
        if (!isRecord(call)) continue
        const index = Number.isFinite(call['index']) ? call['index'] : 0
        const draft = drafts.get(index) ?? { id: '', name: '', arguments: '' }
        if (typeof call['id'] === 'string' && call['id'] !== '') draft.id = call['id']
        const fn = isRecord(call['function']) ? call['function'] : {}
        if (typeof fn['name'] === 'string' && fn['name'] !== '') draft.name = fn['name']
        if (typeof fn['arguments'] === 'string' && fn['arguments'] !== '') {
          draft.arguments += fn['arguments']
          pending.push({ type: 'toolcall_delta', delta: fn['arguments'] })
        }
        drafts.set(index, draft)
      }
    }
    return false
  }

  armIdle()
  try {
    for await (const chunk of response.body) {
      if (signal.aborted) throw signal.reason ?? new DOMException('aborted', 'AbortError')
      armIdle()
      buffer += decoder.decode(chunk, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const rawLine of lines) {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '') continue
        const done = consume(payload)
        for (const event of pending.splice(0)) yield event
        if (done) {
          buffer = ''
          break
        }
      }
    }
  } catch (error) {
    if (idle.fired) {
      throw new Error(`Command Code 的流已空闲超过 ${idleTimeoutMs()}ms：连接还开着但不再有数据，本轮已中止。稍后重试，或换模型/账号。`)
    }
    throw error
  } finally {
    clearTimeout(idle.timer)
  }
  if (buffer.trim().startsWith('data:')) {
    consume(buffer.trim().slice(5).trim())
    for (const event of pending.splice(0)) yield event
  }

  let completed = 0
  for (const [index, draft] of drafts) {
    if (draft.name === '') continue
    let args = {}
    if (draft.arguments.trim() !== '') {
      try {
        args = JSON.parse(draft.arguments)
      } catch {
        continue
      }
    }
    completed += 1
    yield {
      type: 'toolcall_end',
      call: { toolUseId: draft.id !== '' ? draft.id : `commandcode-call-${index}`, name: draft.name, args, ordinal: index },
      via: 'native',
    }
  }
  if (!sawText && completed === 0 && finishReason === 'stop') {
    throw new Error('Command Code 的流式应答既没有文本增量也没有工具调用（上游协议可能已变化）。')
  }
  yield { type: 'done', reason: completed > 0 ? 'toolUse' : finishReason === 'length' ? 'length' : 'stop' }
}

/** Price slug candidates, matching the source's priceSlugCandidates. */
function priceCandidates(modelId) {
  const lower = String(modelId ?? '').toLowerCase()
  const bare = lower.includes('/') ? lower.slice(lower.indexOf('/') + 1) : lower
  const out = new Set()
  const add = (slug) => {
    const hyphenated = slug.replace(/^([a-z]+)(\d)/, '$1-$2')
    out.add(slug)
    out.add(hyphenated)
    out.add(slug.replace(/-\d{8}$/, ''))
    out.add(slug.replace(/-(preview|latest)$/, ''))
    out.add(hyphenated.replace(/-\d{8}$/, ''))
    out.add(hyphenated.replace(/-(preview|latest)$/, ''))
  }
  add(lower)
  add(bare)
  return [...out]
}

/** The vendored row for a model id, honouring the source's slug overrides. */
function priceRowFor(modelId) {
  const override = PRICE_SLUG_OVERRIDES[modelId]
  if (override !== undefined && PRICES[override] !== undefined) return PRICES[override]
  for (const slug of priceCandidates(modelId)) {
    if (PRICES[slug] !== undefined) return PRICES[slug]
  }
  return undefined
}

/** Rates for one request band: the tier whose maxContext covers the prompt. */
function ratesForRequest(row, inputTokens) {
  if (row === undefined) return undefined
  if (row.contextTiers === undefined) return row.rates
  const tier = row.contextTiers.find((item) => item.maxContext === undefined || inputTokens <= item.maxContext)
  return tier?.rates ?? row.rates
}

/** USD for one grouped token bucket at USD-per-1M rates. */
function costOf(rates, inputTokens, outputTokens, cacheReadTokens) {
  if (rates === undefined) return 0
  return (inputTokens / 1e6) * (rates[0] ?? 0)
    + (outputTokens / 1e6) * (rates[1] ?? 0)
    + (cacheReadTokens / 1e6) * (rates[2] ?? 0)
}

const adapter = {
  id: PROVIDER,
  version: PLUGIN_VERSION,
  wireApi: 'commandcode-provider-chat',
  capabilities: { imageInput: true, tools: true, streaming: true },
  create(config) {
    const declared = structuredClone(config?.routes ?? [])
    return {
      id: PROVIDER,
      routes: () => {
        const models = modelList()
        return declared.length === 0 ? [{ route: PROVIDER, api: PROVIDER, models }] : declared.map((route) => ({ ...route, models }))
      },
      models: () => modelList(),
      async *stream(routeName, request, options) {
        if (typeof request?.model !== 'string' || request.model === '') {
          throw new Error('请求缺少 model：先在模型选择器里选一个 Command Code 模型。')
        }
        yield* streamChat(request, options)
      },
      dispose() {},
    }
  },
}

function objectSchema(properties, required = []) {
  return { [Kind]: 'Object', type: 'object', properties, required, additionalProperties: false }
}

function stringSchema() {
  return { [Kind]: 'String', type: 'string' }
}

function ok(text) {
  return { content: [{ type: 'text', text }] }
}

function fail(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

async function getJson(url, key) {
  const lifetime = new AbortController()
  const timer = setTimeout(() => lifetime.abort(), timeoutMs())
  timer.unref?.()
  try {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' }, signal: lifetime.signal })
    const text = await response.text()
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = undefined
    }
    return { status: response.status, ok: response.ok, text, parsed }
  } finally {
    clearTimeout(timer)
  }
}

function describeUsage(base, result) {
  const body = result.parsed
  const lines = [`网关：${base}`, `HTTP ${result.status}`]
  if (isRecord(body)) {
    for (const key of ['plan', 'planName', 'status', 'active', 'credits', 'balance', 'totalCredits', 'usedCredits']) {
      if (body[key] === undefined) continue
      const value = body[key]
      lines.push(`${key}: ${typeof value === 'object' ? JSON.stringify(value).slice(0, 400) : String(value)}`)
    }
    const totals = isRecord(body['usage']) ? body['usage'] : body
    for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cost', 'periodStart']) {
      if (totals[key] !== undefined) lines.push(`${key}: ${String(totals[key])}`)
    }
  }
  lines.push('', '原始响应（截断）：', result.text.trim().slice(0, 1500))
  return lines.join('\n')
}

export const name = 'commandcode-provider'

const plugin = {
  async apply(ctx, config = {}) {
    Object.assign(pluginConfig, config ?? ctx?.config ?? {})

    // The provider route is the whole point, and it is always registered: no
    // branch skips this call. The kind token is the host's own model-adapter
    // definition read from the live providers registry; `register` validates
    // the adapter against exactly that object. There is no second argument
    // shape and no runtime-package fallback: with no registry the host receives
    // undefined and refuses loudly instead of accepting a fabricated token.
    // Kind token: the host's live registry first, then the authoring runtime the
    // manifest declares as a host-provided external. A missing token is an error,
    // not a silently submitted registration.
    let kind = ctx.providers?.kinds?.get?.('model-adapter')?.definition
    let kindSource = kind === undefined ? undefined : 'providers registry'
    if (kind === undefined) {
      try {
        const runtime = await import('@agnes/plugin-runtime')
        if (runtime.modelAdapterKind !== undefined) {
          kind = runtime.modelAdapterKind
          kindSource = 'authoring runtime'
        }
      } catch (error) {
        providerStatus = { ok: false, detail: `no model-adapter kind token: ${error?.message ?? String(error)}` }
      }
    }
    let registration
    try {
      registration = ctx.providers.register(kind, adapter)
    } catch (error) {
      providerStatus = { ok: false, detail: `register failed: ${error?.message ?? String(error)}` }
      throw error
    }
    providerStatus = kind === undefined
      ? { ok: false, detail: 'no model-adapter kind token was available; the route was not established' }
      : { ok: registration !== undefined, detail: registration === undefined
          ? `route ${PROVIDER} submitted through ${kindSource} but register() returned no handle`
          : `route ${PROVIDER} registered via ${kindSource}` }

    ctx.tools.register({
      name: 'commandcode_models',
      description: '列出 Command Code 供应商的模型 id、网关、注册状态与已配置密钥数。只读，不发起网络请求。',
      parameters: objectSchema({}),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute() {
        const models = modelList()
        const lines = [
          `供应商路由：${PROVIDER}（${providerStatus.ok ? '已注册' : `注册失败：${providerStatus.detail}`}）`,
          `网关：${apiBase()}`,
          `密钥变量：${keySlots().map((slot) => slot.env ?? `${slot.label} (config.apiKey)`).join(' / ')}（已配置 ${configuredKeys().length} 个）`,
          `projection：${projectionStatus.ok ? '已注册 commandcode.session' : `未注册（${projectionStatus.detail}）`}`,
          `模型（${models.length}）：`,
        ]
        for (const model of models) lines.push(`  ${model.id}${model.free === true ? '  · free' : ''}`)
        lines.push('', '用 /model 或在模型选择器里挑一个；密钥缺失时请求会返回带修复步骤的错误文本。')
        return ok(lines.join('\n'))
      },
    })

    ctx.tools.register({
      name: 'commandcode_usage',
      description: '读取 Command Code 账号用量：对每个已配置账号请求 /v1/usage/summary?since=（今日 UTC 零点）。只读，不消耗额度。',
      parameters: objectSchema({}),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true },
      async execute() {
        const pool = configuredKeys()
        if (pool.length === 0) return fail(missingKeyText())
        const base = apiBase()
        const since = new Date(Date.now() - (Date.now() % 86_400_000)).toISOString()
        const blocks = []
        for (const { slot, key } of pool) {
          try {
            const result = await getJson(`${base}/v1/usage/summary?since=${encodeURIComponent(since)}`, key)
            blocks.push(`${slot.label}：\n${result.ok ? describeUsage(base, result) : describeFailure(result.status, result.text, base, 'usage')}`)
          } catch (error) {
            blocks.push(`${slot.label}：连不上 ${base}（${error?.cause?.code ?? error?.message ?? String(error)}）`)
          }
        }
        return ok(blocks.join('\n\n'))
      },
    })

    ctx.tools.register({
      name: 'commandcode_account',
      description: '用配置的密钥请求 Command Code 的 /v1/whoami，报告账号与套餐是否可用。只读，会发起一次网络请求。',
      parameters: objectSchema({
        apiBase: { ...stringSchema(), [Optional]: true, description: '临时覆盖网关地址（默认取插件配置）。' },
      }),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true },
      async execute(args = {}) {
        const pool = configuredKeys()
        if (pool.length === 0) return fail(missingKeyText())
        const base = (typeof args.apiBase === 'string' && args.apiBase.trim() !== '' ? args.apiBase.trim() : apiBase()).replace(/\/+$/, '')
        const { slot, key } = pool[0]
        try {
          const result = await getJson(`${base}/v1/whoami`, key)
          if (!result.ok) return fail(describeFailure(result.status, result.text, base, 'account'))
          return ok(`Command Code 账号可用（HTTP ${result.status}，账号 ${slot.label}）。\n网关：${base}\n响应：${result.text.trim().slice(0, 1200)}`)
        } catch (error) {
          return fail(`连不上 ${base}：${error?.cause?.code ?? error?.message ?? String(error)}。检查网络/代理与 apiBase。`)
        }
      },
    })

    ctx.skills.register({
      name: 'commandcode-setup',
      description: '配置 Command Code 供应商：密钥与账号轮换、网关地址、模型目录与价目表，以及各 HTTP 状态的含义。',
      body: SKILL_BODY,
    })

    // Session/turn readout on the event-sourced projections surface, mirroring
    // the source's installCostProjection. The registration is attempted (not
    // skipped) and its outcome is reported: a host that requires a row
    // declaration refuses it, and the failure text is kept instead of failing
    // the whole package, because the provider route must stay available.
    projectionStatus = { ok: false, detail: 'not attempted' }
    if (ctx.projections?.register === undefined) {
      projectionStatus = { ok: false, detail: 'host exposed no projections facet' }
    } else {
      try {
        ctx.projections.register({
          name: 'commandcode.session',
          stateVersion: 1,
          stateSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['route', 'accounts', 'models', 'turns', 'turnsCost', 'sessionCost'],
            properties: {
              route: { type: 'string' },
              accounts: { type: 'integer' },
              models: { type: 'integer' },
              turns: { type: 'integer' },
              turnsCost: { type: 'array', items: { type: 'number' } },
              sessionCost: { type: 'number' },
            },
          },
          init: () => ({ route: PROVIDER, accounts: configuredKeys().length, models: modelList().length, turns: 0, turnsCost: [], sessionCost: 0 }),
          apply: (state, event) => {
            if (event?.type !== 'turn_end' && event?.type !== 'model_usage') return state
            const data = event?.data ?? {}
            const usage = data.usage ?? data
            const inputTokens = Number(usage.inputTokens ?? usage.input_tokens ?? 0) || 0
            const outputTokens = Number(usage.outputTokens ?? usage.output_tokens ?? 0) || 0
            const cacheReadTokens = Number(usage.cacheReadTokens ?? usage.cache_read_tokens ?? 0) || 0
            const model = typeof data.model === 'string' ? data.model : ''
            const cost = costOf(ratesForRequest(priceRowFor(model), inputTokens), inputTokens, outputTokens, cacheReadTokens)
            const turnsCost = [...state.turnsCost.slice(-63), Number(cost.toFixed(6))]
            return { ...state, turns: state.turns + 1, turnsCost, sessionCost: Number((state.sessionCost + cost).toFixed(6)) }
          },
          view: (state) => ({
            route: state.route,
            accounts: state.accounts,
            models: state.models,
            turns: state.turns,
            sessionCost: state.sessionCost,
            lastTurnCost: state.turnsCost.length === 0 ? 0 : state.turnsCost[state.turnsCost.length - 1],
            turnsCost: state.turnsCost,
            gateway: apiBase(),
            registered: providerStatus.ok,
          }),
        })
        projectionStatus = { ok: true, detail: 'projection commandcode.session registered' }
      } catch (error) {
        projectionStatus = { ok: false, detail: error?.message ?? String(error) }
      }
    }
  },
}

export const main = plugin

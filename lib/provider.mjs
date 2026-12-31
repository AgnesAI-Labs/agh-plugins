/**
 * Model adapter for the two WorkBuddy regions.
 *
 * Wire contract from the source (`src/upstream.ts`, `src/adapter.ts`):
 *   POST {chat}/v2/chat/completions   Authorization: Bearer <accessToken>
 *   cn chat https://copilot.tencent.com   global chat https://www.workbuddy.ai
 *
 * The adapter is registered on the host providers surface with the model-adapter
 * kind, which is why the plugin declares `providers` in its inject list and
 * `model-adapter` in `agnes.provides`. Registration happens inside `apply`; every
 * failure is reported to the logger instead of breaking the package, and nothing
 * contacts the network until a session actually streams a reply.
 */

export const FALLBACK_MODELS = {
  cn: ["hy4std","hy4flash-free","hy4flash","minimax-m4","deepseek-v4.1-flash","glm-5.4","glm-5.3","glm-5.3-flash","glm-5.2","space-bunny","minimax-m3.1-flash","kimi-k3.1-pro","kimi-k3-1","kimi-k2.8-preview","deepseek-v4-pro","step-5","mimo-v2.6-pro"],
  global: ["fast-model","balanced-model","primary-model","hy4-preview","hy3","deepseek-v4.1-flash","deepseek-v4.1-flash-sg","gpt-6-astra","gpt-6.1-sol","gpt-6-sol","gpt-6-luna","gpt-5.6-sol","gpt-5.6-terra","gpt-5.6-luna","gpt-5.5","gpt-5.4","grok-4.7","gemini-3.8-flash","glm-5.3-flash","glm-5.3","glm-5.2","minimax-m3.1-flash","kimi-k3.1-pro","kimi-k3.1-pro-highspeed","kimi-k3","max-model","hy4std","hy4flash","hy4flash-free","minimax-m4","gpt-6.2-astra","gpt-6.2-sol","gpt-6.1-terra","gemini-4-hydrogen","gemini-4-argon","glm-5.4","step-5"],
}

import { gatewayFor } from './upstream.mjs'

const ROUTES = [
  { id: 'workbuddy', region: 'cn', baseUrl: 'https://copilot.tencent.com', label: 'WorkBuddy 国内版' },
  { id: 'workbuddy-global', region: 'global', baseUrl: 'https://www.workbuddy.ai', label: 'WorkBuddy 国际版' },
]

function toModel(entry, route) {
  const id = typeof entry === 'string' ? entry : String(entry && entry.id)
  const multimodal = Boolean(entry && typeof entry === 'object' && entry.multimodal === true)
  const contextWindow = entry && Number.isFinite(entry.contextWindow) && entry.contextWindow > 0 ? entry.contextWindow : 131072
  const maxTokens = entry && Number.isFinite(entry.maxTokens) && entry.maxTokens > 0 ? entry.maxTokens : 8192
  return {
    id,
    name: entry && typeof entry === 'object' && typeof entry.name === 'string' && entry.name !== '' ? entry.name : id,
    api: 'workbuddy',
    route: route.id,
    baseUrl: gatewayFor(route.region).chat,
    reasoning: false,
    input: multimodal ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens,
    toolCallFormats: ['native'],
    thinkingReplay: 'drop',
    contract_id: null,
  }
}

export function upstreamContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push({ type: 'text', text: block.text })
    else if (block.type === 'image' && typeof block.image === 'string') parts.push({ type: 'image_url', image_url: { url: block.image } })
    else if (block.type === 'image' && block.source && typeof block.source.data === 'string') parts.push({ type: 'image_url', image_url: { url: `data:${block.source.mediaType ?? 'image/png'};base64,${block.source.data}` } })
  }
  return parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : '')).join('')
}

function upstreamMessages(request) {
  const messages = []
  if (typeof request.system === 'string' && request.system.trim() !== '') messages.push({ role: 'system', content: request.system })
  for (const message of Array.isArray(request.messages) ? request.messages : []) {
    messages.push({ role: (message && message.role) || 'user', content: upstreamContent(message && message.content) })
  }
  return messages
}

function routeModels(route, ids) {
  return ids.map((entry) => toModel(entry, route))
}

/**
 * Register the adapter. `loadCredential` and `modelsFor` are injected so this
 * module stays free of filesystem and gateway imports.
 */
export const registrationState = { registered: false, detail: 'not attempted' }

export function registerModelRoutes(ctx, { defineModelAdapter, modelAdapterKind, modelsFor, credentialFor, credentialCandidates, onFailure, modelPrefs, sessionAccount, pausePolicy, onUsage, log }) {
  try {
    const adapter = defineModelAdapter({
      id: 'workbuddy',
      wireApi: 'workbuddy',
      version: '5.43.12',
      capabilities: { imageInput: true, tools: true, streaming: true },
      create() {
        const lifetime = new AbortController()
        return {
          id: 'workbuddy',
          routes: () =>
            ROUTES.map((route) => ({
              route: route.id,
              api: 'workbuddy',
              baseUrl: route.baseUrl,
              models: routeModels(route, modelsFor(route.region)),
            })).filter((row) => row.models.length > 0),
          models: (name) => {
            const route = ROUTES.find((candidate) => candidate.id === name)
            return route ? routeModels(route, modelsFor(route.region)) : []
          },
          async *stream(name, request, options) {
            const route = ROUTES.find((candidate) => candidate.id === name)
            if (!route) throw new Error(`未知的 WorkBuddy 路由：${name}`)
            const signal = options && options.signal ? options.signal : lifetime.signal
            if (signal && signal.aborted) {
              yield { type: 'error', reason: 'aborted', code: 'ABORTED', message: '已取消', retryable: false }
              return
            }
            const candidates = typeof credentialCandidates === 'function' ? credentialCandidates(route.region) : [credentialFor(route.region)]
            const prefs = typeof modelPrefs === 'function' ? modelPrefs(route.region) : null
            const effort = prefs && typeof prefs.effort === 'string' ? prefs.effort : null
            const policy = typeof pausePolicy === 'function' ? pausePolicy(route.region, request.model) : null
            const paused = new Set(policy && Array.isArray(policy.accounts) ? policy.accounts : [])
            if (policy && Number(policy.poolUntilMs) > Date.now()) {
              throw new Error(`模型 ${request.model} 全池暂停中（至 ${new Date(Number(policy.poolUntilMs)).toISOString()}）；请等待冷却或改用其他模型。`)
            }
            const boundAccount = typeof sessionAccount === 'function' ? sessionAccount(request.sessionKey, route.region) : null
            const preferred = boundAccount ? candidates.filter((entry) => entry.accountId === boundAccount) : []
            const ordered = [...preferred, ...candidates.filter((entry) => !preferred.includes(entry))].filter((entry) => entry && entry.token)
            const open = ordered.filter((entry) => !entry.accountId || !paused.has(entry.accountId))
            const usable = open.length > 0 ? open : ordered
            if (usable.length === 0) {
              throw new Error(`没有可用的 WorkBuddy ${route.label}登录凭据：设置 WORKBUDDY_CN_TOKEN / WORKBUDDY_GLOBAL_TOKEN，或写入 agh-connect-workbuddy/tokens/<region>.json。`)
            }
            let lastError = null
            const pendingCalls = {}
            let usage = null
            try {
            for (let attempt = 0; attempt < usable.length && attempt < 3; attempt += 1) {
              const credential = usable[attempt]
              const base = gatewayFor(route.region).chat
              const response = await fetch(`${base}/v2/chat/completions`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  accept: 'text/event-stream',
                  authorization: `Bearer ${credential.token}`,
                  'user-agent': 'WorkBuddy/5.43.12',
                  origin: route.region === 'cn' ? 'https://www.codebuddy.cn' : 'https://www.workbuddy.ai',
                  referer: route.region === 'cn' ? 'https://www.codebuddy.cn/' : 'https://www.workbuddy.ai/',
                  'x-domain': route.region === 'cn' ? 'codebuddy.cn' : 'workbuddy.ai',
                  'x-product': 'workbuddy',
                },
                body: JSON.stringify({
                  model: request.model,
                  messages: upstreamMessages(request),
                  stream: true,
                  stream_options: { include_usage: true },
                  ...(effort ? { reasoning_effort: effort } : {}),
                  ...(Array.isArray(request.tools) && request.tools.length > 0 ? { tools: request.tools } : {}),
                }),
                signal,
              }).catch((cause) => {
                lastError = new Error(`无法连接 WorkBuddy 网关（${cause && cause.message ? cause.message : '网络不可达'}）`)
                return null
              })
              if (!response) continue
              if (!response.ok) {
                const raw = await response.text()
                lastError = new Error(`WorkBuddy 上游返回 ${response.status}：${raw.slice(0, 300)}`)
                const retryable = response.status === 429 || response.status === 403 || response.status >= 500 || raw.includes('6004')
                if (retryable && typeof onFailure === 'function') {
                  onFailure(route.region, { accountId: credential.accountId ?? '', status: raw.includes('6004') ? 6004 : response.status, model: request.model })
                }
                const retryAfter = Number(response.headers.get('retry-after'))
                if (retryable && Number.isFinite(retryAfter) && retryAfter > 0 && attempt + 1 < usable.length) {
                  const waitMs = Math.min(retryAfter * 1000, 10_000)
                  if (typeof options?.sleep === 'function') await options.sleep(waitMs)
                  else await new Promise((resolve) => setTimeout(resolve, waitMs))
                }
                if (retryable && attempt + 1 < usable.length) continue
                throw lastError
              }
              const contentType = response.headers.get('content-type') || ''
              if (!contentType.includes('text/event-stream')) {
                const raw = await response.text()
                let envelope = null
                try { envelope = JSON.parse(raw) } catch {}
                const code = envelope && typeof envelope.code === 'number' ? envelope.code : 0
                const throttled = code === 6004 || raw.includes('6004')
                if (throttled || code !== 0) {
                  lastError = new Error(`WorkBuddy 上游返回 code=${code}：${raw.slice(0, 200)}`)
                  if (typeof onFailure === 'function') onFailure(route.region, { accountId: credential.accountId ?? '', status: throttled ? 6004 : code, model: request.model })
                  if (throttled && attempt + 1 < usable.length) continue
                  throw lastError
                }
                const message = envelope && Array.isArray(envelope.choices) && envelope.choices[0] ? envelope.choices[0].message : null
                const text = message && typeof message.content === 'string' ? message.content : ''
                if (text !== '') yield { type: 'text_delta', delta: text }
                yield { type: 'done', reason: 'stop' }
                return
              }
              const reader = response.body && response.body.getReader ? response.body.getReader() : null
              const decoder = new TextDecoder()
              let buffer = ''
              while (reader) {
                const { value, done } = await reader.read()
                if (done) break
                buffer += decoder.decode(value, { stream: true })
                const lines = buffer.split('\n')
                buffer = lines.pop() ?? ''
                for (const line of lines) {
                  const trimmed = line.trim()
                  if (!trimmed.startsWith('data:')) continue
                  const payload = trimmed.slice(5).trim()
                  if (payload === '' || payload === '[DONE]') continue
                  let frame
                  try { frame = JSON.parse(payload) } catch { continue }
                  if (frame && frame.usage && typeof frame.usage === 'object') {
                    const prompt = Number(frame.usage.prompt_tokens)
                    const completion = Number(frame.usage.completion_tokens)
                    const cached = Number(frame.usage.prompt_tokens_details && frame.usage.prompt_tokens_details.cached_tokens)
                    if (Number.isFinite(prompt) || Number.isFinite(completion)) {
                      usage = {
                        input: Number.isFinite(prompt) ? prompt : 0,
                        output: Number.isFinite(completion) ? completion : 0,
                        cacheRead: Number.isFinite(cached) ? cached : 0,
                        cacheWrite: 0,
                      }
                    }
                  }
                  const choice = frame && Array.isArray(frame.choices) ? frame.choices[0] : null
                  const delta = choice && choice.delta ? choice.delta : null
                  if (delta && Array.isArray(delta.tool_calls)) {
                    for (const call of delta.tool_calls) {
                      const slot = Number.isInteger(call.index) ? call.index : 0
                      const entry = pendingCalls[slot] ?? { id: '', name: '', arguments: '' }
                      if (typeof call.id === 'string' && call.id !== '') entry.id = call.id
                      if (call.function && typeof call.function.name === 'string') entry.name = call.function.name
                      const chunk = call.function && typeof call.function.arguments === 'string' ? call.function.arguments : ''
                      if (chunk !== '') {
                        entry.arguments += chunk
                        yield { type: 'toolcall_delta', delta: chunk }
                      }
                      pendingCalls[slot] = entry
                    }
                  }
                  const reasoning = delta ? (typeof delta.reasoning_content === 'string' ? delta.reasoning_content : typeof delta.reasoning === 'string' ? delta.reasoning : '') : ''
                  if (reasoning !== '') yield { type: 'thinking_delta', delta: reasoning }
                  if (delta && typeof delta.content === 'string' && delta.content !== '') yield { type: 'text_delta', delta: delta.content }
                }
              }
              if (usage) {
                if (typeof onUsage === 'function') { try { onUsage(route.region, usage) } catch {} }
                yield { type: 'usage', tokens: usage, creditSource: 'gateway' }
              }
              for (const entry of Object.values(pendingCalls)) {
                if (!entry || entry.name === '') continue
                let rawInput
                try { rawInput = entry.arguments === '' ? undefined : JSON.parse(entry.arguments) } catch { rawInput = entry.arguments }
                yield { type: 'toolcall_end', call: { toolCallId: entry.id || `wb-${Date.now()}`, title: entry.name, ...(rawInput === undefined ? {} : { rawInput }) }, via: 'native' }
              }
              const hadCalls = Object.values(pendingCalls).some((entry) => entry && entry.name !== '')
              yield { type: 'done', reason: hadCalls ? 'tool_calls' : 'stop' }
              return
            }
            throw lastError ?? new Error('WorkBuddy 上游在重试后仍然失败。')
            } catch (cause) {
              if (signal && signal.aborted) {
                yield { type: 'error', reason: 'aborted', code: 'ABORTED', message: '已取消', retryable: false }
                return
              }
              throw cause
            }
          },
          dispose() {
            lifetime.abort()
          },
        }
      },
    })
    ctx.providers.register(modelAdapterKind, adapter)
    registrationState.registered = true
    registrationState.detail = 'registered'
    log('workbuddy 与 workbuddy-global 模型路由已注册')
    return true
  } catch (cause) {
    registrationState.registered = false
    registrationState.detail = String(cause && cause.message ? cause.message : cause)
    log(`模型路由注册失败：${registrationState.detail}`)
    return false
  }
}

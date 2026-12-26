// The pool as a real AGH model provider.
//
// Registered through `ctx.providers.register(modelAdapterKind, …)`, this adapter
// serves every model the signed-in WorkBuddy accounts can reach. One request
// picks an account from the failover order, forwards the OpenAI chat body to
// that account's own gateway, and on a 429 puts the account into cooldown and
// immediately retries the next one.
import { randomUUID } from 'node:crypto'
import { failoverOrder, recordServed, resolveAccounts, setCooldown } from './selection.mjs'
import { recordServed as recordUsage } from './ledger.mjs'

const CN_CHAT_BASE = 'https://copilot.tencent.com'
const GLOBAL_CHAT_BASE = 'https://www.workbuddy.ai'
const CODEBUDDY_CHAT_BASE = 'https://www.codebuddy.ai'
const CLIENT_UA = 'WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0'
const DESKTOP_UA = 'WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0'
const IDE_VERSION = { cn: '5.13.2', global: '5.12.5' }
const CHAT_TIMEOUT_MS = 90_000

/** Gateway that owns one account's chat traffic. Never crosses brands. */
export function chatBase(credential) {
  const domain = String(credential.domain || '').toLowerCase()
  if (domain === 'codebuddy.ai' || domain.endsWith('.codebuddy.ai')) return CODEBUDDY_CHAT_BASE
  return domain === 'workbuddy.ai' || domain.endsWith('.workbuddy.ai') ||
    domain === 'workbuddy.cc' || domain.endsWith('.workbuddy.cc')
    ? GLOBAL_CHAT_BASE
    : CN_CHAT_BASE
}

function isGlobal(credential) {
  return chatBase(credential) !== CN_CHAT_BASE
}

/**
 * Every header the gateway checks before it answers a chat completion.
 *
 * The three conversation ids are load-bearing on the international gateway
 * (business code 11128 without them) and harmless on the domestic one.
 */
export function chatHeaders(credential, conversationKey) {
  const global = isGlobal(credential)
  const origin = chatBase(credential).replace('copilot.tencent.com', 'www.codebuddy.cn')
  const headers = {
    'Authorization': `Bearer ${credential.accessToken}`,
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    'Origin': origin,
    'Referer': `${origin}/`,
    'User-Agent': global ? DESKTOP_UA : CLIENT_UA,
    'X-Product': 'SaaS',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Version': global ? IDE_VERSION.global : IDE_VERSION.cn,
    'X-Conversation-ID': conversationKey,
    'X-Conversation-Request-ID': randomUUID(),
    'X-Conversation-Message-ID': randomUUID(),
    'X-Request-ID': randomUUID(),
    'X-Agent-Intent': 'craft',
    'X-Agent-Purpose': 'conversation',
    'X-Private-Data': 'true',
    'x-codebuddy-request': '1',
  }
  if (typeof credential.uid === 'string' && credential.uid !== '') headers['X-User-Id'] = credential.uid
  else headers['X-No-User-Id'] = '1'
  if (typeof credential.enterpriseId === 'string' && credential.enterpriseId !== '') {
    headers['X-Enterprise-Id'] = credential.enterpriseId
  } else {
    headers['X-No-Enterprise-Id'] = '1'
  }
  if (typeof credential.domain === 'string' && credential.domain !== '') headers['X-Domain'] = credential.domain
  else headers['X-No-Department-Info'] = '1'
  return headers
}

/** Flatten AGH content blocks into the OpenAI message shape the gateway accepts. */
function messageContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') throw new Error('这条 WorkBuddy 线路只接受文本输入；请换一个支持文本的模型')
  }
  return parts.join('\n')
}

/** OpenAI chat body for one logical request, with the fields the gateway requires. */
export function requestBody(request, model) {
  const messages = []
  if (typeof request.system === 'string' && request.system.trim() !== '') {
    messages.push({ role: 'system', content: request.system })
  }
  for (const message of Array.isArray(request.messages) ? request.messages : []) {
    const role = message.role === 'developer' ? 'system' : message.role
    if (typeof role !== 'string') continue
    messages.push({ role, content: messageContent(message.content) })
  }
  return {
    model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  }
}

/** Read `retry-after` seconds or milliseconds from a 429. */
export function retryAfterMs(headers) {
  const raw = headers.get('retry-after')
  if (raw === null || raw.trim() === '') return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000
  const date = Date.parse(raw)
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now())
}

/** One SSE frame's payloads, tolerating `data:` lines and `[DONE]`. */
function framePayloads(frame) {
  const payloads = []
  for (const line of frame.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (payload === '' || payload === '[DONE]') continue
    try {
      payloads.push(JSON.parse(payload))
    } catch {
      /* a partial frame is retried on the next read */
    }
  }
  return payloads
}

/** Iterate the SSE frames of one response body. */
async function* sseFrames(body, signal) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let split = buffer.indexOf('\n\n')
      while (split !== -1) {
        yield buffer.slice(0, split)
        buffer = buffer.slice(split + 2)
        split = buffer.indexOf('\n\n')
      }
    }
    if (buffer.trim() !== '') yield buffer
  } finally {
    reader.releaseLock?.()
  }
}

/**
 * The adapter declaration itself.
 *
 * Kept SDK-free so this module can be imported (and probed) by plain Node; the
 * host validates and registers it in index.mjs, where the SDK is resolvable.
 */
export const adapterSpec = {
  id: 'agh-xdpool',
  version: '3.6.0',
  // Route.api in the provider profile selects this adapter. Keep the wire name
  // distinct so another vendor's routes can never be claimed by accident.
  wireApi: 'workbuddy-pool',
  capabilities: { imageInput: false, tools: false, streaming: true },
  create(config) {
    const lifetime = new AbortController()
    const routes = structuredClone(Array.isArray(config.routes) ? config.routes : [])
    const modelsOf = (route) => routes.find((candidate) => candidate.route === route)?.models ?? []
    return {
      id: 'agh-xdpool',
      routes: () => routes.map((declaration) => structuredClone(declaration)),
      models: (route) => structuredClone(modelsOf(route)),
      async *stream(route, request, options) {
        const signal = AbortSignal.any([options.signal, lifetime.signal])
        signal.throwIfAborted()
        const resolved = resolveAccounts()
        const start = failoverOrder(resolved)
        if (start.length === 0) {
          throw new Error(
            'XD Pool 里没有可用账号：请先在 WorkBuddy 桌面 App 登录，或运行 xdpool_sync_pool。' +
              (resolved.rows.length > 0 ? '当前账号都在冷却或令牌已过期。' : ''),
          )
        }
        const model = request.model
        if (!modelsOf(route).some((entry) => entry.id === model)) {
          throw new Error(`XD Pool 不认识模型 ${model}（线路 ${route}）。请检查 provider 配置里的 routes.models。`)
        }
        let lastError
        for (const account of start) {
          const timeout = AbortSignal.timeout(CHAT_TIMEOUT_MS)
          const attempt = AbortSignal.any([signal, timeout])
          let response
          try {
            response = await fetch(`${chatBase(account.credential)}/v2/chat/completions`, {
              method: 'POST',
              headers: chatHeaders(account.credential, randomUUID()),
              body: JSON.stringify(requestBody(request, model)),
              signal: attempt,
            })
          } catch (error) {
            if (signal.aborted) throw error
            lastError = new Error(`XD Pool 连不上 ${account.label} 的网关：${String(error)}`)
            continue
          }
          if (response.status === 429) {
            const until = Date.now() + (retryAfterMs(response.headers) ?? resolved.settings.cooldownMs)
            setCooldown(resolved, account.id, until, resolved.env)
            await response.body?.cancel().catch(() => {})
            lastError = new Error(`${account.label} 被上游限流（429），已冷却到 ${new Date(until).toISOString()}`)
            continue
          }
          if (response.status === 401 || response.status === 403) {
            await response.body?.cancel().catch(() => {})
            lastError = new Error(`${account.label} 的登录状态已被网关拒绝（http ${response.status}），请在桌面 App 重新登录`)
            continue
          }
          if (!response.ok || response.body === null) {
            const text = await response.text().catch(() => '')
            lastError = new Error(`${account.label} 上游返回 http ${response.status}：${text.slice(0, 200)}`)
            continue
          }
          recordServed(resolved, account.id, resolved.env)
          recordUsage(model, account.label, 'adapter', resolved.env)
          for await (const frame of sseFrames(response.body, signal)) {
            for (const payload of framePayloads(frame)) {
              const choice = Array.isArray(payload.choices) ? payload.choices[0] : undefined
              const delta = choice && typeof choice.delta === 'object' ? choice.delta : undefined
              if (delta && typeof delta.content === 'string' && delta.content !== '') {
                yield { type: 'text_delta', delta: delta.content }
              }
            }
          }
          yield { type: 'done', reason: 'stop' }
          return
        }
        throw lastError ?? new Error('XD Pool 没有账号能完成这次请求')
      },
      dispose() {
        lifetime.abort()
      },
    }
  },
}

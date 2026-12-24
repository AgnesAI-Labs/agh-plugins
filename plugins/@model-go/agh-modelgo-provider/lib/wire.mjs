import { randomUUID } from 'node:crypto'
import { redact, siteRoot } from './config.mjs'

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
}

function imagePart(block) {
  const mime = typeof block?.mimeType === 'string' && block.mimeType ? block.mimeType : 'image/png'
  const data = typeof block?.data === 'string' ? block.data : ''
  if (!data) return undefined
  return { type: 'image_url', image_url: { url: `data:${mime};base64,${data}` } }
}

function userContent(blocks) {
  const parts = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push({ type: 'text', text: block.text })
    else if (block?.type === 'image') {
      const part = imagePart(block)
      if (part) parts.push(part)
    }
  }
  if (parts.every((part) => part.type === 'text')) return parts.map((part) => part.text).join('\n')
  return parts
}

export function openAiMessages(request) {
  const messages = []
  if (typeof request?.system === 'string' && request.system.trim()) messages.push({ role: 'system', content: request.system })
  for (const message of Array.isArray(request?.messages) ? request.messages : []) {
    if (message?.role === 'user') messages.push({ role: 'user', content: userContent(message.content) })
    else if (message?.role === 'assistant') {
      const content = textOf(message.content)
      const toolCalls = Array.isArray(message.toolCalls)
        ? message.toolCalls.map((call) => ({
            id: call.toolUseId,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
          }))
        : []
      messages.push({
        role: 'assistant',
        ...(content ? { content } : {}),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      })
    } else if (message?.role === 'tool_result') {
      messages.push({
        role: 'tool',
        tool_call_id: message.toolUseId,
        content: textOf(message.content) || (message.isError ? 'Tool failed' : ''),
      })
    }
  }
  return messages
}

export function openAiTools(tools) {
  return (Array.isArray(tools) ? tools : [])
    .filter((tool) => tool && typeof tool.name === 'string')
    .map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters: tool.parameters && typeof tool.parameters === 'object' ? tool.parameters : { type: 'object', properties: {} },
      },
    }))
}

function parsePayload(line) {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return undefined
  const data = trimmed.slice(5).trim()
  if (!data || data === '[DONE]') return null
  try { return JSON.parse(data) } catch { return undefined }
}

function usageEvent(payload) {
  const usage = payload?.usage
  if (!usage || typeof usage !== 'object') return undefined
  const input = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0)
  const output = Number(usage.completion_tokens ?? usage.output_tokens ?? 0)
  if (!Number.isFinite(input) && !Number.isFinite(output)) return undefined
  return {
    type: 'usage',
    tokens: {
      input: Number.isFinite(input) ? input : 0,
      output: Number.isFinite(output) ? output : 0,
      cacheRead: Number(usage.prompt_tokens_details?.cached_tokens ?? 0) || 0,
      cacheWrite: 0,
    },
    creditSource: 'unknown',
  }
}

function classify(status, body) {
  const text = String(body ?? '')
  if (status === 401 || status === 403) return { code: 'AUTH', retryable: false }
  if (status === 402) return { code: 'QUOTA', retryable: false }
  if (status === 429) return /quota|credit|balance/i.test(text)
    ? { code: 'QUOTA', retryable: false }
    : { code: 'RATE_LIMIT', retryable: true }
  if (status === 413) return { code: 'OVERFLOW', retryable: false }
  if (status === 400 || status === 422) return { code: 'FORMAT', retryable: false }
  return { code: 'TRANSPORT', retryable: status >= 500 || status === 0 }
}

export async function* streamChat({ route, request, options, apiKey, baseURL }) {
  const signal = options?.signal ?? new AbortController().signal
  signal.throwIfAborted()
  const url = `${siteRoot(baseURL)}/v1/chat/completions`
  const body = {
    model: request?.model ?? '',
    stream: true,
    stream_options: { include_usage: true },
    messages: openAiMessages(request),
    ...(Array.isArray(request?.tools) && request.tools.length ? { tools: openAiTools(request.tools), tool_choice: 'auto' } : {}),
    ...(Number.isFinite(request?.sampling?.maxTokens) ? { max_tokens: request.sampling.maxTokens } : {}),
    ...(Number.isFinite(request?.sampling?.temperature) ? { temperature: request.sampling.temperature } : {}),
  }
  let response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        accept: 'text/event-stream',
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        'x-modelgo-client': 'agh-modelgo-provider/0.10.0',
      },
      body: JSON.stringify(body),
      signal,
    })
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error
    yield { type: 'error', reason: 'error', code: 'TRANSPORT', message: redact(`ModelGo: cannot reach ${url}: ${error?.message ?? error}`, apiKey), retryable: true }
    return
  }
  if (!response.ok) {
    let detail = ''
    try { detail = (await response.text()).slice(0, 600) } catch { /* ignore */ }
    const { code, retryable } = classify(response.status, detail)
    yield {
      type: 'error',
      reason: 'error',
      code,
      message: redact(`ModelGo: ${url} answered HTTP ${response.status}${detail ? `: ${detail}` : ''}`, apiKey),
      retryable,
    }
    return
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const payload = await response.json().catch(() => null)
    const message = payload?.choices?.[0]?.message
    if (typeof message?.content === 'string' && message.content) yield { type: 'text_delta', delta: message.content }
    const usage = usageEvent(payload)
    if (usage) yield usage
    signal.throwIfAborted()
    yield { type: 'done', reason: 'stop' }
    return
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const pending = new Map()
  let buffer = ''
  let finishReason = 'stop'
  let ordinal = 0
  const seenUsage = new Set()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        const payload = parsePayload(line)
        if (payload === undefined) continue
        if (payload === null) continue
        const choice = payload?.choices?.[0]
        if (typeof choice?.finish_reason === 'string' && choice.finish_reason) finishReason = choice.finish_reason
        const delta = choice?.delta
        if (typeof delta?.content === 'string' && delta.content) {
          signal.throwIfAborted()
          yield { type: 'text_delta', delta: delta.content }
        }
        const thinking = typeof delta?.reasoning_content === 'string' ? delta.reasoning_content
          : typeof delta?.reasoning === 'string' ? delta.reasoning
            : ''
        if (thinking) {
          signal.throwIfAborted()
          yield { type: 'thinking_delta', delta: thinking }
        }
        for (const call of Array.isArray(delta?.tool_calls) ? delta.tool_calls : []) {
          const index = Number.isInteger(call?.index) ? call.index : 0
          const current = pending.get(index) ?? { id: '', name: '', arguments: '' }
          if (typeof call?.id === 'string' && call.id) current.id = call.id
          if (typeof call?.function?.name === 'string' && call.function.name) current.name = call.function.name
          const piece = typeof call?.function?.arguments === 'string' ? call.function.arguments : ''
          if (piece) {
            current.arguments += piece
            pending.set(index, current)
            signal.throwIfAborted()
            yield { type: 'toolcall_delta', delta: piece }
          } else {
            pending.set(index, current)
          }
        }
        const usage = usageEvent(payload)
        if (usage) {
          const key = JSON.stringify(usage.tokens)
          if (!seenUsage.has(key)) { seenUsage.add(key); yield usage }
        }
      }
    }
  } finally {
    try { reader.releaseLock() } catch { /* ignore */ }
  }

  const calls = [...pending.entries()].sort(([a], [b]) => a - b)
  for (const [index, call] of calls) {
    if (!call.name) continue
    let args
    try { args = call.arguments.trim() ? JSON.parse(call.arguments) : {} } catch {
      yield {
        type: 'error',
        reason: 'error',
        code: 'FORMAT',
        message: `ModelGo: tool call ${call.name} returned arguments that are not JSON`,
        retryable: false,
      }
      return
    }
    signal.throwIfAborted()
    yield {
      type: 'toolcall_end',
      via: 'native',
      call: {
        toolUseId: call.id || `modelgo-${randomUUID()}`,
        name: call.name,
        args,
        ordinal: ordinal++,
      },
    }
  }
  signal.throwIfAborted()
  if (calls.length > 0 || finishReason === 'tool_calls') yield { type: 'done', reason: 'toolUse' }
  else yield { type: 'done', reason: finishReason === 'length' ? 'length' : 'stop' }
}

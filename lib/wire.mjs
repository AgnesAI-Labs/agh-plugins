/**
 * Streaming over the wire API the model advertises.
 *
 * Three protocols are spoken, as the gateway requires:
 *   openai-completions  POST {base}/v1/chat/completions
 *   openai-responses    POST {base}/v1/responses
 *   anthropic-messages  POST {root}/v1/messages
 *
 * Every path yields text, thinking, native tool calls, usage and one done (or
 * error) event, so the caller does not care which protocol was used.
 */
import { randomUUID } from 'node:crypto'
import { baseUrlFor, redact, siteRoot } from './config.mjs'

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

/** Message list for the Messages API: user/assistant turns with text, image and tool blocks. */
function anthropicMessages(request) {
  const out = []
  for (const message of Array.isArray(request?.messages) ? request.messages : []) {
    if (message?.role === 'user') {
      const content = userContent(message.content)
      out.push({
        role: 'user',
        content: typeof content === 'string'
          ? [{ type: 'text', text: content }]
          : content.map((part) => (part.type === 'image_url'
            ? { type: 'image', source: { type: 'base64', media_type: part.image_url.url.slice(5).split(';')[0], data: part.image_url.url.split(',')[1] } }
            : { type: 'text', text: part.text })),
      })
    } else if (message?.role === 'assistant') {
      const blocks = []
      const text = textOf(message.content)
      if (text) blocks.push({ type: 'text', text })
      for (const call of Array.isArray(message.toolCalls) ? message.toolCalls : []) {
        blocks.push({ type: 'tool_use', id: call.toolUseId, name: call.name, input: call.args ?? {} })
      }
      if (blocks.length) out.push({ role: 'assistant', content: blocks })
    } else if (message?.role === 'tool_result') {
      out.push({
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: message.toolUseId,
          content: textOf(message.content) || (message.isError ? 'Tool failed' : ''),
          ...(message.isError ? { is_error: true } : {}),
        }],
      })
    }
  }
  return out
}

/** Thinking budgets, in tokens, for the levels the Messages API takes. */
const THINKING_BUDGET = { minimal: 1024, low: 2048, medium: 4096, high: 8192, xhigh: 16384, max: 32000 }

/** The reasoning level a request asks for, if the caller named one. */
function levelOf(request) {
  const asked = request?.reasoning ?? request?.sampling?.reasoning ?? request?.thinkingLevel
  return typeof asked === 'string' && ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(asked) ? asked : undefined
}

/** What a model's profile says its Off switch is, for the dialect it speaks. */
function dialectOf(model) {
  return model?.compat?.thinkingFormat
}

function anthropicThinking(level, model) {
  if (!level) return {}
  if (level === 'off') return model?.thinkingLevelMap?.off === null ? {} : { thinking: { type: 'disabled' } }
  const budget = THINKING_BUDGET[level] ?? THINKING_BUDGET.medium
  return { thinking: { type: 'enabled', budget_tokens: budget } }
}

/** The reasoning field an OpenAI-style body takes, honouring the model's dialect. */
function openAiReasoning(level, model) {
  if (!level) return {}
  const dialect = dialectOf(model)
  if (dialect === 'deepseek') return { thinking: { type: level === 'off' ? 'disabled' : 'enabled' } }
  if (level === 'off') return {}
  return { reasoning_effort: level === 'minimal' ? 'minimal' : level }
}

function anthropicBody(request, model) {
  const system = typeof request?.system === 'string' && request.system.trim() ? request.system : undefined
  return {
    model: request?.model ?? '',
    max_tokens: Number.isFinite(request?.sampling?.maxTokens) ? request.sampling.maxTokens : 32768,
    stream: true,
    messages: anthropicMessages(request),
    ...(system ? { system } : {}),
    ...(Number.isFinite(request?.sampling?.temperature) ? { temperature: request.sampling.temperature } : {}),
    ...anthropicThinking(levelOf(request), model),
    ...(Array.isArray(request?.tools) && request.tools.length
      ? {
          tools: request.tools.filter((t) => t && typeof t.name === 'string').map((t) => ({
            name: t.name,
            description: typeof t.description === 'string' ? t.description : '',
            input_schema: t.parameters ?? { type: 'object', properties: {} },
          })),
        }
      : {}),
  }
}

function responsesBody(request, model) {
  const input = []
  for (const message of Array.isArray(request?.messages) ? request.messages : []) {
    if (message?.role === 'user') input.push({ role: 'user', content: userContent(message.content) })
    else if (message?.role === 'assistant') {
      const text = textOf(message.content)
      if (text) input.push({ role: 'assistant', content: text })
      for (const call of Array.isArray(message.toolCalls) ? message.toolCalls : []) {
        input.push({ type: 'function_call', call_id: call.toolUseId, name: call.name, arguments: JSON.stringify(call.args ?? {}) })
      }
    } else if (message?.role === 'tool_result') {
      input.push({ type: 'function_call_output', call_id: message.toolUseId, output: textOf(message.content) || (message.isError ? 'Tool failed' : '') })
    }
  }
  return {
    model: request?.model ?? '',
    input,
    stream: true,
    ...(typeof request?.system === 'string' && request.system.trim() ? { instructions: request.system } : {}),
    ...(Number.isFinite(request?.sampling?.maxTokens) ? { max_output_tokens: request.sampling.maxTokens } : {}),
    ...(Number.isFinite(request?.sampling?.temperature) ? { temperature: request.sampling.temperature } : {}),
    ...(levelOf(request) && levelOf(request) !== 'off' ? { reasoning: { effort: levelOf(request) } } : {}),
    ...(Array.isArray(request?.tools) && request.tools.length
      ? {
          tools: request.tools.filter((t) => t && typeof t.name === 'string').map((t) => ({
            type: 'function',
            name: t.name,
            description: typeof t.description === 'string' ? t.description : '',
            parameters: t.parameters ?? { type: 'object', properties: {} },
          })),
        }
      : {}),
  }
}

function parsePayload(line) {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return undefined
  const data = trimmed.slice(5).trim()
  if (!data || data === '[DONE]') return null
  try { return JSON.parse(data) } catch { return undefined }
}

function classify(status, body) {
  const text = String(body ?? '')
  if (status === 401 || status === 403) return { code: 'AUTH', retryable: false }
  if (status === 402) return { code: 'QUOTA', retryable: false }
  if (status === 429) return /quota|credit|balance/i.test(text) ? { code: 'QUOTA', retryable: false } : { code: 'RATE_LIMIT', retryable: true }
  if (status === 413) return { code: 'OVERFLOW', retryable: false }
  if (status === 400 || status === 422) return { code: 'FORMAT', retryable: false }
  return { code: 'TRANSPORT', retryable: status >= 500 || status === 0 }
}

function usageEvent(input, output, cacheRead = 0) {
  if (!Number.isFinite(input) && !Number.isFinite(output)) return undefined
  return {
    type: 'usage',
    tokens: { input: Number.isFinite(input) ? input : 0, output: Number.isFinite(output) ? output : 0, cacheRead: Number(cacheRead) || 0, cacheWrite: 0 },
    creditSource: 'unknown',
  }
}

async function* readLines(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        yield line
      }
    }
    if (buffer.trim()) yield buffer
  } finally {
    try { reader.releaseLock() } catch { /* ignore */ }
  }
}

function endpointFor(api, baseURL) {
  if (api === 'anthropic-messages') return `${siteRoot(baseURL)}/v1/messages`
  if (api === 'openai-responses') return `${siteRoot(baseURL)}/v1/responses`
  return `${baseUrlFor(baseURL, api)}/chat/completions`
}

function headersFor(api, apiKey) {
  const common = { accept: 'text/event-stream', 'content-type': 'application/json', 'x-modelgo-client': 'agh-modelgo-provider/0.16.0' }
  if (api === 'anthropic-messages') return { ...common, 'x-api-key': apiKey, authorization: `Bearer ${apiKey}`, 'anthropic-version': '2023-06-01' }
  return { ...common, authorization: `Bearer ${apiKey}` }
}

export async function* streamChat({ route, request, options, apiKey, api = 'openai-completions', baseURL, model }) {
  const signal = options?.signal ?? new AbortController().signal
  signal.throwIfAborted()
  const url = endpointFor(api, baseURL)
  const body = api === 'anthropic-messages'
    ? anthropicBody(request, model)
    : api === 'openai-responses'
      ? responsesBody(request, model)
      : {
          model: request?.model ?? '',
          stream: true,
          stream_options: { include_usage: true },
          messages: openAiMessages(request),
          ...(Array.isArray(request?.tools) && request.tools.length ? { tools: openAiTools(request.tools), tool_choice: 'auto' } : {}),
          ...(Number.isFinite(request?.sampling?.maxTokens) ? { max_tokens: request.sampling.maxTokens } : {}),
          ...(Number.isFinite(request?.sampling?.temperature) ? { temperature: request.sampling.temperature } : {}),
          ...openAiReasoning(levelOf(request), model),
        }
  let response
  try {
    response = await fetch(url, { method: 'POST', headers: headersFor(api, apiKey), body: JSON.stringify(body), signal })
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error
    yield { type: 'error', reason: 'error', code: 'TRANSPORT', message: redact(`ModelGo: cannot reach ${url}: ${error?.message ?? error}`, apiKey), retryable: true }
    return
  }
  if (!response.ok) {
    let detail = ''
    try { detail = (await response.text()).slice(0, 600) } catch { /* ignore */ }
    const { code, retryable } = classify(response.status, detail)
    yield { type: 'error', reason: 'error', code, message: redact(`ModelGo: ${url} answered HTTP ${response.status}${detail ? `: ${detail}` : ''}`, apiKey), retryable }
    return
  }

  const pending = new Map()
  let ordinal = 0
  let finishReason = 'stop'
  let sawUsage

  const remember = (index, id, name, piece) => {
    const current = pending.get(index) ?? { id: '', name: '', arguments: '' }
    if (id) current.id = id
    if (name) current.name = name
    if (piece) current.arguments += piece
    pending.set(index, current)
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const payload = await response.json().catch(() => null)
    const text = payload?.choices?.[0]?.message?.content ?? textOf(payload?.content)
    if (typeof text === 'string' && text) yield { type: 'text_delta', delta: text }
    signal.throwIfAborted()
    yield { type: 'done', reason: 'stop' }
    return
  }

  for await (const line of readLines(response)) {
    const payload = parsePayload(line)
    if (!payload) continue
    signal.throwIfAborted()
    if (api === 'anthropic-messages') {
      if (payload.type === 'content_block_start' && payload.content_block?.type === 'tool_use') {
        remember(payload.index ?? 0, payload.content_block.id, payload.content_block.name, '')
      } else if (payload.type === 'content_block_delta') {
        const delta = payload.delta ?? {}
        if (delta.type === 'text_delta' && delta.text) yield { type: 'text_delta', delta: delta.text }
        else if (delta.type === 'thinking_delta' && delta.thinking) yield { type: 'thinking_delta', delta: delta.thinking }
        else if (delta.type === 'input_json_delta' && delta.partial_json) {
          remember(payload.index ?? 0, '', '', delta.partial_json)
          yield { type: 'toolcall_delta', delta: delta.partial_json }
        }
      } else if (payload.type === 'message_delta') {
        const stop = payload.delta?.stop_reason
        if (stop) finishReason = stop === 'tool_use' ? 'tool_calls' : stop === 'max_tokens' ? 'length' : 'stop'
        if (payload.usage) sawUsage = usageEvent(payload.usage.input_tokens, payload.usage.output_tokens, payload.usage.cache_read_input_tokens) ?? sawUsage
      } else if (payload.type === 'message_start' && payload.message?.usage) {
        sawUsage = usageEvent(payload.message.usage.input_tokens, payload.message.usage.output_tokens, payload.message.usage.cache_read_input_tokens) ?? sawUsage
      } else if (payload.type === 'error') {
        yield { type: 'error', reason: 'error', code: 'TRANSPORT', message: redact(`ModelGo: ${payload.error?.message ?? 'stream error'}`, apiKey), retryable: false }
        return
      }
      continue
    }
    if (api === 'openai-responses') {
      const type = payload.type
      if (type === 'response.output_text.delta' && payload.delta) yield { type: 'text_delta', delta: payload.delta }
      else if (type === 'response.reasoning_summary_text.delta' && payload.delta) yield { type: 'thinking_delta', delta: payload.delta }
      else if (type === 'response.output_item.added' && payload.item?.type === 'function_call') {
        remember(Number.isInteger(payload.item.index) ? payload.item.index : pending.size, payload.item.call_id, payload.item.name, '')
      } else if (type === 'response.function_call_arguments.delta' && payload.delta) {
        remember(Number.isInteger(payload.index) ? payload.index : 0, '', '', payload.delta)
        yield { type: 'toolcall_delta', delta: payload.delta }
      } else if (type === 'response.completed' && payload.response) {
        const usage = payload.response.usage
        if (usage) sawUsage = usageEvent(usage.input_tokens, usage.output_tokens, usage.input_tokens_details?.cached_tokens) ?? sawUsage
        if (payload.response.status === 'incomplete') finishReason = 'length'
      } else if (type === 'error' || type === 'response.failed') {
        yield { type: 'error', reason: 'error', code: 'TRANSPORT', message: redact(`ModelGo: ${payload.error?.message ?? payload.response?.error?.message ?? 'stream error'}`, apiKey), retryable: false }
        return
      }
      continue
    }
    const choice = payload?.choices?.[0]
    if (typeof choice?.finish_reason === 'string' && choice.finish_reason) finishReason = choice.finish_reason
    const delta = choice?.delta
    if (typeof delta?.content === 'string' && delta.content) yield { type: 'text_delta', delta: delta.content }
    const thinking = typeof delta?.reasoning_content === 'string' ? delta.reasoning_content : typeof delta?.reasoning === 'string' ? delta.reasoning : ''
    if (thinking) yield { type: 'thinking_delta', delta: thinking }
    for (const call of Array.isArray(delta?.tool_calls) ? delta.tool_calls : []) {
      const index = Number.isInteger(call?.index) ? call.index : 0
      const piece = typeof call?.function?.arguments === 'string' ? call.function.arguments : ''
      remember(index, call?.id, call?.function?.name, piece)
      if (piece) yield { type: 'toolcall_delta', delta: piece }
    }
    if (payload?.usage) {
      sawUsage = usageEvent(
        payload.usage.prompt_tokens ?? payload.usage.input_tokens,
        payload.usage.completion_tokens ?? payload.usage.output_tokens,
        payload.usage.prompt_tokens_details?.cached_tokens,
      ) ?? sawUsage
    }
  }

  if (sawUsage) yield sawUsage

  for (const [, call] of [...pending.entries()].sort(([a], [b]) => a - b)) {
    if (!call.name) continue
    let args
    try { args = call.arguments.trim() ? JSON.parse(call.arguments) : {} } catch {
      yield { type: 'error', reason: 'error', code: 'FORMAT', message: `ModelGo: tool call ${call.name} returned arguments that are not JSON`, retryable: false }
      return
    }
    signal.throwIfAborted()
    yield { type: 'toolcall_end', via: 'native', call: { toolUseId: call.id || `modelgo-${randomUUID()}`, name: call.name, args, ordinal: ordinal++ } }
  }
  signal.throwIfAborted()
  if (pending.size > 0 || finishReason === 'tool_calls' || finishReason === 'tool_use') yield { type: 'done', reason: 'toolUse' }
  else yield { type: 'done', reason: finishReason === 'length' || finishReason === 'max_tokens' ? 'length' : 'stop' }
}

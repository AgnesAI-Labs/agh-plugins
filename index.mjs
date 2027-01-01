// OpenPets companion reactions for AGH.
// Lifecycle hooks are classified into companion reactions, speech is sanitized and throttled,
// and delivery never blocks or fails the agent loop.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const Kind = Symbol.for('TypeBox.Kind')
const PACKAGE_ROOT = dirname(fileURLToPath(import.meta.url))

export const REACTIONS = Object.freeze(['thinking', 'success', 'error', 'waiting', 'working', 'running', 'editing'])
export const SPEECH_CATEGORIES = Object.freeze(['thinking', 'success', 'error', 'permission', 'working', 'running', 'editing'])

const DEFAULTS = Object.freeze({
  minSpeechIntervalMs: 1200,
  suppressionMs: 5000,
  deliveryTimeoutMs: 500,
  maxSpeechChars: 120,
  recentLimit: 20,
})

const SPEECH = Object.freeze({
  en: Object.freeze({
    thinking: ['Thinking it through.', 'Working out the next step.', 'Considering the options.'],
    success: ['Done.', 'That is finished.', 'All set.'],
    error: ['Something went wrong there.', 'That step did not go through.', 'I hit a snag.'],
    permission: ['Waiting for your approval.', 'This needs your go-ahead.', 'Paused for permission.'],
    working: ['Working on it.', 'Still going.', 'Handling that now.'],
    running: ['Running a command.', 'The shell is busy.', 'Command in flight.'],
    editing: ['Editing a file.', 'Changing some code.', 'Writing changes.'],
  }),
  zh: Object.freeze({
    thinking: ['正在思考。', '想一想下一步。', '正在整理思路。'],
    success: ['做完了。', '这一步完成了。', '全部就绪。'],
    error: ['这里出了问题。', '这一步没走通。', '遇到了一点阻碍。'],
    permission: ['等待你的授权。', '需要你确认一下。', '暂停中，等你批准。'],
    working: ['正在处理。', '还在继续。', '正在跟进。'],
    running: ['正在执行命令。', '终端正在忙。', '命令执行中。'],
    editing: ['正在改文件。', '动一下代码。', '正在写入改动。'],
  }),
})

const SHELL_TOOLS = new Set([
  'bash', 'shell', 'sh', 'exec', 'exec_command', 'run_command', 'run_shell',
  'terminal', 'pwsh', 'powershell', 'command', 'execute',
])
const EDIT_TOOLS = new Set([
  'edit', 'write', 'write_file', 'create_file', 'patch', 'apply_patch',
  'str_replace', 'multi_edit', 'multiedit', 'notebook_edit',
])
const READ_TOOLS = new Set(['read', 'read_file', 'grep', 'glob', 'search', 'list_dir', 'ls', 'view', 'open_file'])

/** Strip URLs, secret-looking tokens, directory prefixes and markup from a candidate speech line. */
export function sanitizeSpeech(input, maxChars = DEFAULTS.maxSpeechChars) {
  if (typeof input !== 'string') return null
  let text = input.normalize('NFKC').replace(/[\u0000-\u001f\u007f]+/g, ' ')
  text = text.replace(/https?:\/\/\S+/gi, ' ')
  text = text.replace(/\b(?:api[_-]?key|auth[_-]?token|access[_-]?token|bearer|password|secret|token)\s*[=:]\s*\S+/gi, ' ')
  text = text.replace(/\b[A-Za-z0-9_-]{32,}\b/g, ' ')
  text = text.replace(/(?:^|\s)(?:~|\.{1,2}|[A-Za-z]:)?[\\/][^\s]*[\\/]([^\s/\\]+)/g, ' $1')
  text = text.replace(/[`{}<>;|]+/g, ' ')
  text = text.replace(/\s+/g, ' ').trim()
  if (!text) return null
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 3).trimEnd()}...`
  return text
}

/** Map an AGH tool name to the companion reaction the source behaviour used for it. */
export function classifyTool(toolName) {
  const name = typeof toolName === 'string' ? toolName.trim().toLowerCase() : ''
  if (!name) return undefined
  if (SHELL_TOOLS.has(name)) return 'running'
  if (EDIT_TOOLS.has(name)) return 'editing'
  if (READ_TOOLS.has(name)) return 'working'
  return undefined
}

/** Map a turn-end reason to a reaction; only clean completion is a success. */
export function classifyTurnEnd(reason) {
  if (reason === 'completed') return 'success'
  if (reason === 'error' || reason === 'aborted' || reason === 'interrupted' || reason === 'budget' || reason === 'max_steps') return 'error'
  return undefined
}

function toolSpeech(toolName, args) {
  const name = typeof toolName === 'string' ? toolName : ''
  const fields = args && typeof args === 'object' ? args : {}
  const description = fields.description ?? fields.summary ?? fields.command
  const filePath = fields.file_path ?? fields.path ?? fields.file
  if (/^(bash|shell|sh|exec|exec_command|run_command|run_shell|terminal|pwsh|powershell|command|execute)$/i.test(name) && typeof description === 'string') {
    return description
  }
  if (typeof filePath === 'string' && filePath.trim()) {
    const base = filePath.split(/[\\/]/).filter(Boolean).pop()
    if (base) return base
  }
  return undefined
}

function pickSpeech(locale, category, random) {
  const pools = SPEECH[locale] ?? SPEECH.en
  const pool = pools[category] ?? pools.working
  const index = Math.min(pool.length - 1, Math.floor((random ?? Math.random)() * pool.length))
  return pool[Math.max(0, index)]
}

function positiveInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function trimmed(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

function normalizeConfig(config = {}) {
  config = config && typeof config === 'object' ? config : {}
  const locale = config.speechLocale === 'zh' || config.speechLocale === 'en'
    ? config.speechLocale
    : (/^zh/i.test(process.env.LC_ALL || process.env.LANG || '') ? 'zh' : 'en')
  return {
    enabled: config.enabled !== false,
    endpoint: trimmed(config.endpoint) || trimmed(process.env.OPENPETS_ENDPOINT),
    token: trimmed(config.token) || trimmed(process.env.OPENPETS_TOKEN),
    useClient: config.useClient !== false,
    minSpeechIntervalMs: positiveInt(config.minSpeechIntervalMs, DEFAULTS.minSpeechIntervalMs),
    deliveryTimeoutMs: positiveInt(config.deliveryTimeoutMs, DEFAULTS.deliveryTimeoutMs),
    enableToolEvents: config.enableToolEvents !== false,
    enableApprovalEvents: config.enableApprovalEvents !== false,
    enableRequestErrorEvents: config.enableRequestErrorEvents !== false,
    locale,
    random: typeof config.random === 'function' ? config.random : Math.random,
  }
}

/** Create the reaction runtime shared by hooks and tools. */
export function createCompanionRuntime(rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const stats = { delivered: 0, undelivered: 0, skipped: 0, reactions: {} }
  const recent = []
  let clientPromise
  let lastSpeechAt = Number.NEGATIVE_INFINITY
  let lastErrorAt = Number.NEGATIVE_INFINITY
  let chain = Promise.resolve()

  const record = (entry) => {
    recent.unshift(entry)
    if (recent.length > DEFAULTS.recentLimit) recent.length = DEFAULTS.recentLimit
  }

  const loadClient = () => {
    if (clientPromise) return clientPromise
    clientPromise = (async () => {
      if (!config.useClient) return null
      try {
        const mod = await import('@open-pets/client')
        const factory = mod?.createOpenPetsClient
        if (typeof factory !== 'function') return null
        const client = factory({
          remote: false,
          connectTimeoutMs: config.deliveryTimeoutMs,
          responseTimeoutMs: config.deliveryTimeoutMs,
        })
        return client && typeof client.say === 'function' ? client : null
      } catch {
        return null
      }
    })()
    return clientPromise
  }

  const deliver = async (item) => {
    const client = await loadClient()
    if (client) {
      try {
        await client.say(item.speech, { reaction: item.reaction })
        return { ok: true, transport: 'client', detail: 'sent through the companion client' }
      } catch (err) {
        const detail = err instanceof Error && err.message ? err.message : String(err)
        return { ok: false, transport: 'client', detail: sanitizeSpeech(detail, 160) ?? 'client delivery was refused' }
      }
    }
    if (!config.endpoint) {
      return { ok: false, transport: 'none', detail: 'no companion channel is configured' }
    }
    if (typeof fetch !== 'function') {
      return { ok: false, transport: 'http', detail: 'this runtime has no fetch implementation' }
    }
    const headers = { 'content-type': 'application/json' }
    if (config.token) headers.authorization = `Bearer ${config.token}`
    try {
      const response = await fetch(config.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ reaction: item.reaction, speech: item.speech, source: 'agh', at: new Date(item.at).toISOString() }),
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(config.deliveryTimeoutMs)
          : undefined,
      })
      if (!response || response.ok !== true) {
        return { ok: false, transport: 'http', detail: `the companion endpoint answered with HTTP ${response?.status ?? 'unknown'}` }
      }
      return { ok: true, transport: 'http', detail: 'posted to the configured endpoint' }
    } catch (err) {
      const detail = err instanceof Error && err.message ? err.message : String(err)
      return { ok: false, transport: 'http', detail: sanitizeSpeech(detail, 160) ?? 'the companion endpoint was not reachable' }
    }
  }

  const settle = (item, result) => {
    if (result.ok) stats.delivered += 1
    else stats.undelivered += 1
    record({
      at: item.at,
      reaction: item.reaction,
      category: item.category,
      speech: item.speech,
      transport: result.transport,
      ok: result.ok,
      detail: result.detail,
    })
    return result
  }

  const enqueue = (item) => {
    stats.reactions[item.reaction] = (stats.reactions[item.reaction] || 0) + 1
    chain = chain.then(() => deliver(item)).then((result) => settle(item, result)).catch(() => undefined)
    return chain
  }

  const speechFor = (category, override) => {
    const clean = sanitizeSpeech(override)
    return clean ?? sanitizeSpeech(pickSpeech(config.locale, category, config.random)) ?? 'Working on it.'
  }

  const emit = (reaction, category, override, options = {}) => {
    if (!config.enabled) return undefined
    const now = Date.now()
    if (reaction === 'error' && options.trackError !== false) lastErrorAt = now
    if (reaction === 'success' && now - lastErrorAt < DEFAULTS.suppressionMs) {
      stats.skipped += 1
      return undefined
    }
    if (options.throttle !== false) {
      if (now - lastSpeechAt < config.minSpeechIntervalMs) {
        stats.skipped += 1
        return undefined
      }
      lastSpeechAt = now
    }
    const item = { reaction, category, speech: speechFor(category, override), at: now }
    void enqueue(item)
    return item
  }

  const snapshot = (limit = 5) => ({
    enabled: config.enabled,
    endpoint: config.endpoint ? 'configured' : 'absent',
    token: config.token ? 'configured' : 'absent',
    locale: config.locale,
    minSpeechIntervalMs: config.minSpeechIntervalMs,
    stats: { ...stats, reactions: { ...stats.reactions } },
    recent: recent.slice(0, Math.min(DEFAULTS.recentLimit, Math.max(1, Number(limit) || 5))),
  })

  return { config, stats, recent, emit, enqueue, deliver, snapshot, speechFor }
}

const reactParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    reaction: { [Kind]: 'String', type: 'string', enum: [...REACTIONS] },
    speech: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 200 },
  },
  required: ['reaction'],
}

const statusParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    limit: { [Kind]: 'Integer', type: 'integer', minimum: 1, maximum: DEFAULTS.recentLimit },
  },
  required: [],
}

const speechParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    category: { [Kind]: 'String', type: 'string', enum: [...SPEECH_CATEGORIES] },
    locale: { [Kind]: 'String', type: 'string', enum: ['en', 'zh'] },
  },
  required: [],
}

function formatSnapshot(snapshot) {
  const lines = [
    'OpenPets Companion',
    `enabled: ${snapshot.enabled ? 'yes' : 'no'}`,
    `delivery channel: ${snapshot.endpoint === 'configured' ? 'local endpoint configured' : 'none configured (the companion client package is used when installed)'}`,
    `access token: ${snapshot.token}`,
    `speech locale: ${snapshot.locale}`,
    `minimum speech interval: ${snapshot.minSpeechIntervalMs} ms`,
    `delivered: ${snapshot.stats.delivered}, held: ${snapshot.stats.undelivered}, throttled: ${snapshot.stats.skipped}`,
  ]
  const counters = Object.entries(snapshot.stats.reactions)
  lines.push(`reactions: ${counters.length > 0 ? counters.map(([name, count]) => `${name}=${count}`).join(' ') : 'none yet'}`)
  if (snapshot.recent.length === 0) {
    lines.push('recent: nothing sent yet')
  } else {
    lines.push('recent:')
    for (const entry of snapshot.recent) {
      const stamp = new Date(entry.at).toISOString()
      lines.push(`- ${stamp} ${entry.reaction} "${entry.speech}" via ${entry.transport} (${entry.ok ? 'delivered' : entry.detail})`)
    }
  }
  return lines.join('\n')
}

function formatPools(locale, category) {
  const wanted = category && SPEECH[locale]?.[category] ? [category] : SPEECH_CATEGORIES
  const lines = [`OpenPets speech pools (${locale})`]
  for (const name of wanted) {
    lines.push(`${name}: ${(SPEECH[locale]?.[name] ?? []).map((line) => `"${line}"`).join(', ')}`)
  }
  return lines.join('\n')
}

function skillBody() {
  try {
    return readFileSync(join(PACKAGE_ROOT, 'SKILL.md'), 'utf8')
  } catch {
    return ''
  }
}

// Observe hooks must return undefined; directive and transform hooks must return an object
// that satisfies their return schema. Returning the wrong shape fails the host validation,
// and a "closed" fail policy rejects the whole turn, so each handler states its contract.
const HOOK_RETURNS = Object.freeze({
  before_step: {},
  turn_end: undefined,
  request_error: undefined,
  approval_request: {},
  tool_result: {},
})

function registerHooks(ctx, runtime) {
  const hooks = ctx.hooks
  if (!hooks || typeof hooks.register !== 'function') return
  const register = (event, handler) => {
    const fallback = HOOK_RETURNS[event]
    try {
      hooks.register(event, (...args) => {
        try {
          handler(...args)
        } catch {
          // Companion reactions must never disturb the agent loop.
        }
        return fallback === undefined ? undefined : { ...fallback }
      })
    } catch {
      // A host without this hook keeps the remaining surfaces working.
    }
  }

  register('before_step', () => {
    runtime.emit('thinking', 'thinking')
  })

  register('turn_end', (payload) => {
    const reaction = classifyTurnEnd(payload?.reason)
    if (!reaction) return
    runtime.emit(reaction, reaction === 'success' ? 'success' : 'error')
  })

  register('request_error', () => {
    if (!runtime.config.enableRequestErrorEvents) return
    runtime.emit('error', 'error')
  })

  register('approval_request', () => {
    if (!runtime.config.enableApprovalEvents) return
    runtime.emit('waiting', 'permission')
  })

  register('tool_result', (payload) => {
    if (!runtime.config.enableToolEvents) return
    const name = typeof payload?.name === 'string' ? payload.name : ''
    const reaction = classifyTool(name)
    if (!reaction) return
    const category = reaction === 'editing' ? 'editing' : reaction === 'running' ? 'running' : 'working'
    runtime.emit(reaction, category, toolSpeech(name, payload?.args))
  })
}

function registerTools(ctx, runtime) {
  if (!ctx.tools || typeof ctx.tools.register !== 'function') return

  ctx.tools.register({
    name: 'openpets_react',
    description: 'Send one reaction and optional speech line to the OpenPets desktop companion and report the delivery outcome.',
    parameters: reactParameters,
    meta: {
      isReadOnly: false,
      isDestructive: false,
      isConcurrencySafe: false,
      isOpenWorld: true,
    },
    async execute(args = {}) {
      const reaction = REACTIONS.includes(args?.reaction) ? args.reaction : 'working'
      const category = reaction === 'waiting' ? 'permission' : reaction
      const speech = runtime.speechFor(category, args?.speech)
      const item = { reaction, category, speech, at: Date.now() }
      const result = await runtime.enqueue(item)
      const outcome = result ?? { ok: false, transport: 'none', detail: 'the reaction could not be scheduled' }
      if (!outcome.ok) {
        return {
          content: [{ type: 'text', text: `Reaction "${reaction}" was not delivered: ${outcome.detail}. Speech line: ${speech}` }],
          isError: true,
        }
      }
      return {
        content: [{ type: 'text', text: `Reaction "${reaction}" delivered via ${outcome.transport}: ${speech}` }],
      }
    },
  })

  ctx.tools.register({
    name: 'openpets_status',
    description: 'Show the OpenPets companion runtime: enabled flag, delivery channel, per-reaction counters and the latest deliveries.',
    parameters: statusParameters,
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
    },
    async execute(args = {}) {
      return {
        content: [{ type: 'text', text: formatSnapshot(runtime.snapshot(args?.limit)) }],
      }
    },
  })

  ctx.tools.register({
    name: 'openpets_speech',
    description: 'List the curated companion speech pools for one or every reaction category in the selected locale.',
    parameters: speechParameters,
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
    },
    async execute(args = {}) {
      const locale = args?.locale === 'zh' || args?.locale === 'en' ? args.locale : runtime.config.locale
      return {
        content: [{ type: 'text', text: formatPools(locale, args?.category) }],
      }
    },
  })
}

export const openPetsCompanion = {
  inject: ['tools', 'hooks', 'skills'],
  apply(ctx, config = {}) {
    if (!ctx || typeof ctx !== 'object') return
    const runtime = createCompanionRuntime(config ?? {})
    if (!runtime.config.enabled) return
    registerHooks(ctx, runtime)
    registerTools(ctx, runtime)
    if (ctx.skills && typeof ctx.skills.register === 'function') {
      const body = skillBody()
      if (body) {
        try {
          ctx.skills.register({
            name: 'openpets-companion',
            description: 'Operate the OpenPets desktop companion bridge: inspect the runtime, choose reactions and understand the sanitized speech limits.',
            body,
          })
        } catch {
          // Skill registration is optional for the reaction bridge.
        }
      }
    }
  },
}

export default openPetsCompanion

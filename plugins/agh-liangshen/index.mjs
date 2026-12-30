/**
 * agh-liangshen — 梁神模式（Anchored Standard）的 Agnes 社区插件移植。
 *
 * 上游是宿主预设：它把「最小人格 + 派发规则 + 工具分页 + 事实台账 + 工作上下文」
 * 注入宿主提示，并配一个客户端拨杆与设置卡。宿主侧的提示装配钩子、执行流变体
 * （ptc / native 的线格式折叠）、工具分页与 Agent Teams 自动启动在本宿主上没有对应
 * 接口，因此本插件不做等价伪装，而是把上游那些**已经具备独立确定性逻辑**的部分
 * 落成真实工具：
 *
 *   - 事实台账（fact ledger）→ liangshen_fact_register / liangshen_fact_list：
 *     单行事实（≤160 字符、最多 12 条、按 tag 或原文撤销）按会话落盘，并在
 *     liangshen_working_context 里渲染成上游那条 “key facts: …” 行。
 *   - 工作上下文（working context）→ liangshen_working_context：把事实行与当前预设
 *     开关（presentation / dispatcher / planApprovalGate）压成一行。
 *   - R5 派发简报 → liangshen_dispatch_brief：按上游 R5「紧凑增量简报」的六个槽位
 *     （goal / source pointers / boundary / constraints / acceptance / evidence）
 *     生成可直接下发的简报，并如实指出缺项。
 *   - 预设开关（设置卡）→ liangshen_settings：presentation、dispatcher、
 *     autoPlanEntry、planApprovalGate、pagedToolPatterns、idleReclaimSteps 等读写。
 *   - 纪律与派发规则原文（R0–R9、Standing Subagent Contract、Anti-Patterns）
 *     → liangshen-anchored-standard 技能正文。
 *
 * 所有状态都是 AGH_HOME 下的纯 JSON，可离线检查，不需要宿主改动。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

// ---------------------------------------------------------------------------
// TypeBox 参数 schema（宿主只接受携带 TypeBox.Kind 的 schema）
// ---------------------------------------------------------------------------

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const tString = (description) => ({ [Kind]: 'String', type: 'string', description })
const tNumberOf = (description) => ({ [Kind]: 'Number', type: 'number', description })
const tEnumOf = (values, description) => ({ [Kind]: 'String', type: 'string', enum: values, description })
const tObjectOf = (properties, description, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
  ...(description === undefined ? {} : { description }),
})
const optionalOf = (schema) => ({ ...schema, [Optional]: 'Optional' })

// ---------------------------------------------------------------------------
// 与上游一致的常量
// ---------------------------------------------------------------------------

export const MAX_FACT_CHARS = 160
export const MAX_FACTS = 12

/** 上游包默认的分页工具族；此处仅作为设置项的默认值展示。 */
export const DEFAULT_PAGED_TOOL_PATTERNS = Object.freeze([
  'mcp__*',
  'browser_*',
  'task_board_*',
  'team_*',
  'squad*',
  'ui_*',
  'ssh_*',
])

export const PRESENTATION_OPTIONS = Object.freeze(['ptc', 'native'])

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  announceToAgent: false,
  presentation: 'ptc',
  dispatcher: true,
  autoPlanEntry: true,
  planApprovalGate: true,
  idleReclaimSteps: 0,
  pagedToolPatterns: '',
})

const CONFIG_KEYS = Object.keys(DEFAULT_CONFIG)

// ---------------------------------------------------------------------------
// 存储：AGH_HOME/liangshen/{config.json,ledger/<session>.json}
// ---------------------------------------------------------------------------

export function dataRoot(env = process.env, homeDir = os.homedir()) {
  const explicit = typeof env?.AGH_LIANGSHEN_DATA_DIR === 'string' ? env.AGH_LIANGSHEN_DATA_DIR.trim() : ''
  if (explicit !== '') return path.resolve(explicit)
  const aghHome = typeof env?.AGH_HOME === 'string' ? env.AGH_HOME.trim() : ''
  if (aghHome !== '') return path.join(path.resolve(aghHome), 'liangshen')
  return path.join(homeDir, '.agh', 'liangshen')
}

export function sessionTag(sessionId) {
  return createHash('sha1').update(String(sessionId)).digest('hex').slice(0, 6)
}

function sessionFile(sessionId) {
  const safe = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'session'
  return `${safe}.json`
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
}

// ---------------------------------------------------------------------------
// 事实台账：纯函数，可直接单测
// ---------------------------------------------------------------------------

export function normalizeFact(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_FACT_CHARS)
}

/**
 * 上游语义：撤销字段优先；同文重复即为无操作；超过上限丢最旧的；tag 可选。
 */
export function applyFactEntry(facts, args, now = new Date().toISOString()) {
  const list = Array.isArray(facts) ? facts.map((entry) => ({ ...entry })) : []
  const revoke = typeof args?.revoke === 'string' ? args.revoke.trim() : ''
  if (revoke !== '') {
    return {
      facts: list.filter((entry) => entry.tag !== revoke && entry.text !== revoke),
      outcome: { kind: 'revoked', revoke },
    }
  }
  const text = normalizeFact(args?.fact)
  if (text === '') return { facts: list, outcome: { kind: 'invalid' } }
  if (list.some((entry) => entry.text === text)) return { facts: list, outcome: { kind: 'duplicate', text } }
  const tag = typeof args?.tag === 'string' && args.tag.trim() !== '' ? args.tag.trim() : undefined
  list.push(tag === undefined ? { text, pinnedAt: now } : { text, tag, pinnedAt: now })
  const dropped = list.length > MAX_FACTS ? list.splice(0, list.length - MAX_FACTS) : []
  return { facts: list, outcome: { kind: 'pinned', text, tag, dropped } }
}

export function renderLedgerField(facts) {
  if (!Array.isArray(facts) || facts.length === 0) return undefined
  const rendered = facts.map((entry) => (entry?.tag === undefined ? entry.text : `${entry.text} [${entry.tag}]`))
  return `key facts: ${rendered.join(' ; ')}`
}

export function renderWorkingContext(facts, config, extras = {}) {
  const parts = []
  const ledger = renderLedgerField(facts)
  if (ledger !== undefined) parts.push(ledger)
  else parts.push('key facts: (none pinned)')
  parts.push(`mode: ${config.enabled ? 'anchored' : 'off'} · presentation: ${config.presentation} · dispatcher: ${config.dispatcher ? 'on' : 'off'} · plan gate: ${config.planApprovalGate ? 'on' : 'off'}`)
  if (typeof extras.planState === 'string' && extras.planState !== '') parts.push(`plan: ${extras.planState}`)
  return parts.join(' · ')
}

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

export function sanitizeConfig(patch, base = DEFAULT_CONFIG) {
  const next = { ...base }
  if (patch === null || typeof patch !== 'object') return next
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled
  if (typeof patch.announceToAgent === 'boolean') next.announceToAgent = patch.announceToAgent
  if (typeof patch.presentation === 'string') {
    const value = patch.presentation === 'both' ? 'ptc' : patch.presentation
    if (PRESENTATION_OPTIONS.includes(value)) next.presentation = value
  }
  if (typeof patch.dispatcher === 'boolean') next.dispatcher = patch.dispatcher
  if (typeof patch.autoPlanEntry === 'boolean') next.autoPlanEntry = patch.autoPlanEntry
  if (typeof patch.planApprovalGate === 'boolean') next.planApprovalGate = patch.planApprovalGate
  if (Number.isInteger(patch.idleReclaimSteps) && patch.idleReclaimSteps >= 0) {
    next.idleReclaimSteps = patch.idleReclaimSteps
  }
  if (typeof patch.pagedToolPatterns === 'string') next.pagedToolPatterns = patch.pagedToolPatterns.trim()
  return next
}

export function effectivePagedToolPatterns(config) {
  if (typeof config?.pagedToolPatterns === 'string' && config.pagedToolPatterns.trim() !== '') {
    return config.pagedToolPatterns.split(',').map((item) => item.trim()).filter((item) => item !== '')
  }
  return [...DEFAULT_PAGED_TOOL_PATTERNS]
}

// ---------------------------------------------------------------------------
// 派发简报（上游 R5：紧凑增量简报）
// ---------------------------------------------------------------------------

export const BRIEF_SLOTS = Object.freeze([
  { key: 'goal', label: 'Goal', required: true, hint: '一句话说明这条简报要达成什么' },
  { key: 'sourcePointers', label: 'Source pointers', required: true, hint: '子 agent 必须读的文件、符号或命令' },
  { key: 'boundary', label: 'Boundary', required: true, hint: '允许改动的路径/模块；边界外一律不动' },
  { key: 'constraints', label: 'Constraints', required: false, hint: '只在本简报实际推翻常设限制时才写' },
  { key: 'acceptance', label: 'Acceptance', required: true, hint: '可验证的验收标准，逐条可判真假' },
  { key: 'evidence', label: 'Evidence', required: true, hint: '回报必须附带的证据形式' },
])

export function buildDispatchBrief(input) {
  const values = {}
  for (const slot of BRIEF_SLOTS) {
    const raw = input?.[slot.key]
    values[slot.key] = Array.isArray(raw)
      ? raw.map((item) => String(item).trim()).filter((item) => item !== '')
      : typeof raw === 'string' && raw.trim() !== ''
        ? raw.trim()
        : undefined
  }
  const missing = BRIEF_SLOTS.filter((slot) => slot.required && values[slot.key] === undefined).map((slot) => slot.label)
  const lines = ['[Delta brief]']
  for (const slot of BRIEF_SLOTS) {
    const value = values[slot.key]
    if (value === undefined) {
      if (slot.required) lines.push(`- ${slot.label}: <missing — ${slot.hint}>`)
      continue
    }
    if (Array.isArray(value)) {
      lines.push(`- ${slot.label}:`)
      for (const item of value) lines.push(`  - ${item}`)
    } else {
      lines.push(`- ${slot.label}: ${value}`)
    }
  }
  lines.push('- Report status: ready | hand_back | blocked | failed | dropped, plus the evidence above.')
  if (typeof input?.overrides === 'string' && input.overrides.trim() !== '') {
    lines.push(`- Standing-limit overrides: ${input.overrides.trim()}`)
  }
  return { text: lines.join('\n'), missing }
}

// ---------------------------------------------------------------------------
// 会话级台账存储
// ---------------------------------------------------------------------------

class LedgerStore {
  constructor(dir) {
    this.dir = dir
    this.cache = new Map()
    this.persistenceError = null
  }

  fileFor(sessionId) {
    return path.join(this.dir, 'ledger', sessionFile(sessionId))
  }

  facts(sessionId) {
    const key = String(sessionId)
    const cached = this.cache.get(key)
    if (cached !== undefined) return cached
    const stored = readJson(this.fileFor(key))
    const facts = Array.isArray(stored?.facts)
      ? stored.facts
          .filter((entry) => entry && typeof entry.text === 'string')
          .map((entry) => (typeof entry.tag === 'string' ? { text: entry.text, tag: entry.tag, pinnedAt: entry.pinnedAt } : { text: entry.text, pinnedAt: entry.pinnedAt }))
      : []
    this.cache.set(key, facts)
    return facts
  }

  save(sessionId, facts) {
    const key = String(sessionId)
    this.cache.set(key, facts)
    try {
      writeJson(this.fileFor(key), { version: 1, sessionTag: sessionTag(key), facts })
      this.persistenceError = null
      return true
    } catch (error) {
      // 落盘失败不吞掉：内存态仍然可用，工具结果里如实说明。
      this.persistenceError = error instanceof Error ? error.message : String(error)
      return false
    }
  }
}

function asRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined
}

/** 上游按调用上下文取会话；宿主字段名不一致时逐个回落，最终落到进程级会话。 */
export function sessionIdOf(exec) {
  const candidates = [exec?.sessionId, exec?.session?.id, exec?.context?.sessionId, exec?.sessionKey, asRecord(exec?.context)?.['sessionKey']]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return 'process'
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function textResult(text) {
  return { content: [{ type: 'text', text }] }
}

function errorResult(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

function createTools({ store, configStore }) {
  return [
    {
      name: 'liangshen_fact_register',
      description: [
        '把一条关键事实钉进本会话的工作上下文——就是每步渲染在最新消息旁的那一行。',
        `一条事实必须是单行（≤ ${MAX_FACT_CHARS} 字符），最多 ${MAX_FACTS} 条常驻，超出丢最旧的。同文再钉一次即为无操作；用 revoke 传 tag 或原文可整体撤销。`,
        '只在长会话里钉那些一旦丢掉就会做错事的锚点：硬性用户约束、已确认的架构决定、已经走不通的路径。',
        '钉住的事实是锚点而不是现状：它会被原样重播，所以主体已经变化的事实读起来和刚钉时一样新。据此规划前先复核主体；主体定稿后撤销该条，而不是留一条过期行。',
      ].join('\n'),
      parameters: tObjectOf(
        {
          fact: optionalOf(tString('要钉住的单行事实，例如「用户要求 TypeScript strict，不许 any」。撤销时省略。')),
          tag: optionalOf(tString('可选短标签，命名事实主题（例如 constraints、auth-decision），便于后续按标签撤销。')),
          revoke: optionalOf(tString('撤销该标签下的全部事实（或与之完全相同的原文）。设置后忽略 fact 字段。')),
        },
        '钉住或撤销一条会话事实。',
      ),
      meta: {
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      async execute(args, exec) {
        try {
          const sessionId = sessionIdOf(exec)
          const current = store.facts(sessionId)
          const { facts, outcome } = applyFactEntry(current, args ?? {})
          if (outcome.kind === 'invalid') {
            return errorResult('liangshen_fact_register 需要非空的 fact 来钉住，或非空的 revoke 标签/原文来撤销。')
          }
          const persisted = store.save(sessionId, facts)
          const persistNote = persisted ? '' : `（注意：本次写入未能落盘：${store.persistenceError ?? 'unknown error'}；内存中的台账在本进程内仍有效）`
          if (outcome.kind === 'revoked') {
            return textResult(`已记录撤销「${outcome.revoke}」：该标签下（或原文相同）的事实已从下一步的工作上下文中移除。${persistNote}`)
          }
          if (outcome.kind === 'duplicate') {
            return textResult(`该事实已在台账中，未重复钉住：「${outcome.text}」。${persistNote}`)
          }
          const tagged = outcome.tag === undefined ? '' : `（标签「${outcome.tag}」）`
          const dropped = outcome.dropped.length === 0 ? '' : ` 超出 ${MAX_FACTS} 条上限，最旧的 ${outcome.dropped.length} 条已移出台账。`
          return textResult(`已钉住${tagged}：「${outcome.text}」。它从下一步起常驻工作上下文那一行。${dropped}${persistNote}`)
        } catch (error) {
          return errorResult(`liangshen_fact_register 失败：${error instanceof Error ? error.message : String(error)}`)
        }
      },
    },
    {
      name: 'liangshen_fact_list',
      description: '按顺序列出本会话已钉住的事实（含标签与钉住时间），可按标签过滤。只读，不改变台账。',
      parameters: tObjectOf(
        {
          tag: optionalOf(tString('只列出该标签下的事实。')),
        },
        '读取本会话的事实台账。',
      ),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      async execute(args, exec) {
        try {
          const sessionId = sessionIdOf(exec)
          const tag = typeof args?.tag === 'string' && args.tag.trim() !== '' ? args.tag.trim() : undefined
          const facts = store.facts(sessionId).filter((entry) => tag === undefined || entry.tag === tag)
          if (facts.length === 0) {
            const scope = tag === undefined ? '' : `（标签「${tag}」下）`
            return textResult(`本会话${scope}没有钉住的事实。用 liangshen_fact_register 钉一条。`)
          }
          const rows = ['| # | tag | fact | pinnedAt |', '| --- | --- | --- | --- |']
          facts.forEach((entry, index) => {
            const pinnedAt = typeof entry.pinnedAt === 'string' ? entry.pinnedAt : '—'
            rows.push(`| ${index + 1} | ${entry.tag ?? '—'} | ${entry.text.replace(/\|/g, '\\|')} | ${pinnedAt} |`)
          })
          return textResult(`${facts.length} 条已钉住的事实：\n\n${rows.join('\n')}`)
        } catch (error) {
          return errorResult(`liangshen_fact_list 失败：${error instanceof Error ? error.message : String(error)}`)
        }
      },
    },
    {
      name: 'liangshen_working_context',
      description: [
        '渲染本会话的一行工作上下文：钉住的事实行，加上当前预设开关（模式、presentation、派发、计划门）。',
        '上游把这一行作为持久用户消息在变化时重播；本插件按需渲染成文本，内容一致：事实在前，开关在后。',
      ].join('\n'),
      parameters: tObjectOf({}, '渲染一行工作上下文。'),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      async execute(_args, exec) {
        try {
          const sessionId = sessionIdOf(exec)
          const facts = store.facts(sessionId)
          const config = configStore.read()
          const line = renderWorkingContext(facts, config)
          return textResult(`${line}\n\n（事实 ${facts.length}/${MAX_FACTS} 条；presentation=${config.presentation}；pagedToolPatterns=${effectivePagedToolPatterns(config).join(',')}）`)
        } catch (error) {
          return errorResult(`liangshen_working_context 失败：${error instanceof Error ? error.message : String(error)}`)
        }
      },
    },
    {
      name: 'liangshen_dispatch_brief',
      description: [
        '按梁神模式的 R5「紧凑增量简报」生成一份可直接下发给子 agent 的简报。',
        '六个槽位：goal、source pointers、boundary、constraints、acceptance、evidence。常设限制不重复抄写，只有本任务确实推翻某条常设限制时才写进 constraints/overrides。',
        '缺必填槽位时简报照样生成，并在正文与返回提示里点名缺什么——不要靠猜补齐。',
      ].join('\n'),
      parameters: tObjectOf(
        {
          goal: tString('这条简报要达成的一句话目标。'),
          boundary: tString('允许改动的路径/模块边界，边界外一律不动。'),
          acceptance: tString('可逐条判真假的验收标准。'),
          evidence: tString('回报必须附带的证据形式。'),
          sourcePointers: optionalOf(tString('子 agent 必须读的文件、符号或命令，用换行或数组分隔。')),
          constraints: optionalOf(tString('只在本简报实际推翻常设限制时才写。')),
          overrides: optionalOf(tString('被本简报覆盖的常设限制原文，便于子 agent 分清覆盖与抄写失误。')),
        },
        '生成 R5 派发简报。',
        ['goal', 'boundary', 'acceptance', 'evidence'],
      ),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      async execute(args) {
        try {
          const { text, missing } = buildDispatchBrief(args ?? {})
          const note = missing.length === 0 ? '\n\n（六个槽位齐备，可直接下发。）' : `\n\n（缺必填槽位：${missing.join('、')}——补齐后再下发。）`
          return textResult(`${text}${note}`)
        } catch (error) {
          return errorResult(`liangshen_dispatch_brief 失败：${error instanceof Error ? error.message : String(error)}`)
        }
      },
    },
    {
      name: 'liangshen_settings',
      description: [
        '读取或修改梁神模式的预设开关：enabled、announceToAgent、presentation（ptc/native）、dispatcher、autoPlanEntry、planApprovalGate、idleReclaimSteps、pagedToolPatterns。',
        '这是上游设置卡的等价物；配置写在 AGH_HOME/liangshen/config.json，重启后仍在。',
        '注意：presentation 与 pagedToolPatterns 在本宿主只作为工作方式声明被记录与展示——本宿主不折叠工具线格式、也不分页工具，因此它们不改变宿主行为。',
      ].join('\n'),
      parameters: tObjectOf(
        {
          action: tEnumOf(['get', 'set'], 'get 只读取当前配置；set 按给定字段更新并返回更新后的完整配置。'),
          enabled: optionalOf({ [Kind]: 'Boolean', type: 'boolean', description: '是否启用梁神模式。' }),
          announceToAgent: optionalOf({ [Kind]: 'Boolean', type: 'boolean', description: '是否把锚定纪律摘要作为公告段暴露给模型。' }),
          presentation: optionalOf(tEnumOf([...PRESENTATION_OPTIONS, 'both'], '工具呈现方式；旧值 both 归一化为 ptc。')),
          dispatcher: optionalOf({ [Kind]: 'Boolean', type: 'boolean', description: '是否启用派发纪律（R0–R9）。' }),
          autoPlanEntry: optionalOf({ [Kind]: 'Boolean', type: 'boolean', description: '是否在长任务入口自动进入计划。' }),
          planApprovalGate: optionalOf({ [Kind]: 'Boolean', type: 'boolean', description: '是否要求计划获批后才执行。' }),
          idleReclaimSteps: optionalOf(tNumberOf('空闲回收步数下限，0 表示不回收。')),
          pagedToolPatterns: optionalOf(tString('分页工具族匹配串（逗号分隔）；留空用上游默认族。')),
        },
        '读取或修改梁神模式配置。',
        ['action'],
      ),
      meta: {
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: false,
        isOpenWorld: false,
      },
      async execute(args) {
        try {
          const action = typeof args?.action === 'string' ? args.action : 'get'
          if (action === 'get') {
            const config = configStore.read()
            return textResult(`当前梁神模式配置：\n\n\`\`\`json\n${JSON.stringify({ ...config, effectivePagedToolPatterns: effectivePagedToolPatterns(config) }, null, 2)}\n\`\`\``)
          }
          const { value, persisted, error } = configStore.write(args ?? {})
          const note = persisted ? '' : `\n\n（注意：配置未能落盘：${error ?? 'unknown error'}；本进程内仍生效）`
          return textResult(`已更新。当前配置：\n\n\`\`\`json\n${JSON.stringify({ ...value, effectivePagedToolPatterns: effectivePagedToolPatterns(value) }, null, 2)}\n\`\`\`${note}`)
        } catch (err) {
          return errorResult(`liangshen_settings 失败：${err instanceof Error ? err.message : String(err)}`)
        }
      },
    },
  ]
}

function createConfigStore(dir) {
  let cached
  return {
    file: path.join(dir, 'config.json'),
    read() {
      if (cached !== undefined) return cached
      cached = sanitizeConfig(readJson(path.join(dir, 'config.json')) ?? {}, DEFAULT_CONFIG)
      return cached
    },
    write(patch) {
      const previous = this.read()
      const value = sanitizeConfig(patch, previous)
      cached = value
      try {
        writeJson(path.join(dir, 'config.json'), value)
        return { value, persisted: true }
      } catch (error) {
        return { value, persisted: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}

// ---------------------------------------------------------------------------
// 技能正文：纪律摘要 + 上游派发规则原文（R0–R9、Standing Subagent Contract…）
// ---------------------------------------------------------------------------

export function skillBody() {
  const intro = fs.readFileSync(path.join(here, 'SKILL.md'), 'utf8').trim()
  let rules = ''
  try {
    rules = fs.readFileSync(path.join(here, 'dispatcher-rules.txt'), 'utf8').trim()
  } catch {
    rules = ''
  }
  return rules === '' ? intro : `${intro}\n\n---\n\n${rules}`
}

export const SKILL_DESCRIPTION =
  '梁神模式（Anchored Standard）的锚定工作纪律与 R0–R9 派发规则原文。当用户提到梁神模式、锚定模式、anchored standard，或要求按派发规则拆解长任务、写紧凑派发简报、维护关键事实台账时使用。'

// ---------------------------------------------------------------------------
// 插件入口
// ---------------------------------------------------------------------------

export const name = 'liangshen'

export const inject = ['tools', 'skills', 'projections']

export function apply(ctx, config) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.tools?.register !== 'function') {
    throw new Error('liangshen requires the tools surface')
  }

  const dir = dataRoot()
  const store = new LedgerStore(dir)
  const configStore = createConfigStore(dir)

  // 宿主传入的插件配置作为初始值（不改写用户已落盘的设置）。
  if (config !== null && typeof config === 'object' && Object.keys(config).length > 0) {
    const stored = readJson(path.join(dir, 'config.json'))
    if (stored === undefined) {
      try {
        writeJson(path.join(dir, 'config.json'), sanitizeConfig(config, DEFAULT_CONFIG))
      } catch {
        // 落盘失败时保持内存默认值，工具结果会如实说明写入状态。
      }
    }
  }

  const disposers = []
  try {
    for (const tool of createTools({ store, configStore })) {
      disposers.push(ctx.tools.register(tool))
    }
    disposers.push(
      ctx.skills.register({
        name: 'liangshen-anchored-standard',
        description: SKILL_DESCRIPTION,
        body: skillBody(),
      }),
    )
  } catch (error) {
    for (const dispose of disposers.reverse()) {
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        // 清理失败不得掩盖原始错误。
      }
    }
    throw error
  }

  // 工作上下文投影：宿主读取时给出当前事实摘要，失败不影响工具面。
  if (typeof ctx.projections?.register === 'function') {
    try {
      ctx.projections.register({
        name: 'liangshenWorkingContext',
        inputEventTypes: ['tool/call'],
        maxStateBytes: 32768,
        read(state) {
          const sessionId = typeof state?.sessionId === 'string' && state.sessionId !== '' ? state.sessionId : 'process'
          const facts = store.facts(sessionId)
          const values = configStore.read()
          return {
            enabled: values.enabled,
            presentation: values.presentation,
            dispatcher: values.dispatcher,
            planApprovalGate: values.planApprovalGate,
            factCount: facts.length,
            facts: facts.map((entry) => (entry.tag === undefined ? entry.text : `${entry.text} [${entry.tag}]`)),
            contextLine: renderWorkingContext(facts, values),
          }
        },
      })
    } catch (error) {
      ctx.logger?.warn?.(`liangshen: working-context projection unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

export const main = { name, inject, apply }

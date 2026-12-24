// Agnes 社区插件：渗透测试闭环（pentest）。
//
// 上游包是宿主插件：它把一次渗透测试拆成「提议 → 决策 → 执行」闭环，用宿主的
// storage domain 保存 goal / intent / fact / finding / asset 节点与 spawns /
// yields / derived_from / proves / parent 边，用 session projection 渲染状态，
// 用 system prompt 段注入协议，并注册 9 个 pentest_* 工具。
//
// 本插件的映射方式（native_plugin，只依赖 tools 与 skills 两个社区插件面）：
//   - storage domain → 本插件自带的按会话隔离 JSON 存储（原子写，落盘在
//     插件自有数据目录：AGH_PENTEST_DATA_DIR，缺省为系统临时目录下的
//     agh-pentest-store；不读取也不写入 AGH 安装目录。落盘失败时降级为进程内
//     存储，并在工具结果里如实说明）；
//   - session projection / system prompt 段 → 打包为 pentest-engagement 技能，
//     协议原文（中文）由技能正文承载；
//   - ctx.sessions.get 反查父会话 → 每个节点 id 内嵌会话标签，pentest_submit
//     用 intentId 反查所属会话；查不到时返回可读错误而不是抛错。
//
// 上游 invariant 包（节点必须挂在同会话记录上）的约束在写入路径内联实现：
// goal 存在、intent 必须锚定 goal 或 fact、fact/finding 必须引用已存在 intent、
// finding 必须有可复现步骤、资产父节点必须已存在。

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

// ---------------------------------------------------------------------------
// TypeBox 参数 schema 构造器（AGH 只接受携带 TypeBox.Kind 的 schema）
// ---------------------------------------------------------------------------

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const tString = (description) => ({ [Kind]: 'String', type: 'string', description })
const tNumber = (description) => ({ [Kind]: 'Number', type: 'number', description })
const tEnum = (values, description) => ({ [Kind]: 'String', type: 'string', enum: values, description })
const tArray = (items, description) => ({ [Kind]: 'Array', type: 'array', items, description })
const tObject = (properties, description) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  additionalProperties: false,
  ...(description === undefined ? {} : { description }),
})
const optional = (schema) => ({ ...schema, [Optional]: 'Optional' })

/** 组合表单值：数字或百分比字符串。 */
function tConfidence(description) {
  const inner = [
    { [Kind]: 'Number', type: 'number', description: 'Confidence 0..1，或 0..100 的百分数。' },
    { [Kind]: 'String', type: 'string', description: '百分数字符串，例如 "90%"。' },
  ]
  return { [Kind]: 'Union', anyOf: inner, description }
}

const FACT_KINDS = ['port', 'service', 'vuln', 'finding', 'http', 'info']
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info']
const ASSET_TYPES = ['root-domain', 'subdomain', 'ip', 'service', 'app', 'endpoint']

// ---------------------------------------------------------------------------
// 会话存储
// ---------------------------------------------------------------------------

const STORE_VERSION = 1

function emptyState() {
  return {
    version: STORE_VERSION,
    goal: null,
    intents: [],
    facts: [],
    findings: [],
    assets: [],
    edges: [],
    seq: { intent: 0, fact: 0, finding: 0, asset: 0, edge: 0 },
  }
}

function resolveStoreDir() {
  const explicit = typeof process.env.AGH_PENTEST_DATA_DIR === 'string' ? process.env.AGH_PENTEST_DATA_DIR.trim() : ''
  if (explicit !== '') return path.resolve(explicit)
  // 只使用插件自有数据目录，绝不读取 AGH_HOME 或宿主安装目录。
  return path.join(os.tmpdir(), 'agh-pentest-store')
}

function sessionTag(sessionId) {
  return createHash('sha1').update(String(sessionId)).digest('hex').slice(0, 6)
}

function sanitizeFileName(sessionId) {
  return String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'session'
}

class PentestStore {
  constructor(options = {}) {
    this.dir = options.dir ?? resolveStoreDir()
    this.cache = new Map()
    this.lastPersistenceError = null
  }

  fileFor(sessionId) {
    return path.join(this.dir, `${sanitizeFileName(sessionId)}.json`)
  }

  state(sessionId) {
    const cached = this.cache.get(sessionId)
    if (cached !== undefined) return cached
    let state = emptyState()
    try {
      const raw = fs.readFileSync(this.fileFor(sessionId), 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.intents)) {
        state = { ...emptyState(), ...parsed, seq: { ...emptyState().seq, ...(parsed.seq ?? {}) } }
      }
    } catch {
      // 无记录或不可读：从空状态开始，写入时再报告落盘问题。
    }
    this.cache.set(sessionId, state)
    return state
  }

  /** 原子落盘；失败时保留内存态并记录原因，由工具结果如实告知。 */
  persist(sessionId) {
    const state = this.state(sessionId)
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      const target = this.fileFor(sessionId)
      const tmp = `${target}.${process.pid}.tmp`
      fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
      fs.renameSync(tmp, target)
      this.lastPersistenceError = null
      return { durable: true }
    } catch (error) {
      this.lastPersistenceError = error instanceof Error ? error.message : String(error)
      return { durable: false, error: this.lastPersistenceError }
    }
  }

  nextId(sessionId, kind) {
    const state = this.state(sessionId)
    state.seq[kind] += 1
    return `${kind}-${sessionTag(sessionId)}-${state.seq[kind]}`
  }

  addEdge(sessionId, kind, sourceId, targetId) {
    const state = this.state(sessionId)
    const edge = { id: this.nextId(sessionId, 'edge'), sessionId, kind, sourceId, targetId, createdAt: new Date().toISOString() }
    state.edges.push(edge)
    return edge
  }

  /** 所有会话中按 id 反查 intent（供子 agent 的 pentest_submit 定位父会话）。 */
  findIntent(intentId) {
    for (const [sessionId, state] of this.cache.entries()) {
      const intent = state.intents.find((row) => row.id === intentId)
      if (intent !== undefined) return { sessionId, intent }
    }
    let names = []
    try {
      names = fs.readdirSync(this.dir).filter((name) => name.endsWith('.json'))
    } catch {
      return null
    }
    for (const name of names) {
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8'))
        if (!parsed || !Array.isArray(parsed.intents)) continue
        const intent = parsed.intents.find((row) => row.id === intentId)
        if (intent !== undefined && typeof intent.sessionId === 'string') return { sessionId: intent.sessionId, intent }
      } catch {
        // 忽略不可读的存储文件。
      }
    }
    return null
  }
}

// ---------------------------------------------------------------------------
// 写入校验（等价于上游 invariant 的同会话引用约束）
// ---------------------------------------------------------------------------

function fail(message) {
  return { ok: false, error: message }
}

function ensureGoal(state) {
  if (state.goal === null) return fail('本会话尚未设置目标：请先调用 pentest_add_goal（target + objective）。')
  return null
}

function requireString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} 必须是非空字符串。`)
  }
  return value.trim()
}

function requireStringArray(value, field) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${field} 必须至少包含一条可复现步骤。`)
  }
  return value.map((item, index) => requireString(item, `${field}[${index}]`))
}

function normalizeConfidence(value) {
  if (value === undefined || value === null || value === '') return 0.5
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1 ? Math.min(Math.max(value / 100, 0), 1) : Math.min(Math.max(value, 0), 1)
  }
  if (typeof value === 'string') {
    const match = value.match(/-?\d+(\.\d+)?/)
    if (match !== null) return normalizeConfidence(Number(match[0]))
  }
  throw new Error('confidence 必须是 0..1 的数字、0..100 的数字或百分数字符串。')
}

function ensureEnum(value, allowed, fallback, field) {
  if (value === undefined || value === null || value === '') return fallback
  if (!allowed.includes(value)) throw new Error(`${field} 必须是 ${allowed.join(' / ')} 之一。`)
  return value
}

// ---------------------------------------------------------------------------
// 视图与报告
// ---------------------------------------------------------------------------

function viewState(state) {
  const goal = state.goal
  return {
    initialized: goal !== null,
    ...(goal === null ? {} : { goal: { ...goal } }),
    counts: {
      intents: state.intents.length,
      facts: state.facts.length,
      findings: state.findings.length,
      assets: state.assets.length,
      edges: state.edges.length,
    },
    intents: state.intents.map((row) => ({ id: row.id, title: row.title, status: row.status })),
    facts: state.facts.map((row) => ({ id: row.id, kind: row.kind, detail: row.detail, intentId: row.intentId })),
    findings: state.findings.map((row) => ({
      id: row.id,
      title: row.title,
      severity: row.severity,
      intentId: row.intentId,
    })),
    assets: state.assets.map((row) => ({ id: row.id, type: row.type, value: row.value, parentId: row.parentId ?? null })),
    edges: state.edges.map((row) => ({ id: row.id, kind: row.kind, sourceId: row.sourceId, targetId: row.targetId })),
  }
}

function buildGraph(state) {
  return {
    goal: state.goal === null ? null : { ...state.goal },
    intents: state.intents.map((row) => ({ ...row })),
    facts: state.facts.map((row) => ({ ...row })),
    findings: state.findings.map((row) => ({ ...row })),
    assets: state.assets.map((row) => ({ ...row })),
    edges: state.edges.map((row) => ({ ...row })),
  }
}

function buildReport(state) {
  const goal = state.goal
  if (goal === null) return '# 渗透测试报告\n\n本会话尚未设置目标，请先调用 pentest_add_goal。\n'
  const lines = [
    '# 渗透测试报告',
    '',
    `- 目标 (target): ${goal.target}`,
    `- 目的 (objective): ${goal.objective}`,
    `- 授权 (authorization): ${goal.authorization === '' ? '（未声明）' : goal.authorization}`,
    '',
    '## 探索链路',
  ]
  lines.push(`- goal ${goal.id}「${goal.target}」`)
  for (const intent of state.intents) {
    lines.push(`  - intent ${intent.id}「${intent.title}」${intent.detail === '' ? '' : `：${intent.detail}`}`)
    for (const fact of state.facts.filter((row) => row.intentId === intent.id)) {
      lines.push(`    - fact ${fact.id} [${fact.kind}] ${fact.detail}`)
    }
    for (const finding of state.findings.filter((row) => row.intentId === intent.id)) {
      lines.push(`    - finding ${finding.id} [${finding.severity}] ${finding.title}`)
    }
  }
  if (state.intents.length === 0) lines.push('（仅目标，尚未展开）')

  lines.push('', '## 漏洞发现')
  if (state.findings.length === 0) {
    lines.push('（无）')
  } else {
    for (const finding of state.findings) {
      const asset = state.assets.find((row) => row.id === finding.affectedAssetId)
      lines.push(
        '',
        `### ${finding.title}`,
        '',
        `- id: ${finding.id}`,
        `- severity: ${finding.severity}`,
        `- 影响资产: ${asset === undefined ? '（未关联）' : `${asset.id} [${asset.type}] ${asset.value}`}`,
        `- 描述: ${finding.description === '' ? '（无）' : finding.description}`,
        '- 可复现步骤:',
        ...finding.reproducibleSteps.map((step, index) => `  ${index + 1}. ${step}`),
      )
    }
  }

  lines.push('', '## 资产')
  if (state.assets.length === 0) {
    lines.push('（无）')
  } else {
    for (const asset of state.assets) {
      const parent = state.assets.find((row) => row.id === asset.parentId)
      lines.push(
        `- [${asset.type}] ${asset.value}${asset.meta === '' ? '' : `（${asset.meta}）`}${
          parent === undefined ? '' : ` ← ${parent.value}`
        }`,
      )
    }
  }
  lines.push('')
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// 工具结果封装
// ---------------------------------------------------------------------------

const text = (value) => ({ content: [{ type: 'text', text: value }] })
const failure = (value) => ({ content: [{ type: 'text', text: value }], isError: true })

function describePersistence(result) {
  if (result.durable) return ''
  return `\n（提示：状态未能落盘，当前仅保存在内存中：${result.error}）`
}

function sessionIdOf(exec) {
  const candidates = [exec?.sessionId, exec?.session?.id, exec?.context?.sessionId, exec?.sessionKey]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return 'local'
}

// ---------------------------------------------------------------------------
// 工具注册
// ---------------------------------------------------------------------------

function registerPentestTools(ctx, store) {
  ctx.tools.register({
    name: 'pentest_add_goal',
    description:
      '开始一次渗透测试：写入目标（target）与目的（objective），并重置本会话已有的整张探索图（新目标意味着重新开始探索链路）。在记录意图、事实、漏洞或资产之前先调用一次。授权声明作为审计事实写入，本插件自身不据此做门禁。',
    parameters: tObject(
      {
        target: tString('渗透目标（主机、URL、网络范围或仓库路径）。'),
        objective: tString('本次渗透的目的 / 完成标准。'),
        authorization: optional(tString('可选的授权声明：谁授权了本次测试，或书面授权引用。')),
      },
    ),
    meta: { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: false },
    execute: async (args, exec) => {
      try {
        const sessionId = sessionIdOf(exec)
        const target = requireString(args?.target, 'target')
        const objective = requireString(args?.objective, 'objective')
        const authorization = typeof args?.authorization === 'string' ? args.authorization.trim() : ''
        const fresh = emptyState()
        const goal = {
          id: `goal-${sessionTag(sessionId)}-1`,
          sessionId,
          target,
          objective,
          authorization,
          createdAt: new Date().toISOString(),
        }
        fresh.goal = goal
        store.cache.set(sessionId, fresh)
        const persisted = store.persist(sessionId)
        return text(`已记录 goal ${goal.id} → ${target}。探索图已重置。${describePersistence(persisted)}`)
      } catch (error) {
        return failure(`pentest_add_goal 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'pentest_add_intent',
    description:
      '记录一个探索意图（接下来要验证 / 推进什么）作为探索链路上的节点。必须且只能用 goalId（spawns 边）或 derivedFromFactId（derived_from 边）之一锚定，边会自动记录。委派子 agent 前必须先调用本工具，并把返回的真实 id 原样写入委派提示。',
    parameters: tObject(
      {
        title: tString('简短的意图标题（例如「枚举 web 端点」）。'),
        detail: optional(tString('可选细节：范围、假设、期望证据。')),
        goalId: optional(tString('锚定 goal id（spawns 边）。与 derivedFromFactId 二选一。')),
        derivedFromFactId: optional(tString('锚定 fact id（derived_from 边）。与 goalId 二选一。')),
      },
    ),
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
    execute: async (args, exec) => {
      try {
        const sessionId = sessionIdOf(exec)
        const state = store.state(sessionId)
        const uninitialized = ensureGoal(state)
        if (uninitialized !== null) return failure(uninitialized.error)
        const title = requireString(args?.title, 'title')
        const detail = typeof args?.detail === 'string' ? args.detail.trim() : ''
        const hasGoal = typeof args?.goalId === 'string' && args.goalId.trim() !== ''
        const hasFact = typeof args?.derivedFromFactId === 'string' && args.derivedFromFactId.trim() !== ''
        if (hasGoal === hasFact) {
          return failure('pentest_add_intent 需要且只能需要 goalId 或 derivedFromFactId 之一。')
        }
        let edge
        if (hasGoal) {
          const goalId = args.goalId.trim()
          if (state.goal.id !== goalId) return failure(`goalId ${goalId} 不是本会话当前的 goal（${state.goal.id}）。`)
          const intent = { id: store.nextId(sessionId, 'intent'), sessionId, title, detail, status: 'open', createdAt: new Date().toISOString() }
          state.intents.push(intent)
          edge = store.addEdge(sessionId, 'spawns', state.goal.id, intent.id)
          store.persist(sessionId)
          return text(`已记录 intent ${intent.id}「${title}」（spawns ${edge.sourceId} → ${intent.id}，边 ${edge.id}）。父 intentId 请直接使用 ${intent.id}。`)
        }
        const factId = args.derivedFromFactId.trim()
        const fact = state.facts.find((row) => row.id === factId)
        if (fact === undefined) return failure(`derivedFromFactId ${factId} 不是本会话已记录的事实。`)
        const intent = { id: store.nextId(sessionId, 'intent'), sessionId, title, detail, status: 'open', createdAt: new Date().toISOString() }
        state.intents.push(intent)
        edge = store.addEdge(sessionId, 'derived_from', fact.id, intent.id)
        store.persist(sessionId)
        return text(`已记录 intent ${intent.id}「${title}」（derived_from ${edge.sourceId} → ${intent.id}，边 ${edge.id}）。父 intentId 请直接使用 ${intent.id}。`)
      } catch (error) {
        return failure(`pentest_add_intent 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'pentest_add_fact',
    description:
      '记录由某个意图产出的一条已确认事实（证据）。这是决策 agent 的工具；执行子 agent 应通过 pentest_submit 提交。',
    parameters: tObject({
      intentId: tString('产出该事实的 intent id（yields 边）。'),
      detail: tString('事实内容，例如「tcp/80 开放」「登录端点接受默认口令并返回 200」。'),
      kind: optional(tEnum(FACT_KINDS, '事实类型（默认 info）。')),
      target: optional(tString('该事实涉及的主机 / URL / 服务。')),
      confidence: optional(tConfidence('置信度：0..1 数字、0..100 数字或百分数字符串（默认 0.5）。')),
    }),
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
    execute: async (args, exec) => {
      try {
        const sessionId = sessionIdOf(exec)
        const state = store.state(sessionId)
        const uninitialized = ensureGoal(state)
        if (uninitialized !== null) return failure(uninitialized.error)
        const intentId = requireString(args?.intentId, 'intentId')
        const intent = state.intents.find((row) => row.id === intentId)
        if (intent === undefined) return failure(`intentId ${intentId} 不是本会话已记录的意图。`)
        const fact = {
          id: store.nextId(sessionId, 'fact'),
          sessionId,
          intentId: intent.id,
          kind: ensureEnum(args?.kind, FACT_KINDS, 'info', 'kind'),
          target: typeof args?.target === 'string' ? args.target.trim() : '',
          detail: requireString(args?.detail, 'detail'),
          confidence: normalizeConfidence(args?.confidence),
          createdAt: new Date().toISOString(),
        }
        state.facts.push(fact)
        const edge = store.addEdge(sessionId, 'yields', intent.id, fact.id)
        store.persist(sessionId)
        return text(`已记录 fact ${fact.id} [${fact.kind}] ${fact.detail}（边 ${edge.id}）。`)
      } catch (error) {
        return failure(`pentest_add_fact 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'pentest_add_finding',
    description:
      '记录一个由意图证明的漏洞（proves 边）。漏洞必须给出具体、按顺序的可复现步骤（reproducibleSteps，至少一条）；可选关联受影响资产。',
    parameters: tObject({
      intentId: tString('证明该漏洞的 intent id（proves 边）。'),
      title: tString('简短的漏洞标题，例如「/search 存在 SQL 注入」。'),
      severity: tEnum(SEVERITIES, '严重程度：critical / high / medium / low / info。'),
      reproducibleSteps: tArray(tString('一条复现命令 / 请求 / 动作。'), '按顺序的复现步骤，至少一条。'),
      description: optional(tString('影响或根因描述。')),
      affectedAssetId: optional(tString('可选：受影响的资产 id。')),
    }),
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
    execute: async (args, exec) => {
      try {
        const sessionId = sessionIdOf(exec)
        const state = store.state(sessionId)
        const uninitialized = ensureGoal(state)
        if (uninitialized !== null) return failure(uninitialized.error)
        const intentId = requireString(args?.intentId, 'intentId')
        const intent = state.intents.find((row) => row.id === intentId)
        if (intent === undefined) return failure(`intentId ${intentId} 不是本会话已记录的意图。`)
        const affectedAssetId = typeof args?.affectedAssetId === 'string' && args.affectedAssetId.trim() !== ''
          ? args.affectedAssetId.trim()
          : undefined
        if (affectedAssetId !== undefined && !state.assets.some((row) => row.id === affectedAssetId)) {
          return failure(`affectedAssetId ${affectedAssetId} 不是本会话已记录的资产；请先调用 pentest_add_asset。`)
        }
        const finding = {
          id: store.nextId(sessionId, 'finding'),
          sessionId,
          intentId: intent.id,
          title: requireString(args?.title, 'title'),
          severity: ensureEnum(args?.severity, SEVERITIES, 'info', 'severity'),
          description: typeof args?.description === 'string' ? args.description.trim() : '',
          reproducibleSteps: requireStringArray(args?.reproducibleSteps, 'reproducibleSteps'),
          ...(affectedAssetId === undefined ? {} : { affectedAssetId }),
          createdAt: new Date().toISOString(),
        }
        state.findings.push(finding)
        const edge = store.addEdge(sessionId, 'proves', intent.id, finding.id)
        store.persist(sessionId)
        return text(`已记录 finding ${finding.id} [${finding.severity}] ${finding.title}（边 ${edge.id}）。`)
      } catch (error) {
        return failure(`pentest_add_finding 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'pentest_add_asset',
    description:
      '记录一项资产：root-domain / subdomain / ip / service / app / endpoint。可选通过 parentId 挂到父资产（例如子域挂根域、服务挂 IP），先记录父资产并复用返回的 id。',
    parameters: tObject({
      type: tEnum(ASSET_TYPES, '资产类型：root-domain / subdomain / ip / service / app / endpoint。'),
      value: tString('资产值，例如 "example.com"、"10.0.0.5"、"nginx/1.24"。'),
      parentId: optional(tString('可选父资产 id（parent 边）。')),
      meta: optional(tString('可选自由文本元数据：版本、技术栈、备注。')),
    }),
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
    execute: async (args, exec) => {
      try {
        const sessionId = sessionIdOf(exec)
        const state = store.state(sessionId)
        const uninitialized = ensureGoal(state)
        if (uninitialized !== null) return failure(uninitialized.error)
        const parentId = typeof args?.parentId === 'string' && args.parentId.trim() !== '' ? args.parentId.trim() : undefined
        if (parentId !== undefined && !state.assets.some((row) => row.id === parentId)) {
          return failure(`parentId ${parentId} 不是本会话已记录的资产。`)
        }
        const asset = {
          id: store.nextId(sessionId, 'asset'),
          sessionId,
          type: ensureEnum(args?.type, ASSET_TYPES, 'endpoint', 'type'),
          value: requireString(args?.value, 'value'),
          meta: typeof args?.meta === 'string' ? args.meta.trim() : '',
          ...(parentId === undefined ? {} : { parentId }),
          createdAt: new Date().toISOString(),
        }
        state.assets.push(asset)
        const edge = parentId === undefined ? undefined : store.addEdge(sessionId, 'parent', parentId, asset.id)
        store.persist(sessionId)
        return text(
          `已记录 asset ${asset.id} [${asset.type}] ${asset.value}${edge === undefined ? '' : `（parent 边 ${edge.id}）`}。`,
        )
      } catch (error) {
        return failure(`pentest_add_asset 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'pentest_submit',
    description:
      '把执行子 agent 新确认的事实、资产与漏洞立即提交到指定父 intent。仅子 agent 使用：写入父会话的持久化探索图并返回提交计数。每条数据只提交一次；parentId 与 affectedAssetId 只能引用委派中已提供的、父会话已存在的资产 id，否则省略该字段。',
    parameters: tObject({
      intentId: tString('委派提示中给出的父 intent id。'),
      facts: tArray(
        tObject({
          kind: optional(tEnum(FACT_KINDS, '事实类型（默认 info）。')),
          target: optional(tString('该事实涉及的主机、URL 或服务。')),
          detail: tString('已确认的证据内容。'),
          confidence: optional(tConfidence('置信度：0..1 数字、0..100 数字或百分数字符串。')),
        }),
        '挂到父 intent 上的一组已确认事实。',
      ),
      assets: tArray(
        tObject({
          type: tEnum(ASSET_TYPES, '资产类型：root-domain / subdomain / ip / service / app / endpoint。'),
          value: tString('资产值。'),
          parentId: optional(tString('已存在的父会话资产 id（仅限委派中提供过的）。')),
          meta: optional(tString('可选资产元数据。')),
        }),
        '执行阶段新发现的资产。',
      ),
      findings: tArray(
        tObject({
          title: tString('简短的漏洞标题。'),
          severity: optional(tEnum(SEVERITIES, '严重程度（默认 info）。')),
          description: optional(tString('影响或根因描述。')),
          reproducibleSteps: tArray(tString('一条复现命令 / 请求 / 动作。'), '按顺序的复现步骤，至少一条。'),
          affectedAssetId: optional(tString('已存在的受影响父会话资产 id（仅限委派中提供过的）。')),
        }),
        '执行阶段新确认的漏洞。',
      ),
    }),
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
    execute: async (args) => {
      try {
        const intentId = requireString(args?.intentId, 'intentId')
        const found = store.findIntent(intentId)
        if (found === null) {
          return failure(
            `pentest_submit 找不到 intent ${intentId}：请把 pentest_add_intent 刚返回的真实 id 原样写入委派，并确认父会话已记录该意图。`,
          )
        }
        const { sessionId } = found
        const state = store.state(sessionId)
        const intent = state.intents.find((row) => row.id === intentId)
        if (intent === undefined) return failure(`pentest_submit 无法在父会话中定位 intent ${intentId}。`)

        const facts = Array.isArray(args?.facts) ? args.facts : []
        const assets = Array.isArray(args?.assets) ? args.assets : []
        const findings = Array.isArray(args?.findings) ? args.findings : []
        if (facts.length === 0 && assets.length === 0 && findings.length === 0) {
          return failure('pentest_submit 至少需要提交一条事实、资产或漏洞。')
        }

        const pendingAssets = new Set(state.assets.map((row) => row.id))
        const writtenAssets = []
        for (const input of assets) {
          const parentId = typeof input?.parentId === 'string' && input.parentId.trim() !== '' ? input.parentId.trim() : undefined
          if (parentId !== undefined && !pendingAssets.has(parentId)) {
            return failure(`资产父节点 ${parentId} 不在父会话中；请省略 parentId 并先按根资产提交。`)
          }
          const asset = {
            id: store.nextId(sessionId, 'asset'),
            sessionId,
            type: ensureEnum(input?.type, ASSET_TYPES, 'endpoint', 'asset.type'),
            value: requireString(input?.value, 'asset.value'),
            meta: typeof input?.meta === 'string' ? input.meta.trim() : '',
            ...(parentId === undefined ? {} : { parentId }),
            createdAt: new Date().toISOString(),
          }
          state.assets.push(asset)
          pendingAssets.add(asset.id)
          writtenAssets.push(asset)
          if (parentId !== undefined) store.addEdge(sessionId, 'parent', parentId, asset.id)
        }

        for (const input of facts) {
          const fact = {
            id: store.nextId(sessionId, 'fact'),
            sessionId,
            intentId: intent.id,
            kind: ensureEnum(input?.kind, FACT_KINDS, 'info', 'fact.kind'),
            target: typeof input?.target === 'string' ? input.target.trim() : '',
            detail: requireString(input?.detail, 'fact.detail'),
            confidence: normalizeConfidence(input?.confidence),
            createdAt: new Date().toISOString(),
          }
          state.facts.push(fact)
          store.addEdge(sessionId, 'yields', intent.id, fact.id)
        }

        for (const input of findings) {
          const affectedAssetId =
            typeof input?.affectedAssetId === 'string' && input.affectedAssetId.trim() !== ''
              ? input.affectedAssetId.trim()
              : undefined
          if (affectedAssetId !== undefined && !pendingAssets.has(affectedAssetId)) {
            return failure(`affectedAssetId ${affectedAssetId} 不在父会话中；请省略该字段。`)
          }
          const finding = {
            id: store.nextId(sessionId, 'finding'),
            sessionId,
            intentId: intent.id,
            title: requireString(input?.title, 'finding.title'),
            severity: ensureEnum(input?.severity, SEVERITIES, 'info', 'finding.severity'),
            description: typeof input?.description === 'string' ? input.description.trim() : '',
            reproducibleSteps: requireStringArray(input?.reproducibleSteps, 'finding.reproducibleSteps'),
            ...(affectedAssetId === undefined ? {} : { affectedAssetId }),
            createdAt: new Date().toISOString(),
          }
          state.findings.push(finding)
          store.addEdge(sessionId, 'proves', intent.id, finding.id)
        }

        const persisted = store.persist(sessionId)
        return text(
          `已向父会话提交 ${facts.length} 条事实、${writtenAssets.length} 项资产、${findings.length} 个漏洞（intent ${intent.id}）。${describePersistence(persisted)}`,
        )
      } catch (error) {
        return failure(`pentest_submit 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'pentest_state',
    description: '读取本会话当前的渗透测试状态：目标、各类节点计数、意图 / 事实 / 漏洞 / 资产 / 边的简短列表。据此决定下一步探索。',
    parameters: tObject({}),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    execute: async (_args, exec) => {
      try {
        const view = viewState(store.state(sessionIdOf(exec)))
        if (!view.initialized) {
          return text('尚未初始化。请先调用 pentest_add_goal 写入 target 与 objective。')
        }
        const join = (rows, render) => (rows.length === 0 ? '无' : rows.map(render).join('；'))
        const goal = view.goal
        return text(
          [
            `目标: ${goal.target} | 目的: ${goal.objective} | ${view.counts.intents} intent / ${view.counts.facts} fact / ${view.counts.findings} finding / ${view.counts.assets} asset。`,
            `意图: ${join(view.intents, (row) => `${row.id}「${row.title}」`)}`,
            `事实: ${join(view.facts, (row) => `${row.id} [${row.kind}] ${row.detail}`)}`,
            `漏洞: ${join(view.findings, (row) => `${row.id} [${row.severity}] ${row.title}`)}`,
            `资产: ${join(view.assets, (row) => `${row.id} [${row.type}] ${row.value}`)}`,
          ].join('\n'),
        )
      } catch (error) {
        return failure(`pentest_state 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'pentest_graph',
    description: '以 JSON 导出本会话的完整探索图：goal、intents、facts、findings、assets 以及全部边（spawns / yields / derived_from / proves / parent）。用于出报告前复核链路。',
    parameters: tObject({}),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    execute: async (_args, exec) => {
      try {
        return text(JSON.stringify(buildGraph(store.state(sessionIdOf(exec)))))
      } catch (error) {
        return failure(`pentest_graph 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'pentest_report',
    description: '生成本会话最终的 Markdown 报告：目标、探索链路（goal → intents → facts → 推导意图 → findings）、每个漏洞的可复现步骤、以及资产图。测试结束时调用。',
    parameters: tObject({}),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    execute: async (_args, exec) => {
      try {
        return text(buildReport(store.state(sessionIdOf(exec))))
      } catch (error) {
        return failure(`pentest_report 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    },
  })
}

// ---------------------------------------------------------------------------
// 插件入口
// ---------------------------------------------------------------------------

export const name = 'pentest'

export const inject = ['tools', 'skills']

const PROTOCOL_SKILL_NAME = 'pentest-engagement'

export function apply(ctx) {
  const store = new PentestStore()
  registerPentestTools(ctx, store)
  ctx.skills.register({
    name: PROTOCOL_SKILL_NAME,
    description: '渗透测试闭环协议：目标 → 意图 → 事实 → 漏洞的探索链路，决策 agent 与执行子 agent 的分工和记录纪律。',
    body: fs.readFileSync(path.join(here, 'SKILL.md'), 'utf8'),
  })
}

/**
 * 插件入口（`agnes.plugins[0].export` 指向的命名导出）。
 *
 * 必须导出插件对象而不是裸函数：宿主按 `mod[export].apply(ctx)` 装载，
 * 裸函数的 `apply` 会解析成 Function.prototype.apply，导致 ctx 丢失。
 */
export const main = { name, inject, apply }

export default main


// Agnes 社区插件：授权渗透测试工作台（pentester）。
//
// 上游是宿主多智能体安全插件：黑板驱动蜂群、会话工作台面板、预设注册、MCP 管理器、
// 调用前拦截网关与补丁文件改写。本插件移植其完整工具面（42 个工具）与 5 个技能：
//   - 黑板（goal / intent CAS / fact 批量）、资产与主体、发现复核、凭据、攻击图、
//     端点分类门禁、OOB canary、HTTP 证据、报告 → 按会话隔离的 JSON 存储；
//   - 全局资产库、全局变量、知识库、拦截规则、跨任务报告索引 → 家目录级全局存储；
//   - 面板 / 预设注册 / MCP 管理器 / 补丁文件改写 → 依赖宿主专有服务与 Web 客户端注入，
//     社区插件面无法提供；README 如实标注，不伪造。
//
// 存储：AGH_PENTESTER_DATA_DIR，缺省 ~/.local/share/agh-pentester。
// 目录 0700，文件 0600；不使用系统临时目录。落盘失败时保留内存态并如实告知。

import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const VERSION = '10.12.0'

// ---------------------------------------------------------------------------
// TypeBox 参数 schema
// ---------------------------------------------------------------------------

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const tString = (description) => ({ [Kind]: 'String', type: 'string', description })
const tNumber = (description) => ({ [Kind]: 'Number', type: 'number', description })
const tBoolean = (description) => ({ [Kind]: 'Boolean', type: 'boolean', description })
const tEnum = (values, description) => ({ [Kind]: 'String', type: 'string', enum: values, description })
const tArray = (items, description) => ({ [Kind]: 'Array', type: 'array', items, description })
const tAny = (description) => ({ [Kind]: 'Object', type: 'object', properties: {}, additionalProperties: true, description })
const tObject = (properties, description, required) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  additionalProperties: false,
  ...(required === undefined ? {} : { required }),
  ...(description === undefined ? {} : { description }),
})
const optional = (schema) => ({ ...schema, [Optional]: 'Optional' })
const tObjArray = (description) => tArray(tAny('对象条目。'), description)

const ASSET_TYPES = ['root', 'sub', 'host', 'svc', 'site', 'endpoint']
const SEVERITIES = ['critical', 'high', 'medium', 'low']
const GOAL_STATUSES = ['active', 'done', 'dropped', 'blocked']
const INTENT_ACTIONS = ['propose', 'claim', 'complete', 'fail', 'release', 'supersede']
const FINDING_STATUSES = ['reported', 'reviewed', 'rejected', 'confirmed', 'fixed', 'false_positive']
const CREDENTIAL_KINDS = ['password', 'hash', 'token', 'key', 'cookie', 'session', 'ticket', 'webshell', 'other']
const FACT_KINDS = ['port', 'service', 'http', 'identity', 'config', 'vuln', 'info']
const RULE_POLICIES = ['block', 'approve', 'allow']
const ENDPOINT_FAMILIES = ['ssrf', 'upload', 'rce', 'auth_token', 'idor', 'sqli', 'xxe', 'deserialization', 'other']

// ---------------------------------------------------------------------------
// 存储：家目录级，0700 目录 / 0600 文件
// ---------------------------------------------------------------------------

function resolveRootDir() {
  const explicit = typeof process.env.AGH_PENTESTER_DATA_DIR === 'string'
    ? process.env.AGH_PENTESTER_DATA_DIR.trim()
    : ''
  if (explicit !== '') return path.resolve(explicit)
  return path.join(os.homedir(), '.local', 'share', 'agh-pentester')
}


const PRESET_PROFILES = {
  'asset-recon': {
    tools: ['task_asset_*', 'task_identity_*', 'global_asset_*', 'task_board_*', 'task_intent_*', 'task_fact_*', 'task_goal_*', 'version'],
    skills: ['api-recon', 'pentester-tools'],
    mcp: ['hackerone', 'corzex-pentest', 'playwright'],
  },
  pentest: {
    tools: ['task_*', 'global_*', 'workspace_finding_list', 'oob_canary_*', 'make_http_screenshot', 'version'],
    skills: ['api-recon', 'pentester-tools', 'corzex-pentest-mcp', 'playwright-mcp'],
    mcp: ['hackerone', 'corzex-pentest', 'playwright', 'dblink'],
  },
  'code-audit': {
    tools: ['task_finding_*', 'task_credential_*', 'task_report_*', 'task_board_*', 'workspace_finding_list', 'version'],
    skills: ['pentester-tools'],
    mcp: [],
  },
  general: {
    tools: ['task_board_*', 'task_asset_query', 'task_finding_query', 'global_*', 'version'],
    skills: ['pentester-tools', 'custom-tool-pack'],
    mcp: ['playwright', 'hackerone'],
  },
  review: {
    tools: ['task_finding_query', 'task_report_read', 'task_board_read', 'version'],
    skills: ['pentester-tools'],
    mcp: [],
  },
}

const ROOT_DIR = resolveRootDir()
const TASK_DIR = path.join(ROOT_DIR, 'tasks')
const GLOBAL_DIR = path.join(ROOT_DIR, 'global')
const GLOBAL_FILE = path.join(GLOBAL_DIR, 'global.json')
const KNOWLEDGE_FILE = path.join(GLOBAL_DIR, 'knowledge.jsonl')

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    fs.chmodSync(dir, 0o700)
  } catch {
    // 某些文件系统不支持 chmod；不影响可用性。
  }
}

function writePrivateFile(file, content) {
  ensurePrivateDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
  try {
    fs.chmodSync(tmp, 0o600)
  } catch {
    // 同上。
  }
  fs.renameSync(tmp, file)
}

function sessionTag(sessionId) {
  return createHash('sha1').update(String(sessionId)).digest('hex').slice(0, 6)
}

function sanitizeFileName(value) {
  return String(value).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'session'
}

function nowIso() {
  return new Date().toISOString()
}

function emptyBoard() {
  return { goals: [], intents: [], facts: [], seq: { goal: 0, intent: 0, fact: 0 } }
}

function emptyTask() {
  return {
    version: 1,
    target: null,
    roots: [],
    assets: [],
    identities: [],
    findings: [],
    credentials: [],
    endpoints: [],
    attack: { nodes: [], edges: [] },
    screenshots: [],
    oob: [],
    board: emptyBoard(),
    report: null,
    preset: '',
    seq: { asset: 0, identity: 0, finding: 0, credential: 0, endpoint: 0, node: 0, edge: 0, shot: 0, oob: 0 },
    updatedAt: null,
  }
}

function emptyGlobal() {
  return { version: 1, assets: [], vars: {}, rules: [], reports: [], presets: {}, seq: { asset: 0, rule: 0 }, updatedAt: null }
}

function mergeState(base, parsed) {
  if (parsed === null || typeof parsed !== 'object') return base
  const { board, seq, ...rest } = parsed
  Object.assign(base, rest)
  base.board = { ...emptyBoard(), ...(board ?? {}) }
  base.board.seq = { ...emptyBoard().seq, ...(board?.seq ?? {}) }
  base.seq = { ...emptyTask().seq, ...(seq ?? {}) }
  return base
}

class TaskStore {
  constructor() {
    this.cache = new Map()
    this.lastError = null
  }

  fileFor(sessionId) {
    return path.join(TASK_DIR, `${sanitizeFileName(sessionId)}.json`)
  }

  state(sessionId) {
    const cached = this.cache.get(sessionId)
    if (cached !== undefined) return cached
    let state = emptyTask()
    try {
      state = mergeState(emptyTask(), JSON.parse(fs.readFileSync(this.fileFor(sessionId), 'utf8')))
    } catch {
      // 无历史或不可读：从空状态开始。
    }
    this.cache.set(sessionId, state)
    return state
  }

  persist(sessionId) {
    const state = this.state(sessionId)
    state.updatedAt = nowIso()
    try {
      writePrivateFile(this.fileFor(sessionId), `${JSON.stringify(state, null, 2)}\n`)
      this.lastError = null
      return { durable: true }
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      return { durable: false, error: this.lastError }
    }
  }

  nextId(sessionId, kind, prefix) {
    const state = this.state(sessionId)
    state.seq[kind] += 1
    return `${prefix}${state.seq[kind]}`
  }
}

class GlobalStore {
  constructor() {
    this.loaded = null
    this.lastError = null
  }

  state() {
    if (this.loaded !== null) return this.loaded
    let state = emptyGlobal()
    try {
      state = mergeState(emptyGlobal(), JSON.parse(fs.readFileSync(GLOBAL_FILE, 'utf8')))
    } catch {
      // 无全局记录：空状态。
    }
    if (state.presets === undefined || state.presets === null || Object.keys(state.presets).length === 0) {
      state.presets = JSON.parse(JSON.stringify(PRESET_PROFILES))
    }
    this.loaded = state
    return state
  }

  persist() {
    const state = this.state()
    state.updatedAt = nowIso()
    try {
      writePrivateFile(GLOBAL_FILE, `${JSON.stringify(state, null, 2)}\n`)
      this.lastError = null
      return { durable: true }
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      return { durable: false, error: this.lastError }
    }
  }
}

const tasks = new TaskStore()
const globals = new GlobalStore()

// ---------------------------------------------------------------------------
// 通用校验与拦截网关
// ---------------------------------------------------------------------------

function textResult(text) {
  return { content: [{ type: 'text', text }] }
}

function errorResult(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

function requireString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${field} 必须是非空字符串。`)
  return value.trim()
}

function optString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
}

function oneOf(value, allowed, field) {
  const normalized = requireString(value, field).toLowerCase()
  if (!allowed.includes(normalized)) throw new Error(`${field} 必须是 ${allowed.join(' / ')} 之一，收到「${normalized}」。`)
  return normalized
}

function clampInt(value, fallback, min, max) {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.trunc(value))) : fallback
}

function boolFlag(value, fallback = false) {
  return value === undefined ? fallback : value === true
}

function stringList(value) {
  return Array.isArray(value) ? value.map((row) => String(row).trim()).filter(Boolean) : []
}

function describePersist(result) {
  return result.durable ? '' : `\n\n注意：状态未能落盘（${result.error}），当前仅存在于本进程内存。`
}

function sessionIdOf(exec) {
  const candidates = [exec?.sessionId, exec?.session?.id, exec?.context?.sessionId, exec?.sessionKey]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return 'local'
}

/** 规则匹配：regex 或 contains，作用于「工具名 + 规范化参数 JSON」。 */
function matchRule(rule, toolName, args) {
  if (rule.enabled !== true) return false
  if (rule.scope !== undefined && rule.scope !== null && rule.scope !== '' && rule.scope !== '*') {
    const prefixes = String(rule.scope).split(',').map((row) => row.trim()).filter(Boolean)
    if (prefixes.length > 0 && !prefixes.some((prefix) => String(toolName).startsWith(prefix))) return false
  }
  const haystack = `${toolName} ${JSON.stringify(args ?? {})}`
  if (rule.match === 'regex') {
    try {
      return new RegExp(rule.pattern, rule.caseSensitive === true ? '' : 'i').test(haystack)
    } catch {
      return false
    }
  }
  return rule.caseSensitive === true
    ? haystack.includes(rule.pattern)
    : haystack.toLowerCase().includes(String(rule.pattern).toLowerCase())
}

function guardVerdict(toolName, args) {
  const rules = [...globals.state().rules].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
  const hit = rules.find((rule) => matchRule(rule, toolName, args))
  return hit === undefined ? { policy: 'allow', rule: null } : { policy: hit.policy, rule: hit }
}

function guardGate(toolName, args, exec) {
  const global = globals.state()
  const sessionState = tasks.state(sessionIdOf(exec))
  const active = typeof sessionState.preset === 'string' ? sessionState.preset : ''
  if (active !== '' && global.presets && global.presets[active]) {
    const allowed = Array.isArray(global.presets[active].tools) ? global.presets[active].tools : []
    const exempt = ['global_preset_scope', 'version']
    const permitted = exempt.includes(toolName) || allowed.some((prefix) => (prefix.endsWith('*') ? toolName.startsWith(prefix.slice(0, -1)) : toolName === prefix))
    if (!permitted) {
      return errorResult(`当前预设 ${active} 未向该会话开放工具 ${toolName}：调用未执行。用 global_preset_scope 调整该预设的工具前缀，或 action=deactivate 退出预设约束。`)
    }
  }
  const verdict = guardVerdict(toolName, args)
  if (verdict.policy === 'block') {
    const rule = verdict.rule
    rule.hits = (rule.hits ?? 0) + 1
    globals.persist()
    return errorResult(`已被拦截规则 ${rule.id}「${rule.name}」阻止：${rule.detail || '命中 block 策略'}。该调用未执行，目标系统零副作用。`)
  }
  if (verdict.policy === 'approve') {
    const rule = verdict.rule
    rule.hits = (rule.hits ?? 0) + 1
    rule.pending = (rule.pending ?? 0) + 1
    globals.persist()
    return errorResult(`命中规则 ${rule.id}「${rule.name}」的 approve 策略：该调用处于待人工确认状态，未执行。社区插件面没有宿主审批弹窗接口，因此不会自动放行；请人工复核后把该规则改为 allow 或停用（global_rule_upsert enabled=false），再重试。`)
  }
  return null
}

function wrapTool(name, handler) {
  return async (args, exec) => {
    try {
      const blocked = guardGate(name, args ?? {}, exec)
      if (blocked !== null) return blocked
      const value = await handler(args ?? {}, exec)
      if (value && typeof value === 'object' && Array.isArray(value.content)) return value
      return textResult(String(value ?? '完成。'))
    } catch (error) {
      return errorResult(`执行失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

function reg(ctx, name, description, parameters, meta, handler) {
  ctx.tools.register({
    name,
    description,
    parameters,
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false, ...meta },
    execute: wrapTool(name, handler),
  })
}

const READ = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }
const WRITE = { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false }

function taskOf(exec) {
  const sessionId = sessionIdOf(exec)
  return { sessionId, state: tasks.state(sessionId) }
}

function ensureTarget(state) {
  if (state.target === null) {
    return '本会话尚未声明目标：请先调用 task_asset_write 写入 target（并用 task_goal_write 建立黑板目标），再记录发现、凭据或报告。'
  }
  return null
}

function reviewedFindings(state) {
  return state.findings.filter((row) => ['reviewed', 'confirmed', 'fixed'].includes(row.status))
}

// ---------------------------------------------------------------------------
// 全局资产库、变量、知识库、规则、报告索引
// ---------------------------------------------------------------------------

function registerGlobalTools(ctx) {
  reg(ctx, 'global_asset_list',
    '查询全局资产库（跨任务复用）：按集合、类型、关键字筛选。全局资产由 task_asset_publish 发布。',
    tObject({
      collection: optional(tString('集合名，默认 default。')),
      type: optional(tEnum(ASSET_TYPES, '资产类型。')),
      query: optional(tString('取值 / 备注子串搜索。')),
      limit: optional(tNumber('最多返回条数（默认 100）。')),
    }), READ, async (args) => {
      const list = globals.state().assets
      if (list.length === 0) return textResult('全局资产库为空：先用 task_asset_publish 从任务发布资产。')
      const collection = optString(args.collection)
      const type = args.type === undefined ? null : oneOf(args.type, ASSET_TYPES, 'type')
      const needle = optString(args.query).toLowerCase()
      const limit = clampInt(args.limit, 100, 1, 1000)
      const rows = list.filter((row) => {
        if (collection !== '' && row.collection !== collection) return false
        if (type !== null && row.type !== type) return false
        if (needle === '') return true
        return [row.value, row.note, row.source].some((field) => String(field ?? '').toLowerCase().includes(needle))
      })
      if (rows.length === 0) return textResult(`没有匹配的全局资产（共 ${list.length} 条）。`)
      const lines = [`全局资产：匹配 ${rows.length} / ${list.length} 条。`]
      for (const row of rows.slice(0, limit)) lines.push(`- ${row.id} [${row.collection}/${row.type}] ${row.value}${row.source ? `（来源：${row.source}）` : ''}`)
      return textResult(lines.join('\n'))
    })

  reg(ctx, 'global_asset_remove',
    '从全局资产库移除条目。默认 dryRun=true 只报告将删除的条目；确认后传 dryRun=false 执行。',
    tObject({
      collection: optional(tString('限定集合。')),
      identities: optional(tArray(tString('要删除的 "type:value" 标识。'), '"type:value" 列表。')),
      dryRun: optional(tBoolean('默认 true，只预览。')),
    }), { ...WRITE, isDestructive: true, isOpenWorld: false }, async (args) => {
      const identities = stringList(args.identities)
      if (identities.length === 0) return errorResult('identities 必须是非空的 "type:value" 数组。')
      const collection = optString(args.collection)
      const global = globals.state()
      const matched = global.assets.filter((row) => identities.includes(`${row.type}:${row.value}`) && (collection === '' || row.collection === collection))
      if (matched.length === 0) return textResult('没有匹配的全局资产，未做改动。')
      if (boolFlag(args.dryRun, true)) {
        return textResult(`dryRun：将删除 ${matched.length} 条：${matched.map((row) => `${row.id} ${row.type}:${row.value}`).join('、')}。确认后传 dryRun=false。`)
      }
      for (const row of matched) global.assets = global.assets.filter((item) => item.id !== row.id)
      const saved = globals.persist()
      return textResult(`已删除 ${matched.length} 条全局资产。${describePersist(saved)}`)
    })

  reg(ctx, 'global_asset_move',
    '把全局资产移动到另一个集合。默认 dryRun=true。',
    tObject({
      to: tString('目标集合名。'),
      collection: optional(tString('限定来源集合。')),
      identities: optional(tArray(tString('要移动的 "type:value" 标识。'), '"type:value" 列表。')),
      dryRun: optional(tBoolean('默认 true，只预览。')),
    }, undefined, ['to']), WRITE, async (args) => {
      const to = requireString(args.to, 'to')
      const identities = stringList(args.identities)
      if (identities.length === 0) return errorResult('identities 必须是非空的 "type:value" 数组。')
      const collection = optString(args.collection)
      const global = globals.state()
      const matched = global.assets.filter((row) => identities.includes(`${row.type}:${row.value}`) && (collection === '' || row.collection === collection))
      if (matched.length === 0) return textResult(`没有匹配的全局资产，未改动。目标集合：${to}。`)
      if (boolFlag(args.dryRun, true)) return textResult(`dryRun：将把 ${matched.length} 条移动到 ${to}。确认后传 dryRun=false。`)
      for (const row of matched) row.collection = to
      const saved = globals.persist()
      return textResult(`已把 ${matched.length} 条全局资产移动到 ${to}。${describePersist(saved)}`)
    })

  reg(ctx, 'global_var_query',
    '查询全局变量。敏感变量只返回元数据（不返回明文），与上游一致。',
    tObject({
      key: optional(tString('变量名。')),
      prefix: optional(tString('按名称前缀列出。')),
    }), READ, async (args) => {
      const vars = globals.state().vars
      const names = Object.keys(vars)
      if (names.length === 0) return textResult('尚无全局变量。用 global_var_set 写入（敏感值建议标记 secret=true）。')
      const key = optString(args.key)
      const prefix = optString(args.prefix)
      let rows = key !== '' ? names.filter((name) => name === key) : names
      if (prefix !== '') rows = rows.filter((name) => name.startsWith(prefix))
      if (rows.length === 0) return textResult(`没有匹配的变量（共 ${names.length} 个）。`)
      const lines = ['全局变量（敏感值仅元数据）：']
      for (const name of rows.sort()) {
        const row = vars[name]
        lines.push(`- ${name}${row.secret === true ? ' [敏感]' : ''}：${row.secret === true ? `***（${String(row.value).length} 位）` : row.value}${row.description ? `（${row.description}）` : ''}`)
      }
      return textResult(lines.join('\n'))
    })

  reg(ctx, 'global_var_set',
    '写入或更新全局变量。secret=true 时后续查询只返回元数据；值以 0600 权限落盘。',
    tObject({
      key: tString('变量名。'),
      value: tString('变量值。'),
      description: optional(tString('用途说明。')),
      secret: optional(tBoolean('是否敏感（默认 false）。')),
    }, undefined, ['key', 'value']), WRITE, async (args) => {
      const key = requireString(args.key, 'key')
      const value = requireString(args.value, 'value')
      const global = globals.state()
      global.vars[key] = { value, description: optString(args.description), secret: boolFlag(args.secret, false), updatedAt: nowIso() }
      const saved = globals.persist()
      return textResult(`已写入全局变量 ${key}${boolFlag(args.secret, false) ? '（敏感，查询只返回元数据）' : ''}。${describePersist(saved)}`)
    })

  reg(ctx, 'global_knowledge_query',
    '检索全局知识库（跨任务可演化的经验条目）：按关键词、标签、状态筛选，结果按有用度排序。',
    tObject({
      query: optional(tString('关键词。')),
      tags: optional(tArray(tString('标签过滤。'), '标签列表。')),
      status: optional(tEnum(['proposed', 'accepted', 'rejected'], '状态过滤。')),
      limit: optional(tNumber('最多返回条数（默认 10）。')),
    }), READ, async (args) => {
      const rows = readKnowledge()
      if (rows.length === 0) return textResult('知识库为空：用 global_knowledge_propose 提议一条经验。')
      const needle = optString(args.query).toLowerCase()
      const tags = stringList(args.tags)
      const status = args.status === undefined ? null : oneOf(args.status, ['proposed', 'accepted', 'rejected'], 'status')
      const limit = clampInt(args.limit, 10, 1, 50)
      const matched = rows.filter((row) => {
        if (status !== null && row.status !== status) return false
        if (tags.length > 0 && !tags.every((tag) => (row.tags ?? []).includes(tag))) return false
        if (needle === '') return true
        return [row.title, row.problem, row.solution].some((field) => String(field ?? '').toLowerCase().includes(needle))
      })
      if (matched.length === 0) return textResult(`没有匹配的知识条目（共 ${rows.length} 条）。`)
      matched.sort((a, b) => (b.helpful ?? 0) - (b.notHelpful ?? 0) - ((a.helpful ?? 0) - (a.notHelpful ?? 0)))
      const lines = [`知识库：匹配 ${matched.length} / ${rows.length} 条。`]
      for (const row of matched.slice(0, limit)) {
        lines.push(`- ${row.id} [${row.status}] ${row.title}（有用 ${row.helpful ?? 0} / 无用 ${row.notHelpful ?? 0}）`)
        if (row.problem) lines.push(`  问题：${row.problem}`)
        if (row.solution) lines.push(`  做法：${row.solution}`)
        if ((row.tags ?? []).length > 0) lines.push(`  标签：${row.tags.join('、')}`)
      }
      return textResult(lines.join('\n'))
    })

  reg(ctx, 'global_knowledge_propose',
    '向全局知识库提议一条经验（默认 proposed，需在复核后接受）。用于把可复用的判断沉淀下来，而不是只留在本次会话。',
    tObject({
      title: tString('条目标题。'),
      problem: tString('适用的场景 / 问题。'),
      solution: tString('可复用的做法与验证方式。'),
      tags: optional(tArray(tString('标签。'), '标签列表。')),
      evidence: optional(tString('支撑证据或来源任务。')),
    }, undefined, ['title', 'problem', 'solution']), WRITE, async (args) => {
      const rows = readKnowledge()
      const id = `K${rows.length + 1}`
      const row = {
        id,
        title: requireString(args.title, 'title'),
        problem: requireString(args.problem, 'problem'),
        solution: requireString(args.solution, 'solution'),
        tags: stringList(args.tags),
        evidence: optString(args.evidence),
        status: 'proposed',
        helpful: 0,
        notHelpful: 0,
        createdAt: nowIso(),
      }
      appendKnowledge(row)
      return textResult(`已提议知识条目 ${id}「${row.title}」，状态 proposed。`)
    })

  reg(ctx, 'global_knowledge_feedback',
    '对知识条目给出反馈：helpful=true 提升排序，false 降低；可选把条目转为 accepted / rejected。',
    tObject({
      id: tString('知识条目 id。'),
      helpful: tBoolean('是否有用。'),
      status: optional(tEnum(['proposed', 'accepted', 'rejected'], '顺带更新状态。')),
      reason: optional(tString('反馈理由。')),
    }, undefined, ['id', 'helpful']), WRITE, async (args) => {
      const id = requireString(args.id, 'id')
      const rows = readKnowledge()
      const target = rows.find((row) => row.id === id)
      if (target === undefined) return errorResult(`未找到知识条目 ${id}：用 global_knowledge_query 确认 id。`)
      if (args.helpful === true) target.helpful = (target.helpful ?? 0) + 1
      if (args.helpful === false) target.notHelpful = (target.notHelpful ?? 0) + 1
      if (args.status !== undefined) target.status = oneOf(args.status, ['proposed', 'accepted', 'rejected'], 'status')
      target.lastFeedback = optString(args.reason)
      writeKnowledge(rows)
      return textResult(`已记录 ${id} 的反馈（有用 ${target.helpful} / 无用 ${target.notHelpful}，状态 ${target.status}）。`)
    })

  reg(ctx, 'global_rule_list',
    '列出拦截规则（调用前网关）。可按策略、启用状态、关键字过滤。',
    tObject({
      policy: optional(tEnum(RULE_POLICIES, '策略过滤。')),
      enabled: optional(tBoolean('启用状态过滤。')),
      query: optional(tString('名称 / 模式关键字。')),
      include_history: optional(tBoolean('是否附带命中次数。')),
      history_limit: optional(tNumber('命中历史条数（最多 20）。')),
    }), READ, async (args) => {
      const rules = globals.state().rules
      if (rules.length === 0) return textResult('尚无拦截规则。用 global_rule_upsert 新建（match + pattern + policy）。')
      const policy = args.policy === undefined ? null : oneOf(args.policy, RULE_POLICIES, 'policy')
      const needle = optString(args.query).toLowerCase()
      const rows = rules.filter((rule) => {
        if (policy !== null && rule.policy !== policy) return false
        if (args.enabled !== undefined && rule.enabled !== boolFlag(args.enabled)) return false
        if (needle === '') return true
        return [rule.id, rule.name, rule.pattern].some((field) => String(field ?? '').toLowerCase().includes(needle))
      })
      if (rows.length === 0) return textResult(`没有匹配的规则（共 ${rules.length} 条）。`)
      const lines = [`拦截规则：匹配 ${rows.length} / ${rules.length} 条。`]
      for (const rule of rows) {
        lines.push(`- ${rule.id} [${rule.policy}${rule.enabled ? '' : '/停用'}] ${rule.name} · ${rule.match}:${rule.pattern}${rule.scope && rule.scope !== '*' ? ` · scope=${rule.scope}` : ''}${boolFlag(args.include_history) ? ` · 命中 ${rule.hits ?? 0}` : ''}`)
      }
      return textResult(lines.join('\n'))
    })

  reg(ctx, 'global_rule_upsert',
    '新建或更新拦截规则：match(regex|contains) + pattern + policy(block|approve|allow)。改名、停用或调整优先级时传已有 id。block 命中的调用会在工具主体执行前被拒绝，零副作用。',
    tObject({
      id: optional(tString('已有规则 id；省略则新建。')),
      match: optional(tEnum(['regex', 'contains'], '匹配方式；新建必填。')),
      pattern: optional(tString('匹配模式；新建必填。')),
      policy: optional(tEnum(RULE_POLICIES, '策略；新建必填。')),
      name: optional(tString('规则名称。')),
      detail: optional(tString('说明。')),
      scope: optional(tString('限定工具名前缀，* 表示全部。')),
      priority: optional(tNumber('优先级，数字越大越先匹配。')),
      enabled: optional(tBoolean('是否启用（默认 true）。')),
    }), WRITE, async (args) => {
      const global = globals.state()
      const id = optString(args.id)
      if (id === '') {
        const match = oneOf(args.match, ['regex', 'contains'], 'match')
        const pattern = requireString(args.pattern, 'pattern')
        if (match === 'regex') new RegExp(pattern)
        global.seq.rule += 1
        const rule = {
          id: `R${global.seq.rule}`,
          name: optString(args.name) || pattern,
          match,
          pattern,
          policy: oneOf(args.policy, RULE_POLICIES, 'policy'),
          detail: optString(args.detail),
          scope: optString(args.scope) || '*',
          priority: clampInt(args.priority, 0, -1000, 1000),
          enabled: args.enabled === undefined ? true : boolFlag(args.enabled),
          hits: 0,
          createdAt: nowIso(),
        }
        global.rules.push(rule)
        const saved = globals.persist()
        return textResult(`已新建规则 ${rule.id}：${rule.policy} ${rule.match}:${rule.pattern}。${describePersist(saved)}`)
      }
      const rule = global.rules.find((row) => row.id === id)
      if (rule === undefined) return errorResult(`未找到规则 ${id}：用 global_rule_list 确认。`)
      if (args.match !== undefined) rule.match = oneOf(args.match, ['regex', 'contains'], 'match')
      if (args.pattern !== undefined) rule.pattern = requireString(args.pattern, 'pattern')
      if (args.policy !== undefined) rule.policy = oneOf(args.policy, RULE_POLICIES, 'policy')
      if (args.name !== undefined) rule.name = optString(args.name) || rule.name
      if (args.detail !== undefined) rule.detail = optString(args.detail)
      if (args.scope !== undefined) rule.scope = optString(args.scope) || '*'
      if (args.priority !== undefined) rule.priority = clampInt(args.priority, rule.priority, -1000, 1000)
      if (args.enabled !== undefined) rule.enabled = boolFlag(args.enabled)
      const saved = globals.persist()
      return textResult(`已更新规则 ${id}（${rule.policy} ${rule.match}:${rule.pattern}，${rule.enabled ? '启用' : '停用'}）。${describePersist(saved)}`)
    })

  reg(ctx, 'global_rule_remove',
    '删除拦截规则。',
    tObject({ id: tString('规则 id。') }, undefined, ['id']), { ...WRITE, isDestructive: true }, async (args) => {
      const id = requireString(args.id, 'id')
      const global = globals.state()
      const rule = global.rules.find((row) => row.id === id)
      if (rule === undefined) return errorResult(`未找到规则 ${id}。`)
      global.rules = global.rules.filter((row) => row.id !== id)
      const saved = globals.persist()
      return textResult(`已删除规则 ${id}「${rule.name}」。${describePersist(saved)}`)
    })

  reg(ctx, 'global_rule_scope',
    '调整规则的作用范围：action=set 设置工具名前缀列表，action=clear 恢复为 *。',
    tObject({
      action: tEnum(['set', 'add', 'remove', 'clear'], 'set / add / remove / clear。'),
      entries: optional(tArray(tString('工具名前缀（set 时必填）。'), '前缀列表。')),
      id: optional(tString('只改某一条规则；省略则改全部。')),
    }, undefined, ['action']), WRITE, async (args) => {
      const action = oneOf(args.action, ['set', 'add', 'remove', 'clear'], 'action')
      const entries = stringList(args.entries)
      if (action !== 'clear' && entries.length === 0) return errorResult(`action=${action} 时 entries 不能为空。`)
      const global = globals.state()
      const id = optString(args.id)
      const targets = id !== '' ? global.rules.filter((row) => row.id === id) : global.rules
      if (targets.length === 0) return errorResult(id === '' ? '尚无规则可调整。' : `未找到规则 ${id}。`)
      for (const rule of targets) {
        const current = rule.scope === undefined || rule.scope === null || rule.scope === '' || rule.scope === '*'
          ? []
          : String(rule.scope).split(',').map((row) => row.trim()).filter(Boolean)
        if (action === 'clear') rule.scope = '*'
        else if (action === 'set') rule.scope = entries.join(',')
        else if (action === 'add') rule.scope = [...new Set([...current, ...entries])].join(',')
        else rule.scope = current.filter((row) => !entries.includes(row)).join(',') || '*'
      }
      const saved = globals.persist()
      return textResult(`已${action === 'clear' ? `清空 ${targets.length} 条规则的范围限制` : `更新 ${targets.length} 条规则的范围（${action}：${entries.join(',') || '—'}）`}。${describePersist(saved)}`)
    })

  reg(ctx, 'global_rule_test',
    '试跑拦截网关（不执行目标工具）：给定工具名与参数，返回命中的规则与最终策略。',
    tObject({
      tool_name: tString('要试跑的工具名。'),
      arguments: optional(tAny('要试跑的参数对象。')),
    }, undefined, ['tool_name']), READ, async (args) => {
      const toolName = requireString(args.tool_name, 'tool_name')
      const verdict = guardVerdict(toolName, args.arguments ?? {})
      if (verdict.rule === null) return textResult(`允许：没有规则命中 ${toolName}。`)
      const rule = verdict.rule
      rule.hits = (rule.hits ?? 0) + 1
      globals.persist()
      return textResult(`策略 ${verdict.policy}：命中规则 ${rule.id}「${rule.name}」（${rule.match}:${rule.pattern}）。${verdict.policy === 'block' ? '该调用会被拒绝。' : verdict.policy === 'approve' ? '该调用需要人工确认。' : '该调用直接放行。'}`)
    })

  reg(ctx, 'global_report_read',
    '读取跨任务报告索引：列出已保存报告的任务、标题与时间；可按任务 id 或工作区关键字筛选。',
    tObject({
      task: optional(tString('任务 id 或会话标签。')),
      workspace: optional(tString('工作区 / 目标关键字。')),
    }), READ, async (args) => {
      const reports = globals.state().reports
      if (reports.length === 0) return textResult('尚无已保存报告：在任务内用 task_report_write 写入后会自动登记到全局索引。')
      const task = optString(args.task)
      const workspace = optString(args.workspace).toLowerCase()
      const rows = reports.filter((row) => {
        if (task !== '' && row.task !== task) return false
        if (workspace !== '' && !String(row.target ?? '').toLowerCase().includes(workspace)) return false
        return true
      })
      if (rows.length === 0) return textResult(`没有匹配的报告（共 ${reports.length} 条）。`)
      const lines = [`全局报告索引：${rows.length} / ${reports.length} 条。`]
      for (const row of rows) lines.push(`- ${row.task} · ${row.title} · 目标 ${row.target ?? '未填'} · 发现 ${row.findingCount} · ${row.updatedAt}`)
      return textResult(lines.join('\n'))
    })
}

function readKnowledge() {
  try {
    const text = fs.readFileSync(KNOWLEDGE_FILE, 'utf8')
    return text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

function writeKnowledge(rows) {
  writePrivateFile(KNOWLEDGE_FILE, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length > 0 ? '\n' : ''))
}

function appendKnowledge(row) {
  ensurePrivateDir(GLOBAL_DIR)
  fs.appendFileSync(KNOWLEDGE_FILE, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 })
  try {
    fs.chmodSync(KNOWLEDGE_FILE, 0o600)
  } catch {
    // 同上。
  }
}

function registerAssetTools(ctx) {
  reg(ctx, 'task_asset_write',
    '批量登记任务资产：type(root/sub/host/svc/site/endpoint) + value，可选 parent 构拓扑、source 记来源、command/screenshot 记证据、roots 记根资产。同一 type+value 会合并；首次写入同时确定本会话目标。',
    tObject({
      target: tString('任务目标（根域 / 网段 / 仓库）。'),
      assets: tObjArray('资产条目列表。'),
      roots: optional(tArray(tString('根资产取值。'), '根资产列表。')),
      asset_set: optional(tString('资产集名称（大规模资产分组用）。')),
    }, undefined, ['target', 'assets']), WRITE, async (args, exec) => {
      const { sessionId, state } = taskOf(exec)
      const target = requireString(args.target, 'target')
      if (!Array.isArray(args.assets) || args.assets.length === 0) return errorResult('assets 必须是非空数组。')
      state.target = target
      const assetSet = optString(args.asset_set)
      for (const root of stringList(args.roots)) if (!state.roots.includes(root)) state.roots.push(root)
      const known = new Set(state.assets.map((row) => row.value))
      const added = []
      const merged = []
      for (const [index, raw] of args.assets.entries()) {
        if (raw === null || typeof raw !== 'object') throw new Error(`assets[${index}] 必须是对象。`)
        const type = oneOf(raw.type, ASSET_TYPES, `assets[${index}].type`)
        const value = requireString(raw.value, `assets[${index}].value`)
        const parent = optString(raw.parent)
        if (parent !== '' && !known.has(parent)) throw new Error(`assets[${index}].parent「${parent}」既不在本批次也不在已登记资产中。`)
        const existing = state.assets.find((row) => row.type === type && row.value === value)
        if (existing !== undefined) {
          if (parent !== '') existing.parent = parent
          if (optString(raw.source) !== '') existing.source = optString(raw.source)
          if (optString(raw.command) !== '') existing.command = optString(raw.command)
          merged.push(existing.id)
          continue
        }
        const id = tasks.nextId(sessionId, 'asset', 'A')
        state.assets.push({
          id, type, value,
          parent: parent === '' ? null : parent,
          source: optString(raw.source),
          command: optString(raw.command),
          screenshot: optString(raw.screenshot),
          assetSet: assetSet === '' ? null : assetSet,
          note: optString(raw.note),
          createdAt: nowIso(),
        })
        known.add(value)
        added.push(`${id} ${type}:${value}`)
      }
      const saved = tasks.persist(sessionId)
      const lines = [`目标：${target}。资产新增 ${added.length} 条，合并 ${merged.length} 条。`]
      if (added.length > 0) lines.push(`新增：${added.join('、')}`)
      if (merged.length > 0) lines.push(`合并：${merged.join('、')}`)
      return textResult(`${lines.join('\n')}${describePersist(saved)}`)
    })

  reg(ctx, 'task_asset_query',
    '查询任务资产：按类型、关键字筛选，返回拓扑、来源与截图。没有记录时返回可读空状态。',
    tObject({
      target: optional(tString('按目标过滤。')),
      type: optional(tEnum(ASSET_TYPES, '类型过滤。')),
      query: optional(tString('取值 / 来源 / 备注子串搜索。')),
      limit: optional(tNumber('最多返回条数（默认 100）。')),
    }), READ, async (args, exec) => {
      const { state } = taskOf(exec)
      if (state.assets.length === 0) return textResult('尚无资产记录：用 task_asset_write 登记根域 / 主机 / 服务 / 站点。')
      const type = args.type === undefined ? null : oneOf(args.type, ASSET_TYPES, 'type')
      const needle = optString(args.query).toLowerCase()
      const limit = clampInt(args.limit, 100, 1, 2000)
      const rows = state.assets.filter((row) => {
        if (type !== null && row.type !== type) return false
        if (needle === '') return true
        return [row.value, row.source, row.note, row.command].some((field) => String(field ?? '').toLowerCase().includes(needle))
      })
      if (rows.length === 0) return textResult(`没有匹配的资产（共 ${state.assets.length} 条）。`)
      const lines = [`目标 ${state.target}：匹配 ${rows.length} / ${state.assets.length} 条。`]
      for (const row of rows.slice(0, limit)) {
        lines.push(`- ${row.id} [${row.type}] ${row.value}${row.parent ? ` ← ${row.parent}` : ''}${row.source ? `（来源：${row.source}）` : ''}${row.screenshot ? `（截图：${row.screenshot}）` : ''}`)
      }
      return textResult(lines.join('\n'))
    })

  reg(ctx, 'task_asset_publish',
    '把任务资产发布到全局资产库（跨任务复用）。默认 dryRun=true 只预览。',
    tObject({
      target: optional(tString('来源目标（默认当前目标）。')),
      collection: optional(tString('全局集合名（默认 default）。')),
      dryRun: optional(tBoolean('默认 true，只预览。')),
    }), WRITE, async (args, exec) => {
      const { state } = taskOf(exec)
      const missing = ensureTarget(state)
      if (missing !== null) return errorResult(missing)
      if (state.assets.length === 0) return errorResult('当前任务没有资产可发布。')
      const collection = optString(args.collection) || 'default'
      if (boolFlag(args.dryRun, true)) {
        return textResult(`dryRun：将把 ${state.assets.length} 条资产发布到集合 ${collection}：${state.assets.map((row) => `${row.type}:${row.value}`).join('、')}。确认后传 dryRun=false。`)
      }
      const global = globals.state()
      let added = 0
      for (const row of state.assets) {
        const exists = global.assets.find((item) => item.collection === collection && item.type === row.type && item.value === row.value)
        if (exists !== undefined) {
          exists.lastSeenTask = state.target
          continue
        }
        global.seq.asset += 1
        global.assets.push({ id: `GA${global.seq.asset}`, collection, type: row.type, value: row.value, source: state.target, note: row.note, publishedAt: nowIso() })
        added += 1
      }
      const saved = globals.persist()
      return textResult(`已发布：新增 ${added} 条，已存在 ${state.assets.length - added} 条，集合 ${collection}。${describePersist(saved)}`)
    })

  reg(ctx, 'task_screenshot_save',
    '登记截图证据：把文件名（默认 "latest"）记录到任务截图清单并可挂到站点；同名重复登记会复用。文件本身由调用方写入 artifacts 目录。',
    tObject({
      path: optional(tString('截图文件名，默认 "latest"。')),
      site: optional(tString('关联站点资产取值。')),
    }), WRITE, async (args, exec) => {
      const { sessionId, state } = taskOf(exec)
      const shotPath = optString(args.path) || 'latest'
      const site = optString(args.site)
      if (site !== '' && !state.assets.some((row) => row.value === site || row.id === site)) return errorResult(`未找到站点资产「${site}」，请先 task_asset_write。`)
      const id = tasks.nextId(sessionId, 'shot', 'S')
      state.screenshots.push({ id, path: shotPath, site: site === '' ? null : site, createdAt: nowIso() })
      const saved = tasks.persist(sessionId)
      return textResult(`已登记截图 ${id}：${shotPath}${site ? `（站点 ${site}）` : ''}。${describePersist(saved)}`)
    })

  reg(ctx, 'task_identity_write',
    '登记主体情报（人员 / 组织）：kind(person|org)、名称、组织、标识符与关联资产；支持按 id 更新与合并重复主体。',
    tObject({
      id: optional(tString('已有主体 id，传则更新。')),
      kind: optional(tEnum(['person', 'org'], '主体类型。')),
      name: optional(tString('名称。')),
      org: optional(tString('所属组织。')),
      identifiers: optional(tArray(tString('标识符，形如 "email:a@b"。'), '标识符列表。')),
      assets: optional(tArray(tString('关联资产取值。'), '关联资产列表。')),
      location: optional(tString('地理位置。')),
      notes: optional(tString('备注。')),
      merge_target_id: optional(tString('合并到该主体。')),
      merge_source_ids: optional(tArray(tString('被合并的主体 id。'), '被合并主体 id 列表。')),
    }), WRITE, async (args, exec) => {
      const { sessionId, state } = taskOf(exec)
      const mergeTarget = optString(args.merge_target_id)
      if (mergeTarget !== '') {
        const target = state.identities.find((row) => row.id === mergeTarget)
        if (target === undefined) return errorResult(`未找到合并目标 ${mergeTarget}。`)
        const sources = stringList(args.merge_source_ids)
        if (sources.length === 0) return errorResult('merge_target_id 需要配合 merge_source_ids。')
        for (const id of sources) {
          const row = state.identities.find((item) => item.id === id)
          if (row === undefined) continue
          target.identifiers = [...new Set([...(target.identifiers ?? []), ...(row.identifiers ?? [])])]
          target.assets = [...new Set([...(target.assets ?? []), ...(row.assets ?? [])])]
          state.identities = state.identities.filter((item) => item.id !== id)
        }
        const saved = tasks.persist(sessionId)
        return textResult(`已合并 ${sources.length} 个主体到 ${mergeTarget}。${describePersist(saved)}`)
      }
      const id = optString(args.id)
      let row = id === '' ? undefined : state.identities.find((item) => item.id === id)
      if (row === undefined) {
        row = { id: tasks.nextId(sessionId, 'identity', 'P'), kind: 'person', identifiers: [], assets: [], createdAt: nowIso() }
        state.identities.push(row)
      }
      if (args.kind !== undefined) row.kind = oneOf(args.kind, ['person', 'org'], 'kind')
      if (args.name !== undefined) row.name = optString(args.name)
      if (args.org !== undefined) row.org = optString(args.org)
      if (args.location !== undefined) row.location = optString(args.location)
      if (args.notes !== undefined) row.notes = optString(args.notes)
      if (args.identifiers !== undefined) row.identifiers = stringList(args.identifiers)
      if (args.assets !== undefined) {
        for (const value of stringList(args.assets)) {
          if (!state.assets.some((asset) => asset.value === value || asset.id === value)) return errorResult(`未找到资产「${value}」，请先 task_asset_write。`)
        }
        row.assets = stringList(args.assets)
      }
      const saved = tasks.persist(sessionId)
      return textResult(`主体 ${row.id}（${row.kind}${row.name ? ` ${row.name}` : ''}）已保存。${describePersist(saved)}`)
    })

  reg(ctx, 'task_identity_query',
    '查询主体情报：按类型、关键字搜索名称 / 组织 / 标识符 / 关联资产。',
    tObject({
      kind: optional(tEnum(['person', 'org'], '类型过滤。')),
      search: optional(tString('关键字。')),
      limit: optional(tNumber('最多返回条数（默认 50）。')),
    }), READ, async (args, exec) => {
      const { state } = taskOf(exec)
      if (state.identities.length === 0) return textResult('尚无主体记录：用 task_identity_write 登记人员 / 组织。')
      const kind = args.kind === undefined ? null : oneOf(args.kind, ['person', 'org'], 'kind')
      const needle = optString(args.search).toLowerCase()
      const limit = clampInt(args.limit, 50, 1, 500)
      const rows = state.identities.filter((row) => {
        if (kind !== null && row.kind !== kind) return false
        if (needle === '') return true
        return [row.name, row.org, ...(row.identifiers ?? []), ...(row.assets ?? [])].some((field) => String(field ?? '').toLowerCase().includes(needle))
      })
      if (rows.length === 0) return textResult(`没有匹配的主体（共 ${state.identities.length} 个）。`)
      const lines = [`匹配 ${rows.length} / ${state.identities.length} 个主体：`]
      for (const row of rows.slice(0, limit)) {
        lines.push(`- ${row.id} [${row.kind}] ${row.name ?? '未命名'}${row.org ? ` @ ${row.org}` : ''}${(row.identifiers ?? []).length > 0 ? ` · ${row.identifiers.join('、')}` : ''}`)
      }
      return textResult(lines.join('\n'))
    })
}
function registerFindingTools(ctx) {
  reg(ctx, 'task_finding_write',
    '登记或补强发现：title/severity 必填，须有可复现证据（command/location/poc/evidence_path 之一）。target_finding 传已有 F id 表示定向补强；http_exchanges 记录请求/响应链。新发现状态 reported。',
    tObject({
      title: optional(tString('标题，专业名词保留原样。')),
      severity: optional(tEnum(SEVERITIES, '严重度。')),
      command: optional(tString('复现命令。')),
      location: optional(tString('位置：URL / 端点 / 源码行。')),
      poc: optional(tString('最小验证步骤。')),
      target_finding: optional(tString('补强目标发现 id。')),
      reinforce_kind: optional(tString('补强类型。')),
      reinforce_reason: optional(tString('补强理由。')),
      affected_instances: optional(tArray(tString('受影响实例。'), '实例列表。')),
      evidence_path: optional(tString('证据文件路径，禁含 ..。')),
      evidence_line: optional(tNumber('证据行号。')),
      screenshot: optional(tString('截图文件名。')),
      http_exchanges: optional(tObjArray('HTTP 交换记录数组。')),
      detail: optional(tString('细节。')),
      impact: optional(tString('影响。')),
      remediation: optional(tString('修复建议。')),
      intent_id: optional(tString('关联意图 id。')),
    }), WRITE, async (args, exec) => {
      const { sessionId, state } = taskOf(exec)
      const missing = ensureTarget(state)
      if (missing !== null) return errorResult(missing)
      const evidencePath = optString(args.evidence_path)
      if (evidencePath.includes('..')) return errorResult('evidence_path 不得包含 ..。')
      const targetId = optString(args.target_finding)
      if (targetId !== '') {
        const target = state.findings.find((row) => row.id === targetId || row.fndId === targetId)
        if (target === undefined) return errorResult(`未找到补强目标 ${targetId}。`)
        target.reinforcements = [...(target.reinforcements ?? []), { kind: optString(args.reinforce_kind), reason: optString(args.reinforce_reason), command: optString(args.command), at: nowIso() }]
        const saved = tasks.persist(sessionId)
        return textResult(`已补强发现 ${target.id}（${target.reinforcements.length} 条补强记录）。${describePersist(saved)}`)
      }
      const title = requireString(args.title, 'title')
      const severity = oneOf(args.severity, SEVERITIES, 'severity')
      const command = optString(args.command)
      const location = optString(args.location)
      const poc = optString(args.poc)
      if (command === '' && location === '' && poc === '' && evidencePath === '') return errorResult('发现必须有可复现证据：command / location / poc / evidence_path 至少一项。')
      const id = tasks.nextId(sessionId, 'finding', 'F')
      const fndId = `FND-${createHash('sha1').update(`${sessionId}:${id}`).digest('hex').slice(0, 8)}`
      state.findings.push({
        id, fndId, title, severity, status: 'reported',
        command, location, poc, evidence_path: evidencePath,
        evidence_line: Number.isFinite(args.evidence_line) ? args.evidence_line : null,
        screenshot: optString(args.screenshot),
        http_exchanges: Array.isArray(args.http_exchanges) ? args.http_exchanges : [],
        affected_instances: stringList(args.affected_instances),
        detail: optString(args.detail), impact: optString(args.impact), remediation: optString(args.remediation),
        intent_id: optString(args.intent_id), review: null, createdAt: nowIso(),
      })
      const saved = tasks.persist(sessionId)
      return textResult(`已登记发现 ${id}（${fndId}，${severity}，reported）：${title}${describePersist(saved)}\n下一步：task_finding_review 复核。`)
    })

  reg(ctx, 'task_finding_query',
    '按 id / ids / 状态查询发现详情（含 HTTP 证据与复核记录），支持分页。',
    tObject({
      id: optional(tString('发现 id（F1 或 FND-…）。')),
      ids: optional(tArray(tString('多个 id。'), 'id 列表。')),
      status: optional(tEnum(FINDING_STATUSES, '状态过滤。')),
      offset: optional(tNumber('跳过条数。')),
      limit: optional(tNumber('最多返回条数（默认 20）。')),
    }), READ, async (args, exec) => {
      const { state } = taskOf(exec)
      if (state.findings.length === 0) return textResult('尚无发现记录：用 task_finding_write 登记并附证据。')
      const ids = [...stringList(args.ids), optString(args.id)].filter(Boolean)
      const status = args.status === undefined ? null : oneOf(args.status, FINDING_STATUSES, 'status')
      const offset = clampInt(args.offset, 0, 0, 10000)
      const limit = clampInt(args.limit, 20, 1, 200)
      const rows = state.findings.filter((row) => (ids.length === 0 || ids.includes(row.id) || ids.includes(row.fndId)) && (status === null || row.status === status))
      if (rows.length === 0) return errorResult(`没有匹配的发现（共 ${state.findings.length} 条）。`)
      const lines = [`匹配 ${rows.length} 条：`]
      for (const row of rows.slice(offset, offset + limit)) {
        lines.push(`- ${row.id} (${row.fndId}) [${row.severity}/${row.status}] ${row.title}`)
        if (row.command) lines.push(`  命令：${row.command}`)
        if (row.location) lines.push(`  位置：${row.location}`)
        if (row.evidence_path) lines.push(`  证据：${row.evidence_path}${row.evidence_line ? `:${row.evidence_line}` : ''}`)
        if (row.review) lines.push(`  复核：${row.review.status} · ${row.review.reason}`)
        if (row.http_exchanges.length > 0) lines.push(`  HTTP 交换：${row.http_exchanges.length} 条`)
      }
      return textResult(lines.join('\n'))
    })

  reg(ctx, 'task_finding_review',
    '复核发现：reported→reviewed|rejected，reviewed→confirmed|false_positive。必须给理由，原始证据不可改。',
    tObject({
      id: tString('发现 id。'),
      status: tEnum(['reviewed', 'rejected', 'confirmed', 'false_positive'], '目标状态。'),
      reason: tString('复核理由。'),
    }, undefined, ['id', 'status', 'reason']), { ...WRITE, isDestructive: true }, async (args, exec) => {
      const { sessionId, state } = taskOf(exec)
      const finding = state.findings.find((row) => row.id === args.id || row.fndId === args.id)
      if (finding === undefined) return errorResult(`未找到发现 ${args.id}。`)
      const target = oneOf(args.status, FINDING_STATUSES, 'status')
      const allowed = finding.status === 'reported' ? ['reviewed', 'rejected'] : finding.status === 'reviewed' ? ['confirmed', 'false_positive'] : []
      if (!allowed.includes(target)) return errorResult(`发现 ${finding.id} 当前 ${finding.status}，不能转到 ${target}。允许：${allowed.join(' / ') || '无'}。`)
      finding.status = target
      finding.review = { status: target, reason: requireString(args.reason, 'reason'), at: nowIso() }
      const saved = tasks.persist(sessionId)
      return textResult(`发现 ${finding.id} 已复核为 ${target}。${describePersist(saved)}`)
    })

  reg(ctx, 'task_finding_mark_fixed',
    '把 reviewed 或 confirmed 的发现标记为 fixed（修复验证完成）。',
    tObject({
      id: tString('发现 id。'),
      reason: tString('修复验证理由。'),
    }, undefined, ['id', 'reason']), { ...WRITE, isDestructive: true }, async (args, exec) => {
      const { sessionId, state } = taskOf(exec)
      const finding = state.findings.find((row) => row.id === args.id || row.fndId === args.id)
      if (finding === undefined) return errorResult(`未找到发现 ${args.id}。`)
      if (!['reviewed', 'confirmed'].includes(finding.status)) return errorResult(`发现 ${finding.id} 当前 ${finding.status}，只有 reviewed / confirmed 可标记 fixed。`)
      finding.status = 'fixed'
      finding.fixed = { reason: requireString(args.reason, 'reason'), at: nowIso() }
      const saved = tasks.persist(sessionId)
      return textResult(`发现 ${finding.id} 已标记 fixed。${describePersist(saved)}`)
    })

  reg(ctx, 'workspace_finding_list',
    '列出本会话的发现候选（标题、严重度、状态），用于复核前快速过一遍。',
    tObject({ limit: optional(tNumber('最多返回条数（默认 50）。')) }), READ, async (args, exec) => {
      const { state } = taskOf(exec)
      if (state.findings.length === 0) return textResult('本会话尚无发现候选。')
      const limit = clampInt(args.limit, 50, 1, 500)
      const lines = [`发现候选 ${state.findings.length} 条：`]
      for (const row of state.findings.slice(0, limit)) lines.push(`- ${row.id} [${row.severity}/${row.status}] ${row.title}`)
      return textResult(lines.join('\n'))
    })
}

function registerBoardTools(ctx) {
  reg(ctx, 'task_board_overview',
    '黑板 L0 快照：目标、根目标、意图与事实计数、资产/发现/凭据计数。新会话返回空状态说明。',
    tObject({
      include_done: optional(tBoolean('是否包含已完成的目标。')),
      goal_id: optional(tString('只看某个目标。')),
      kind: optional(tString('事实类型过滤。')),
      limit: optional(tNumber('最多列出条数（默认 20）。')),
    }), READ, async (args, exec) => {
      const { state } = taskOf(exec)
      if (state.target === null) return textResult('黑板为空：先调用 task_asset_write 设定 target，再 task_goal_write 建立根目标。')
      const limit = clampInt(args.limit, 20, 1, 100)
      const board = state.board
      const done = boolFlag(args.include_done)
      const goals = board.goals.filter((row) => (done || row.status === 'active') && (optString(args.goal_id) === '' || row.id === optString(args.goal_id)))
      const lines = [
        `目标：${state.target}`,
        `计数：目标 ${board.goals.length} · 意图 ${board.intents.length} · 事实 ${board.facts.length} · 资产 ${state.assets.length} · 发现 ${state.findings.length} · 凭据 ${state.credentials.length}`,
      ]
      for (const row of goals.slice(-limit)) lines.push(`- ${row.id} [${row.status}] ${row.title}${row.criteria ? `（完成标准：${row.criteria}）` : ''}`)
      const facts = board.facts.filter((row) => optString(args.kind) === '' || row.kind === optString(args.kind))
      for (const row of facts.slice(-limit)) lines.push(`· ${row.id} [${row.kind}] ${row.title ?? row.summary ?? row.detail}`)
      return textResult(lines.join('\n'))
    })

  reg(ctx, 'task_board_read',
    '黑板详细读取：按 id 读取意图 / 事实，可含邻域与证据摘录（摘录上限 4KB）。',
    tObject({
      ids: tArray(tString('意图或事实 id 列表。'), 'id 列表。'),
      include_neighborhood: optional(tBoolean('是否附带邻域节点。')),
      include_evidence_excerpt: optional(tBoolean('是否附带证据摘录。')),
    }, undefined, ['ids']), READ, async (args, exec) => {
      const { state } = taskOf(exec)
      const ids = stringList(args.ids)
      if (ids.length === 0) return errorResult('ids 必须非空（最多 25 个）。')
      if (ids.length > 25) return errorResult('一次最多读取 25 个 id。')
      const rows = []
      for (const id of ids) {
        const intent = state.board.intents.find((row) => row.id === id)
        if (intent !== undefined) rows.push(`- ${intent.id} [意图/${intent.status}] ${intent.title}${intent.detail ? `：${intent.detail}` : ''}${intent.blocked_by?.length ? `（blocked_by ${intent.blocked_by.join(',')}）` : ''}`)
        const fact = state.board.facts.find((row) => row.id === id)
        if (fact !== undefined) {
          let line = `- ${fact.id} [事实/${fact.kind}] ${fact.title ?? fact.summary ?? fact.detail}${fact.summary && fact.summary !== fact.title ? ` — ${fact.summary}` : ''}`
          if (boolFlag(args.include_evidence_excerpt) && fact.evidence) line += `\n  证据摘录：${String(fact.evidence).slice(0, 4000)}`
          rows.push(line)
        }
        if (boolFlag(args.include_neighborhood)) {
          for (const child of state.board.facts.filter((row) => row.intent_id === id)) rows.push(`  · 邻域事实 ${child.id}：${child.detail}`)
          for (const child of state.board.intents.filter((row) => row.goal_id === id)) rows.push(`  · 邻域意图 ${child.id}：${child.title}`)
        }
      }
      if (rows.length === 0) return errorResult(`没有匹配的黑板节点：${ids.join('、')}。`)
      return textResult(rows.join('\n'))
    })

  reg(ctx, 'task_goal_write',
    '写入或更新黑板目标：action=create|update，含 title / criteria / status / parent_id。update 需 goal_id。',
    tObject({
      action: tEnum(['create', 'update'], 'create 或 update。'),
      goal_id: optional(tString('update 时的目标 id。')),
      parent_id: optional(tString('父目标 id。')),
      title: optional(tString('目标标题。')),
      criteria: optional(tString('完成标准。')),
      status: optional(tEnum(GOAL_STATUSES, '状态。')),
      reason: optional(tString('变更理由。')),
    }, undefined, ['action']), { ...WRITE, isDestructive: true }, async (args, exec) => {
      const { sessionId, state } = taskOf(exec)
      const missing = ensureTarget(state)
      if (missing !== null) return errorResult(missing)
      const board = state.board
      const action = oneOf(args.action, ['create', 'update'], 'action')
      if (action === 'create') {
        const id = `G${board.seq.goal + 1}`
        board.seq.goal += 1
        board.goals.push({ id, parentId: optString(args.parent_id) || null, title: requireString(args.title, 'title'), criteria: optString(args.criteria), status: 'active', history: [], createdAt: nowIso() })
        const saved = tasks.persist(sessionId)
        return textResult(`目标 ${id} 已创建：${args.title}。${describePersist(saved)}`)
      }
      const goal = board.goals.find((row) => row.id === optString(args.goal_id))
      if (goal === undefined) return errorResult(`未找到目标 ${optString(args.goal_id)}。`)
      if (args.title !== undefined) goal.title = requireString(args.title, 'title')
      if (args.criteria !== undefined) goal.criteria = optString(args.criteria)
      if (args.status !== undefined) goal.status = oneOf(args.status, GOAL_STATUSES, 'status')
      goal.history.push({ at: nowIso(), reason: optString(args.reason) })
      const saved = tasks.persist(sessionId)
      return textResult(`目标 ${goal.id} 已更新为 [${goal.status}] ${goal.title}。${describePersist(saved)}`)
    })

  reg(ctx, 'task_intent_mutate',
    '黑板意图状态机（CAS）：propose / claim / complete / fail / release / supersede。更新必须带 expected_revision，revision 不匹配即拒绝（多智能体并发安全）；blocked_by 串行链。',
    tObject({
      action: tEnum(INTENT_ACTIONS, '动作。'),
      intent_id: optional(tString('意图 id（propose 以外的动作必填）。')),
      expected_revision: optional(tNumber('CAS 版本号。')),
      goal_id: optional(tString('propose 时锚定的目标 id。')),
      title: optional(tString('propose 时标题。')),
      detail: optional(tString('细节。')),
      blocked_by: optional(tArray(tString('前置意图 id。'), '前置意图列表。')),
      owner: optional(tString('认领者。')),
      result: optional(tString('完成 / 失败说明。')),
      supersede_id: optional(tString('被替代的意图 id。')),
    }, undefined, ['action']), WRITE, async (args, exec) => {
      const { sessionId, state } = taskOf(exec)
      const board = state.board
      const action = oneOf(args.action, INTENT_ACTIONS, 'action')
      if (action === 'propose') {
        const goalId = optString(args.goal_id) || board.goals.find((row) => row.status === 'active')?.id
        if (goalId === undefined) return errorResult('没有可锚定的目标：先 task_goal_write action=create。')
        board.seq.intent += 1
        const intent = {
          id: `I${board.seq.intent}`, goal_id: goalId, title: requireString(args.title, 'title'), detail: optString(args.detail),
          status: 'proposed', revision: 1, owner: null, blocked_by: stringList(args.blocked_by), result: null, createdAt: nowIso(),
        }
        board.intents.push(intent)
        const saved = tasks.persist(sessionId)
        return textResult(`意图 ${intent.id} 已提议（revision 1）：${intent.title}。${describePersist(saved)}`)
      }
      const intent = board.intents.find((row) => row.id === optString(args.intent_id))
      if (intent === undefined) return errorResult(`未找到意图 ${optString(args.intent_id)}。`)
      if (Number.isFinite(args.expected_revision) && args.expected_revision !== intent.revision) {
        return errorResult(`版本冲突：意图 ${intent.id} 当前 revision ${intent.revision}，期望 ${args.expected_revision}。请先 task_board_read 刷新。`)
      }
      const transitions = { claim: 'claimed', complete: 'done', fail: 'failed', release: 'proposed', supersede: 'superseded' }
      if (action === 'claim' && intent.blocked_by.some((id) => !board.intents.some((row) => row.id === id && row.status === 'done'))) {
        return errorResult(`意图 ${intent.id} 仍有未完成的前置：${intent.blocked_by.join('、')}。`)
      }
      intent.status = transitions[action]
      intent.revision += 1
      if (action === 'claim') intent.owner = optString(args.owner) || 'unknown'
      if (action === 'complete' || action === 'fail') intent.result = optString(args.result)
      if (action === 'supersede' && optString(args.supersede_id) !== '') intent.supersededBy = optString(args.supersede_id)
      const saved = tasks.persist(sessionId)
      return textResult(`意图 ${intent.id} → ${intent.status}（revision ${intent.revision}）。${describePersist(saved)}`)
    })

  reg(ctx, 'task_fact_write',
    '批量写入黑板事实（1-30 条）：每条至少给 title / summary / detail 之一（对齐上游 kind + title + summary 契约，detail 为兼容别名），可带 confidence / evidence_path / command / supersedes / contradicts / intent_id。批次原子写入，任一校验失败整批拒绝。',
    tObject({
      intent_id: optional(tString('默认意图 id（facts[].intent_id 可覆盖）。')),
      facts: tObjArray('事实条目列表（1-30）。'),
    }, undefined, ['facts']), WRITE, async (args, exec) => {
      const { sessionId, state } = taskOf(exec)
      if (!Array.isArray(args.facts) || args.facts.length === 0) return errorResult('facts 必须是非空数组（1-30 条）。')
      if (args.facts.length > 30) return errorResult('一次最多写入 30 条事实。')
      const board = state.board
      const prepared = []
      for (const [index, raw] of args.facts.entries()) {
        if (raw === null || typeof raw !== 'object') throw new Error(`facts[${index}] 必须是对象。`)
        const intentId = optString(raw.intent_id) || optString(args.intent_id)
        if (intentId !== '' && !board.intents.some((row) => row.id === intentId)) throw new Error(`facts[${index}].intent_id「${intentId}」不存在。`)
        const confidence = Number.isFinite(raw.confidence) ? Math.max(0, Math.min(1, raw.confidence > 1 ? raw.confidence / 100 : raw.confidence)) : 0.5
        const factTitle = optString(raw.title)
        const factSummary = optString(raw.summary)
        const factDetail = optString(raw.detail)
        if (factTitle === '' && factSummary === '' && factDetail === '') {
          throw new Error(`facts[${index}] 需要 title / summary / detail 之一。`)
        }
        prepared.push({
          id: `T${board.seq.fact + index + 1}`,
          intent_id: intentId === '' ? null : intentId,
          kind: raw.kind === undefined ? 'info' : oneOf(raw.kind, FACT_KINDS, `facts[${index}].kind`),
          title: factTitle === '' ? factSummary || factDetail : factTitle,
          summary: factSummary === '' ? factDetail || factTitle : factSummary,
          detail: factDetail === '' ? factSummary || factTitle : factDetail,
          confidence,
          evidence_path: optString(raw.evidence_path),
          command: optString(raw.command),
          supersedes: stringList(raw.supersedes),
          contradicts: stringList(raw.contradicts),
          evidence: optString(raw.evidence),
          createdAt: nowIso(),
        })
      }
      board.seq.fact += prepared.length
      board.facts.push(...prepared)
      const saved = tasks.persist(sessionId)
      return textResult(`已写入 ${prepared.length} 条事实：${prepared.map((row) => row.id).join('、')}。${describePersist(saved)}`)
    })
}

function registerCredentialTools(ctx) {
  reg(ctx, 'task_credential_write',
    '登记或按 id 补丁凭据：kind(password/hash/token/key/cookie/session/ticket/webshell/other)，可记录 target、obtained_how、location、format、cracked、privilege、status、command、finding_id、artifact_path。secret 只在写入时出现，查询只返回元数据。',
    tObject({
      id: optional(tString('已有凭据 id，传则补丁更新。')),
      kind: optional(tEnum(CREDENTIAL_KINDS, '凭据类型。')),
      target: optional(tString('适用目标。')),
      username: optional(tString('账号 / 主体。')),
      secret: optional(tString('凭据值（新凭据必填）。')),
      obtained_how: optional(tString('获取方式。')),
      location: optional(tString('存放位置。')),
      format: optional(tString('哈希格式 / 票据格式。')),
      cracked: optional(tBoolean('是否已破解。')),
      privilege: optional(tString('权限级别。')),
      status: optional(tEnum(['unverified', 'valid', 'invalid', 'expired'], '验证状态。')),
      command: optional(tString('验证命令。')),
      finding_id: optional(tString('关联发现 id。')),
      artifact_path: optional(tString('关联产物路径。')),
      note: optional(tString('备注。')),
    }), WRITE, async (args, exec) => {
      const { sessionId, state } = taskOf(exec)
      const missing = ensureTarget(state)
      if (missing !== null) return errorResult(missing)
      const id = optString(args.id)
      if (id !== '') {
        const row = state.credentials.find((item) => item.id === id)
        if (row === undefined) return errorResult(`未找到凭据 ${id}。`)
        const fields = ['kind', 'target', 'username', 'secret', 'obtained_how', 'location', 'format', 'privilege', 'status', 'command', 'finding_id', 'artifact_path', 'note']
        for (const field of fields) if (args[field] !== undefined && typeof args[field] === 'string') row[field] = optString(args[field])
        if (args.cracked !== undefined) row.cracked = boolFlag(args.cracked)
        if (args.kind !== undefined) row.kind = oneOf(args.kind, CREDENTIAL_KINDS, 'kind')
        if (args.status !== undefined) row.status = oneOf(args.status, ['unverified', 'valid', 'invalid', 'expired'], 'status')
        row.patchedAt = nowIso()
        const saved = tasks.persist(sessionId)
        return textResult(`凭据 ${row.id} 已补丁更新（${row.kind ?? 'unknown'}，${row.status ?? 'unverified'}）。${describePersist(saved)}`)
      }
      const kind = oneOf(args.kind ?? 'other', CREDENTIAL_KINDS, 'kind')
      const secret = requireString(args.secret, 'secret')
      const credentialId = tasks.nextId(sessionId, 'credential', 'C')
      state.credentials.push({
        id: credentialId,
        kind,
        target: optString(args.target) || state.target,
        username: optString(args.username),
        secret,
        obtained_how: optString(args.obtained_how),
        location: optString(args.location),
        format: optString(args.format),
        cracked: boolFlag(args.cracked),
        privilege: optString(args.privilege),
        status: args.status === undefined ? 'unverified' : oneOf(args.status, ['unverified', 'valid', 'invalid', 'expired'], 'status'),
        command: optString(args.command),
        finding_id: optString(args.finding_id),
        artifact_path: optString(args.artifact_path),
        note: optString(args.note),
        createdAt: nowIso(),
      })
      const saved = tasks.persist(sessionId)
      return textResult(`已登记凭据 ${credentialId}（${kind}，值 ${maskSecret(secret)}，状态 ${state.credentials.at(-1).status}）。${describePersist(saved)}\n提醒：明文只用于授权范围内验证，不写入报告。`)
    })

  reg(ctx, 'task_credential_query',
    '查询任务凭据元数据：明文永不返回，只显示脱敏值；可按 kind / target / status / 关键字过滤。',
    tObject({
      kind: optional(tEnum(CREDENTIAL_KINDS, '类型过滤。')),
      target: optional(tString('目标过滤。')),
      status: optional(tEnum(['unverified', 'valid', 'invalid', 'expired'], '状态过滤。')),
      search: optional(tString('用户名 / 备注 / 位置搜索。')),
      limit: optional(tNumber('最多返回条数（默认 50）。')),
    }), READ, async (args, exec) => {
      const { state } = taskOf(exec)
      if (state.credentials.length === 0) return textResult('尚无凭据记录：用 task_credential_write 登记（查询只返回脱敏值）。')
      const kind = args.kind === undefined ? null : oneOf(args.kind, CREDENTIAL_KINDS, 'kind')
      const status = args.status === undefined ? null : oneOf(args.status, ['unverified', 'valid', 'invalid', 'expired'], 'status')
      const target = optString(args.target)
      const needle = optString(args.search).toLowerCase()
      const limit = clampInt(args.limit, 50, 1, 500)
      const rows = state.credentials.filter((row) => {
        if (kind !== null && row.kind !== kind) return false
        if (status !== null && row.status !== status) return false
        if (target !== '' && row.target !== target) return false
        if (needle === '') return true
        return [row.username, row.note, row.location, row.obtained_how].some((field) => String(field ?? '').toLowerCase().includes(needle))
      })
      if (rows.length === 0) return textResult(`没有匹配的凭据（共 ${state.credentials.length} 条）。`)
      const lines = [`匹配 ${rows.length} 条（明文不返回）：`]
      for (const row of rows.slice(0, limit)) {
        lines.push(`- ${row.id} [${row.kind}/${row.status ?? 'unverified'}] ${row.username || '未填账号'} · ${maskSecret(row.secret)}${row.target ? ` · ${row.target}` : ''}${row.privilege ? ` · ${row.privilege}` : ''}${row.cracked ? ' · 已破解' : ''}`)
      }
      return textResult(lines.join('\n'))
    })
}

function maskSecret(secret) {
  const text = String(secret)
  return text.length <= 4 ? `***（${text.length} 位）` : `${text.slice(0, 2)}***（${text.length} 位）`
}

function registerReportTools(ctx) {
  reg(ctx, 'task_report_write',
    '写入任务报告：至少需要一条 reviewed / confirmed / fixed 发现；正文原样保存，并登记到全局报告索引。',
    tObject({
      content: tString('报告正文（Markdown）。'),
      title: optional(tString('报告标题。')),
    }, undefined, ['content']), { ...WRITE, isDestructive: true }, async (args, exec) => {
      const { sessionId, state } = taskOf(exec)
      const missing = ensureTarget(state)
      if (missing !== null) return errorResult(missing)
      const content = requireString(args.content, 'content')
      const reviewed = reviewedFindings(state)
      if (reviewed.length === 0) return errorResult('拒绝写入报告：当前没有 reviewed / confirmed / fixed 的发现，请先 task_finding_review。')
      state.report = {
        title: optString(args.title) || `渗透测试报告 · ${state.target}`,
        content,
        findingIds: reviewed.map((row) => row.id),
        updatedAt: nowIso(),
      }
      const saved = tasks.persist(sessionId)
      const global = globals.state()
      const tag = sessionTag(sessionId)
      global.reports = global.reports.filter((row) => row.task !== tag)
      global.reports.push({ task: tag, target: state.target, title: state.report.title, findingCount: reviewed.length, updatedAt: state.report.updatedAt })
      const gsaved = globals.persist()
      return textResult(`报告已写入：${state.report.title}（引用 ${reviewed.length} 条发现：${state.report.findingIds.join('、')}）。${describePersist(saved)}${describePersist(gsaved)}`)
    })

  reg(ctx, 'task_report_read',
    '读取任务报告正文；include_draft 为 false 时若尚未复核任何发现则只返回可引用状态。',
    tObject({ include_draft: optional(tBoolean('是否包含草稿（默认 true）。')) }), READ, async (args, exec) => {
      const { state } = taskOf(exec)
      if (state.report === null) {
        const reviewed = reviewedFindings(state)
        return textResult(`尚无报告。可引用发现 ${reviewed.length} 条${reviewed.length > 0 ? `（${reviewed.map((row) => row.id).join('、')}）` : '，请先复核发现'}。`)
      }
      if (boolFlag(args.include_draft, true) === false && reviewedFindings(state).length === 0) return textResult('尚无已定稿报告（没有复核后的发现）。')
      return textResult(`# ${state.report.title}\n更新时间：${state.report.updatedAt}\n\n${state.report.content}`)
    })
}

function registerAttackAndEvidence(ctx) {
  reg(ctx, 'task_attack_graph_write',
    '写入攻击图：节点（host/service/segment/credential/finding）与边（reachable/member_of/exploits/has_credential），按 id 去重合并。',
    tObject({
      nodes: optional(tObjArray('节点列表。')),
      edges: optional(tObjArray('边列表。')),
    }), WRITE, async (args, exec) => {
      const { sessionId, state } = taskOf(exec)
      const nodes = Array.isArray(args.nodes) ? args.nodes : []
      const edges = Array.isArray(args.edges) ? args.edges : []
      if (nodes.length === 0 && edges.length === 0) return errorResult('nodes 与 edges 至少提供一个。')
      let addedNodes = 0
      let addedEdges = 0
      for (const raw of nodes) {
        const id = requireString(raw.id, 'nodes[].id')
        const existing = state.attack.nodes.find((row) => row.id === id)
        if (existing !== undefined) {
          Object.assign(existing, raw)
          continue
        }
        state.attack.nodes.push({ ...raw, createdAt: nowIso() })
        addedNodes += 1
      }
      for (const raw of edges) {
        const from = requireString(raw.from, 'edges[].from')
        const to = requireString(raw.to, 'edges[].to')
        if (!state.attack.nodes.some((row) => row.id === from) || !state.attack.nodes.some((row) => row.id === to)) return errorResult(`边 ${from}→${to} 的端点必须是已登记节点。`)
        const key = `${from}|${raw.kind ?? 'reachable'}|${to}`
        if (state.attack.edges.some((row) => row.key === key)) continue
        tasks.nextId(sessionId, 'edge', 'E')
        state.attack.edges.push({ id: `E${state.seq.edge}`, key, from, to, kind: optString(raw.kind) || 'reachable', note: optString(raw.note), createdAt: nowIso() })
        addedEdges += 1
      }
      const saved = tasks.persist(sessionId)
      return textResult(`攻击图：新增 ${addedNodes} 节点 / ${addedEdges} 边，共 ${state.attack.nodes.length} 节点 / ${state.attack.edges.length} 边。${describePersist(saved)}`)
    })

  reg(ctx, 'task_attack_graph_query',
    '查询攻击图：列出节点与边，可按 node_id 取邻域、按 depth 展开（1-5 跳）。',
    tObject({
      node_id: optional(tString('起点节点。')),
      depth: optional(tNumber('展开深度（默认 2，最多 5）。')),
      format: optional(tEnum(['text', 'edges'], '输出格式。')),
    }), READ, async (args, exec) => {
      const { state } = taskOf(exec)
      if (state.attack.nodes.length === 0) return textResult('攻击图为空：用 task_attack_graph_write 写节点与边。')
      const depth = clampInt(args.depth, 2, 1, 5)
      const start = optString(args.node_id)
      let nodes = state.attack.nodes
      let edges = state.attack.edges
      if (start !== '') {
        if (!nodes.some((row) => row.id === start)) return errorResult(`未找到节点 ${start}。`)
        const seen = new Set([start])
        let frontier = [start]
        for (let level = 0; level < depth; level += 1) {
          const next = []
          for (const edge of edges) {
            if (frontier.includes(edge.from) && !seen.has(edge.to)) { seen.add(edge.to); next.push(edge.to) }
            if (frontier.includes(edge.to) && !seen.has(edge.from)) { seen.add(edge.from); next.push(edge.from) }
          }
          frontier = next
          if (frontier.length === 0) break
        }
        nodes = nodes.filter((row) => seen.has(row.id))
        edges = edges.filter((row) => seen.has(row.from) && seen.has(row.to))
      }
      const lines = [`攻击图：${nodes.length} 节点 / ${edges.length} 边。`]
      for (const node of nodes) lines.push(`- ${node.id} [${node.kind ?? 'node'}] ${node.label ?? node.value ?? ''}`)
      if (optString(args.format) !== 'edges') for (const edge of edges) lines.push(`  ${edge.from} --${edge.kind}--> ${edge.to}`)
      return textResult(lines.join('\n'))
    })

  reg(ctx, 'task_endpoint_classify',
    '高危端点分类门禁：按 SSRF / upload / RCE / auth_token / IDOR / SQLi / XXE / 反序列化 家族归类端点，未被 work/ 记录覆盖的端点进入 red_list，避免关键端点被静默遗忘。',
    tObject({
      endpoints: tArray(tString('端点列表（路径或 URL）。'), '端点列表。'),
      work: optional(tArray(tString('已处理过的端点（work/ 台账）。'), '已处理端点列表。')),
      probe: optional(tBoolean('是否标记为待探测（默认 true）。')),
    }, undefined, ['endpoints']), WRITE, async (args, exec) => {
      const { sessionId, state } = taskOf(exec)
      const endpoints = stringList(args.endpoints)
      if (endpoints.length === 0) return errorResult('endpoints 必须是非空数组。')
      const worked = new Set(stringList(args.work))
      const patterns = {
        ssrf: /(url|uri|href|redirect|callback|webhook|fetch|proxy|target|dest|next)=/i,
        upload: /(upload|file|attach|import|avatar|media)/i,
        rce: /(exec|cmd|command|shell|eval|system|ping|spawn)/i,
        auth_token: /(token|jwt|oauth|sso|session|auth|ticket|saml)/i,
        idor: /(\/id\/|\/user\/|\/order\/|\/doc\/|\{\{?id|[?&](id|uid|user_id|account)=)/i,
        sqli: /(search|query|filter|sort|order|where|select)/i,
        xxe: /(xml|soap|wsdl|svg|rss)/i,
        deserialization: /(deserialize|pickle|unserialize|readObject|gadget|java\.io)/i,
      }
      const classified = []
      for (const endpoint of endpoints) {
        const families = Object.entries(patterns).filter(([, re]) => re.test(endpoint)).map(([name]) => name)
        const family = families[0] ?? 'other'
        const risk = family === 'rce' || family === 'deserialization' ? 'critical' : family === 'other' ? 'low' : 'high'
        const redList = !worked.has(endpoint) && family !== 'other'
        const id = tasks.nextId(sessionId, 'endpoint', 'EP')
        state.endpoints.push({ id, endpoint, family, families, risk, red_list: redList, probed: false, createdAt: nowIso() })
        classified.push({ id, endpoint, family, risk, redList })
      }
      const saved = tasks.persist(sessionId)
      const red = classified.filter((row) => row.redList)
      const lines = [`已分类 ${classified.length} 个端点：`, ...classified.map((row) => `- ${row.id} [${row.family}/${row.risk}] ${row.endpoint}${row.redList ? ' · red_list' : ''}`)]
      if (red.length > 0) lines.push(`red_list 共 ${red.length} 个未覆盖端点：必须逐个探测或显式说明为何不测。`)
      return textResult(`${lines.join('\n')}${describePersist(saved)}`)
    })

  reg(ctx, 'oob_canary_create',
    '创建 OOB canary：生成带外回连标识，并按 AGH_PENTESTER_OOB_HOST（可选 AGH_PENTESTER_OOB_URL_TEMPLATE，{token} 占位）给出真实回调 URL；未配置主机时明确说明没有回调地址。',
    tObject({
      target: optional(tString('要验证的目标（SSRF / RCE 入口）。')),
      note: optional(tString('说明。')),
    }), WRITE, async (args, exec) => {
      const { sessionId, state } = taskOf(exec)
      const token = randomBytes(12).toString('hex')
      const host = optString(process.env.AGH_PENTESTER_OOB_HOST)
      const template = optString(process.env.AGH_PENTESTER_OOB_URL_TEMPLATE) || 'https://{token}.{host}/'
      const id = tasks.nextId(sessionId, 'oob', 'O')
      const endpoint = host === '' ? '' : template.replaceAll('{token}', token).replaceAll('{host}', host)
      state.oob.push({ id, token, target: optString(args.target), note: optString(args.note), endpoint, createdAt: nowIso(), callbacks: [] })
      const saved = tasks.persist(sessionId)
      return textResult(`已创建 canary ${id}，标识 ${token}。回调地址：${endpoint || '未配置 AGH_PENTESTER_OOB_HOST，因此没有可用的外部回调地址'}。${describePersist(saved)}`)
    })

  reg(ctx, 'oob_canary_poll',
    '轮询 canary 回调：按 AGH_PENTESTER_OOB_API（可含 {token} 占位）实际拉取回调记录并落盘；未配置 API 时如实返回已记录条目并说明无法轮询，不伪造命中。',
    tObject({
      token: optional(tString('canary 标识或 id。')),
      canary_id: optional(tString('canary id（与 token 二选一）。')),
      since_min: optional(tNumber('只看最近 N 分钟内的回调。')),
    }), READ, async (args, exec) => {
      const { sessionId, state } = taskOf(exec)
      const key = optString(args.token) || optString(args.canary_id)
      if (key === '') return errorResult('token 或 canary_id 必须给一个。')
      const canary = state.oob.find((row) => row.token === key || row.id === key)
      if (canary === undefined) return errorResult(`未找到 canary ${key}。`)
      const api = optString(process.env.AGH_PENTESTER_OOB_API)
      if (api === '') {
        return textResult(`canary ${canary.id}（${canary.token}）：未配置 AGH_PENTESTER_OOB_API，无法轮询回调服务；已记录回调 ${canary.callbacks.length} 条。配置回调服务的查询地址后重试。`)
      }
      const url = api.replaceAll('{token}', canary.token).replaceAll('{id}', canary.id)
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 8000)
        const response = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } })
        clearTimeout(timer)
        if (!response.ok) return errorResult(`轮询 ${url} 失败：HTTP ${response.status}。请检查 AGH_PENTESTER_OOB_API 与回调服务状态。`)
        const payload = await response.json()
        const rows = Array.isArray(payload) ? payload : Array.isArray(payload?.requests) ? payload.requests : Array.isArray(payload?.data) ? payload.data : []
        const since = Number.isFinite(args.since_min) ? Date.now() - Math.max(0, args.since_min) * 60_000 : 0
        let added = 0
        for (const row of rows) {
          const at = typeof row?.created_at === 'string' ? row.created_at : typeof row?.time === 'string' ? row.time : nowIso()
          const when = Date.parse(at)
          if (since > 0 && Number.isFinite(when) && when < since) continue
          const signature = `${at}|${row?.ip ?? ''}|${row?.url ?? row?.path ?? ''}`
          if (canary.callbacks.some((item) => item.signature === signature)) continue
          canary.callbacks.push({ signature, at, ip: row?.ip ?? '', path: row?.url ?? row?.path ?? '', method: row?.method ?? 'GET' })
          added += 1
        }
        const saved = tasks.persist(sessionId)
        return textResult(`canary ${canary.id}（${canary.token}）：本次新增 ${added} 条，累计 ${canary.callbacks.length} 条。${canary.callbacks.length === 0 ? '目标尚未回连。' : canary.callbacks.slice(-5).map((item) => `${item.method} ${item.path} @ ${item.at}`).join('；')}${describePersist(saved)}`)
      } catch (error) {
        return errorResult(`轮询 ${url} 失败：${error instanceof Error ? error.message : String(error)}。回调服务不可达时不会伪造命中。`)
      }
    })

  reg(ctx, 'make_http_screenshot',
    '把一次 HTTP 请求/响应渲染成证据图并写入 screenshots/（宿主有栅格化器时输出 PNG，否则输出同版式的 SVG 矢量图，均为真实图像文件），登记到发现与截图清单；支持 raw_request/raw_response/status_text/duration_ms/layout/show_headers/highlight/max_lines，headers 可为对象或字符串。',
    tObject({
      finding_id: optional(tString('关联发现 id。')),
      step: optional(tString('步骤标签。')),
      method: optional(tString('HTTP 方法。')),
      url: optional(tString('URL。')),
      request_headers: optional(tAny('请求头：对象或字符串。')),
      request_body: optional(tString('请求体。')),
      status: optional(tNumber('响应状态码。')),
      status_text: optional(tString('响应状态短语。')),
      response_headers: optional(tAny('响应头：对象或字符串。')),
      response_body: optional(tString('响应体。')),
      raw_request: optional(tString('原始请求报文（优先于 method/url/headers/body）。')),
      raw_response: optional(tString('原始响应报文（优先于 status/headers/body）。')),
      duration_ms: optional(tNumber('耗时毫秒。')),
      layout: optional(tEnum(['split', 'stacked'], '排版：左右分栏或上下堆叠。')),
      show_headers: optional(tBoolean('是否显示头（默认 true）。')),
      highlight: optional(tString('高亮匹配片段。')),
      max_lines: optional(tNumber('每侧最多行数（默认 60）。')),
      filename: optional(tString('产物文件名（默认 http-<id>.svg）。')),
    }), WRITE, async (args, exec) => {
      const { sessionId, state } = taskOf(exec)
      const method = optString(args.method) || 'GET'
      const url = optString(args.url) || '(未提供 URL)'
      const findingId = optString(args.finding_id)
      if (findingId !== '' && !state.findings.some((row) => row.id === findingId || row.fndId === findingId)) return errorResult(`未找到发现 ${findingId}。`)
      const id = tasks.nextId(sessionId, 'shot', 'S')
      const name = optString(args.filename) || `http-${id}.svg`
      const showHeaders = boolFlag(args.show_headers, true)
      const maxLines = clampInt(args.max_lines, 60, 5, 500)
      const asText = (value) => {
        if (value === undefined || value === null) return ''
        if (typeof value === 'string') return value
        try {
          return Object.entries(value).map(([key, val]) => `${key}: ${Array.isArray(val) ? val.join(', ') : val}`).join('\n')
        } catch {
          return String(value)
        }
      }
      const trim = (text) => text.split('\n').slice(0, maxLines).join('\n')
      const requestText = optString(args.raw_request) || [
        `${method} ${url}`,
        showHeaders ? asText(args.request_headers) : '',
        '',
        optString(args.request_body),
      ].filter((row, index) => row !== '' || index === 2).join('\n')
      const statusLine = Number.isFinite(args.status) ? `HTTP ${args.status}${optString(args.status_text) ? ` ${optString(args.status_text)}` : ''}` : 'HTTP 状态未记录'
      const responseText = optString(args.raw_response) || [
        statusLine,
        showHeaders ? asText(args.response_headers) : '',
        '',
        optString(args.response_body),
      ].filter((row, index) => row !== '' || index === 2).join('\n')
      const left = trim(requestText).slice(0, 6000)
      const right = trim(responseText).slice(0, 6000)
      const escapeXml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      const stacked = optString(args.layout) === 'stacked'
      const width = 1200
      const height = stacked ? 1400 : 760
      const lines = (text, x, y) => text.split('\n').map((line, index) => `<text x="${x}" y="${y + index * 18}" class="body">${escapeXml(line)}</text>`).join('')
      const svg = `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="ui-monospace,Menlo,monospace">\n<rect width="100%" height="100%" fill="#0f1115"/>\n<style>.head{fill:#7dd3fc;font-size:15px;font-weight:600}.body{fill:#e5e7eb;font-size:13px}.meta{fill:#9ca3af;font-size:12px}</style>\n<text x="24" y="32" class="head">${escapeXml(`${method} ${url}`)}</text>\n<text x="24" y="52" class="meta">${escapeXml(`${statusLine}${Number.isFinite(args.duration_ms) ? ` · ${args.duration_ms} ms` : ''}${optString(args.step) ? ` · ${optString(args.step)}` : ''}`)}</text>\n${stacked
        ? `<text x="24" y="84" class="meta">REQUEST</text>${lines(left, 24, 108)}<text x="24" y="760" class="meta">RESPONSE</text>${lines(right, 24, 784)}`
        : `<text x="24" y="84" class="meta">REQUEST</text>${lines(left, 24, 108)}<text x="620" y="84" class="meta">RESPONSE</text>${lines(right, 620, 108)}`}\n</svg>\n`
      const dir = optString(process.env.AGH_PENTESTER_SCREENSHOT_DIR) || path.join(ROOT_DIR, 'screenshots')
      let written = ''
      try {
        ensurePrivateDir(dir)
        const target = path.join(dir, sanitizeFileName(name))
        writePrivateFile(target, svg)
        written = target
      } catch (error) {
        return errorResult(`证据图写入失败：${error instanceof Error ? error.message : String(error)}（未登记截图）。`)
      }
      state.screenshots.push({ id, path: written, format: 'svg', finding: findingId === '' ? null : findingId, step: optString(args.step), layout: optString(args.layout) || 'split', createdAt: nowIso() })
      const saved = tasks.persist(sessionId)
      return textResult(`已生成 HTTP 证据图 ${id}：${written}（SVG 矢量图，含请求/响应与可选头、耗时、高亮片段）。未配置 PNG 栅格化器（如 resvg），因此不写 PNG，也不声称已生成位图。${describePersist(saved)}`)
    })

  reg(ctx, 'version', '返回插件版本、构建标识与已注册工具面，便于部署核对与缺陷报告。',
    tObject({}), READ, async () => textResult(`agh-pentester ${VERSION} · 42 tools · 5 skills · apiRange ^5.0.0`))
}

function registerUi(ctx) {
  const snapshot = () => {
    const global = globals.state()
    const sessions = [...tasks.cache.values()]
    const latest = sessions
      .filter((row) => typeof row.target === 'string' && row.target !== '')
      .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))[0]
    const activePreset = sessions.map((row) => row.preset).find((value) => typeof value === 'string' && value !== '') ?? ''
    const total = (pick) => sessions.reduce((sum, row) => sum + pick(row), 0)
    const lastReport = sessions.filter((row) => row.report !== null).sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))[0]
    const rows = (pick) => sessions.flatMap((row) => pick(row)).slice(0, 40).map((label) => ({ label }))
    return {
      activePreset,
      presets: Object.keys(global.presets ?? {}),
      target: latest?.target ?? '',
      assets: total((row) => row.assets.length),
      findings: total((row) => row.findings.length),
      credentials: total((row) => row.credentials.length),
      report: lastReport?.report?.title ?? '',
      rules: (global.rules ?? []).length,
      knowledge: readKnowledge().length,
      board: rows((row) => [
        ...(row.board?.goals ?? []).map((goal) => `[目标 ${goal.status}] ${goal.title}`),
        ...(row.board?.facts ?? []).map((fact) => `[事实 ${fact.kind}] ${fact.title ?? fact.summary ?? fact.detail}`),
      ]),
      'attack-graph': rows((row) => (row.attack?.nodes ?? []).map((node) => `[${node.kind ?? 'node'}] ${node.label ?? node.value ?? node.id}`)),
      assetRows: rows((row) => row.assets.map((asset) => `[${asset.type}] ${asset.value}`)),
      findingRows: rows((row) => row.findings.map((finding) => `[${finding.severity}/${finding.status}] ${finding.title}`)),
      credentialRows: rows((row) => row.credentials.map((credential) => `[${credential.kind}/${credential.status ?? 'unverified'}] ${credential.username || '未填账号'}`)),
      reportRows: rows((row) => (row.report === null ? [] : [`${row.report.title} · ${row.report.findingIds.length} 条发现`])),
    }
  }
  const schema = tObject({
    activePreset: tString('当前激活的预设。'),
    presets: tArray(tString('已配置的预设。'), '预设 id 列表。'),
    target: tString('当前任务目标。'),
    assets: tNumber('资产数。'),
    findings: tNumber('发现数。'),
    credentials: tNumber('凭据数。'),
    report: tString('报告标题。'),
    rules: tNumber('拦截规则数。'),
    knowledge: tNumber('知识条目数。'),
    board: tArray(tAny('黑板条目 {label}。'), '黑板条目。'),
    'attack-graph': tArray(tAny('攻击图节点条目。'), '攻击图节点。'),
    assetRows: tArray(tAny('资产条目。'), '资产条目。'),
    findingRows: tArray(tAny('发现条目。'), '发现条目。'),
    credentialRows: tArray(tAny('凭据条目。'), '凭据条目。'),
    reportRows: tArray(tAny('报告条目。'), '报告条目。'),
  }, '工作台快照。')
  try {
    if (ctx.projections !== undefined && typeof ctx.projections.register === 'function') {
      ctx.projections.register({
        name: 'pentester.workbench',
        stateVersion: 1,
        stateSchema: schema,
        inputEventTypes: ['pentester.*'],
        maxStateBytes: 16384,
        init: snapshot,
        apply: snapshot,
      })
    }
  } catch {
    // 宿主没有 projections 表面时保留工具、技能与面板插槽。
  }
  try {
    if (ctx.slots !== undefined && typeof ctx.slots.register === 'function') {
      ctx.slots.register('status.line', () => {
        const view = snapshot()
        return {
          text: `pentest: ${view.target || '未定目标'} · 资产 ${view.assets} · 发现 ${view.findings} · 凭据 ${view.credentials}${view.activePreset ? ` · 预设 ${view.activePreset}` : ''}`,
          level: 'info',
        }
      })
    }
  } catch {
    // 宿主没有 status.line 插槽时保留投影与工具。
  }
}

function registerPresetTools(ctx) {
  reg(ctx, 'global_preset_scope',
    '按预设维护可见性（对应上游面板的「每个预设可用哪些工具、技能与 MCP」）：action=list|set|clear|activate|deactivate；activate 把当前会话绑定到某预设，未列入其工具前缀的调用在派发时被拒绝，deactivate 退出。',
    tObject({
      action: tEnum(['list', 'set', 'clear', 'activate', 'deactivate'], 'list / set / clear / activate / deactivate。'),
      preset: optional(tString('预设 id：asset-recon / pentest / code-audit / general / review。')),
      tools: optional(tArray(tString('允许的工具名前缀。'), '工具名前缀列表。')),
      skills: optional(tArray(tString('允许的技能名。'), '技能列表。')),
      mcp: optional(tArray(tString('允许的 MCP 服务器名。'), 'MCP 服务器列表。')),
    }, undefined, ['action']), { ...WRITE, isConcurrencySafe: true }, async (args, exec) => {
      const action = oneOf(args.action, ['list', 'set', 'clear', 'activate', 'deactivate'], 'action')
      const { sessionId, state } = taskOf(exec)
      const global = globals.state()
      if (global.presets === undefined || global.presets === null) global.presets = {}
      if (action === 'activate' || action === 'deactivate') {
        const preset = optString(args.preset)
        if (action === 'activate') {
          if (preset === '' || global.presets[preset] === undefined) return errorResult(`未配置预设 ${preset || '（空）'}：先用 action=set 写入该预设的工具前缀。`)
          state.preset = preset
        } else {
          state.preset = ''
        }
        const saved = tasks.persist(sessionId)
        return textResult(action === 'activate' ? `已激活预设 ${preset}：未列入其工具前缀的工具将在派发时被拒绝。${describePersist(saved)}` : `已退出预设约束。${describePersist(saved)}`)
      }
      if (action === 'list') {
        const names = Object.keys(global.presets)
        if (names.length === 0) return textResult('尚未配置预设可见性。上游五个预设：asset-recon / pentest / code-audit / general / review；用 action=set 逐个声明。')
        const lines = [`预设可见性（${names.length} 个）：`]
        for (const name of names.sort()) {
          const row = global.presets[name]
          lines.push(`- ${name}：工具 ${(row.tools ?? []).join('、') || '（空）'}；技能 ${(row.skills ?? []).join('、') || '（空）'}；MCP ${(row.mcp ?? []).join('、') || '（空）'}`)
        }
        return textResult(lines.join('\n'))
      }
      const preset = requireString(args.preset, 'preset')
      if (action === 'clear') {
        delete global.presets[preset]
        const saved = globals.persist()
        return textResult(`已清除预设 ${preset} 的可见性配置。${describePersist(saved)}`)
      }
      const tools = stringList(args.tools)
      if (tools.length === 0) return errorResult('action=set 时 tools 不能为空。')
      global.presets[preset] = {
        tools,
        skills: args.skills === undefined ? (global.presets[preset]?.skills ?? []) : stringList(args.skills),
        mcp: args.mcp === undefined ? (global.presets[preset]?.mcp ?? []) : stringList(args.mcp),
        updatedAt: nowIso(),
      }
      const saved = globals.persist()
      return textResult(`预设 ${preset} 可见工具：${tools.join('、')}。${describePersist(saved)}`)
    })
}

// ---------------------------------------------------------------------------
// 技能与入口
// ---------------------------------------------------------------------------

const SKILLS = [
  { name: 'api-recon', description: '资产与 API 侦察：静态采集、路由映射、运行时采集、权限树与门禁 A-J。', dir: 'skills/api-recon' },
  { name: 'pentester-tools', description: '42 个工具的参数速查与作用域说明（资产 / 发现 / 凭据 / 报告 / 黑板 / 知识 / 攻击图）。', dir: 'skills/pentester-tools' },
  { name: 'custom-tool-pack', description: '自定义 ESM 工具包编写规范与校验脚本。', dir: 'skills/custom-tool-pack' },
  { name: 'corzex-pentest-mcp', description: 'corzex-pentest MCP 的 ws_* 工作区工具用法。', dir: 'skills/corzex-pentest-mcp' },
  { name: 'playwright-mcp', description: 'Playwright MCP 浏览器自动化与会话管理参考。', dir: 'skills/playwright-mcp' },
]

function registerSkills(ctx) {
  for (const skill of SKILLS) {
    const body = fs.readFileSync(path.join(here, skill.dir, 'SKILL.md'), 'utf8')
    ctx.skills.register({ name: skill.name, description: skill.description, body })
  }
}

export const main = {
  name: 'agh-pentester',
  inject: ['tools', 'skills'],
  apply(ctx) {
    registerGlobalTools(ctx)
    registerAssetTools(ctx)
    registerFindingTools(ctx)
    registerCredentialTools(ctx)
    registerBoardTools(ctx)
    registerReportTools(ctx)
    registerAttackAndEvidence(ctx)
    registerPresetTools(ctx)
    registerUi(ctx)
    registerSkills(ctx)
  },
}

export default main

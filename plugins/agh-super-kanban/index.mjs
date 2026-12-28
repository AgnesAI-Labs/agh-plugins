/**
 * AGH 社区插件：任务看板（super-kanban）。
 *
 * 上游把看板做成一套浏览器界面加 HTTP 服务。社区插件映射到 AGH 原生面：
 *   - ctx.tools     九个看板工具（查看看板、建卡、更新、验收、复核、会话导入、
 *                   子任务、证据、备份导出）
 *   - ctx.skills    内置 super-kanban 技能说明
 *   - ctx.projections  记录看板活动，浏览器侧据此刷新
 *   - slots / clientDescriptors  浏览器看板面板
 *
 * 卡片模型保留上游 CONTRACT v2 的语义字段：goal、origin、sessions、evidence、
 * ai 研判、acceptedAt、deliverySeries、subtasks、artifacts、lockedFields、
 * followUpDate、archived、review、history。状态四档 backlog / in_progress /
 * blocked / done，优先级 P0–P3 与上游一致。数据以 JSON 原子落盘（会话工作目录下的
 * `.agh-super-kanban/`），并按日保留备份；所有失败都以 { content, isError: true }
 * 返回可读说明。
 */

import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const SKILL_BODY = readFileSync(path.join(here, 'SKILL.md'), 'utf8')

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const STATUSES = ['backlog', 'in_progress', 'blocked', 'done']
const STATUS_LABELS = { backlog: '待办', in_progress: '进行中', blocked: '受阻', done: '已完成' }
const PRIORITIES = ['P0', 'P1', 'P2', 'P3']
const ORIGINS = ['auto', 'manual', 'auto+edited']
const CREATION_SOURCES = ['manual', 'local-tool', 'rules', 'llm']
const EVIDENCE_KINDS = ['user', 'assistant', 'todo', 'tool', 'artifact', 'error', 'deliverable']
const VERDICTS = ['pending', 'passed', 'failed']
const ACCEPTANCE_ENGINES = ['llm', 'rules', 'manual']
const STORE_VERSION = 2
const TITLE_LIMIT = 200
const TEXT_LIMIT = 2000
const NOTE_LIMIT = 160
const HISTORY_LIMIT = 20
const EVIDENCE_LIMIT = 8
const ISSUE_LIMIT = 5
const NEXT_STEP_LIMIT = 5
const SUBTASK_LIMIT = 100
const KEY_FACT_LIMIT = 6
const BACKUP_KEEP_DAYS = 14
const STALE_DEFAULT_DAYS = 7
const PROJECTION_NAME = 'agh.super.kanban.board'

/* ------------------------------ 参数模式 ------------------------------ */

function opt(schema) {
  return { ...schema, [Optional]: 'Optional' }
}

function str(description, extra = {}) {
  return { [Kind]: 'String', type: 'string', description, ...extra }
}

function int(description, extra = {}) {
  return { [Kind]: 'Integer', type: 'integer', description, ...extra }
}

function bool(description) {
  return { [Kind]: 'Boolean', type: 'boolean', description }
}

function enumStr(description, values) {
  return { [Kind]: 'String', type: 'string', enum: values, description }
}

function strArray(description) {
  return { [Kind]: 'Array', type: 'array', items: { [Kind]: 'String', type: 'string' }, description }
}

function objArray(description, properties, required) {
  return {
    [Kind]: 'Array',
    type: 'array',
    description,
    items: objectSchema(properties, required),
  }
}

function objectSchema(properties, required = []) {
  return {
    [Kind]: 'Object',
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length === 0 ? {} : { required }),
  }
}

function text(value) {
  return { content: [{ type: 'text', text: value }] }
}

function failure(value) {
  return { content: [{ type: 'text', text: value }], isError: true }
}

/* -------------------------------- 存储 -------------------------------- */

let hostWorkspaceDir = ''

/**
 * 看板状态写在宿主报告的会话工作目录下（`ctx.self.info.cwd`），目录名 `.agh-super-kanban`。
 * 宿主没有报告工作目录时退回进程工作目录。插件不读取 AGH_HOME 或 ~/.agh，
 * 因此不会碰到宿主自身的配置、凭据或其他会话的数据。
 */
function dataDir() {
  const base = hostWorkspaceDir || process.cwd()
  return path.join(base, '.agh-super-kanban')
}

function stateFile() {
  return path.join(dataDir(), 'state.json')
}

function backupDir() {
  return path.join(dataDir(), 'backups')
}

function emptyBoard() {
  return { version: STORE_VERSION, savedAt: null, seq: 0, tasks: [] }
}

function cleanText(value, limit = TEXT_LIMIT) {
  if (typeof value !== 'string') return ''
  const trimmed = value.replace(/\s+/g, ' ').trim()
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}…` : trimmed
}

function cleanDate(value) {
  const raw = cleanText(value, 40)
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : ''
}

function cleanList(list, limit, itemLimit = NOTE_LIMIT) {
  if (!Array.isArray(list)) return []
  return list.map((item) => cleanText(item, itemLimit)).filter(Boolean).slice(0, limit)
}

function integrateProgress(task) {
  const status = STATUSES.includes(task.status) ? task.status : 'backlog'
  if (status === 'done') return 100
  if (status === 'backlog') return 0
  if (Array.isArray(task.subtasks) && task.subtasks.length > 0) {
    const done = task.subtasks.filter((item) => item && item.done === true).length
    return Math.round((done / task.subtasks.length) * 100)
  }
  return Number.isFinite(task.progress) ? Math.max(0, Math.min(100, Math.round(task.progress))) : 0
}

function normalizeEvidence(items) {
  if (!Array.isArray(items)) return []
  const out = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const quoted = cleanText(item.quote, NOTE_LIMIT)
    const body = cleanText(item.text, 200) || quoted
    if (!body) continue
    out.push({
      id: typeof item.id === 'string' && item.id ? item.id : `e_${randomUUID().slice(0, 8)}`,
      kind: EVIDENCE_KINDS.includes(item.kind) ? item.kind : 'assistant',
      text: body,
      quote: quoted,
      seq: Number.isInteger(item.seq) && item.seq > 0 ? item.seq : null,
      time: Number.isFinite(item.time) ? item.time : null,
      sessionId: cleanText(item.sessionId, 120),
      sessionTitle: cleanText(item.sessionTitle, 120),
    })
    if (out.length >= EVIDENCE_LIMIT) break
  }
  return out
}

function normalizeIssues(items) {
  if (!Array.isArray(items)) return []
  const out = []
  for (const item of items) {
    const entry = typeof item === 'string' ? { text: item } : item
    if (!entry || typeof entry !== 'object') continue
    const body = cleanText(entry.text, NOTE_LIMIT)
    if (!body) continue
    out.push({
      id: typeof entry.id === 'string' && entry.id ? entry.id : `i_${randomUUID().slice(0, 8)}`,
      text: body,
      severity: ['high', 'medium', 'low'].includes(entry.severity) ? entry.severity : 'medium',
      sessionId: cleanText(entry.sessionId, 120),
      seq: Number.isInteger(entry.seq) && entry.seq > 0 ? entry.seq : null,
    })
    if (out.length >= ISSUE_LIMIT) break
  }
  return out
}

function normalizeSubtasks(items) {
  if (!Array.isArray(items)) return []
  const out = []
  for (const item of items) {
    const entry = typeof item === 'string' ? { text: item } : item
    if (!entry || typeof entry !== 'object') continue
    const body = cleanText(entry.text, 60)
    if (!body) continue
    out.push({
      id: typeof entry.id === 'string' && entry.id ? entry.id : `s_${randomUUID().slice(0, 8)}`,
      text: body,
      done: entry.done === true,
      source: ['ai', 'todo', 'manual'].includes(entry.source) ? entry.source : 'manual',
      seq: Number.isInteger(entry.seq) && entry.seq > 0 ? entry.seq : null,
    })
    if (out.length >= SUBTASK_LIMIT) break
  }
  return out
}

function normalizeGoal(goal) {
  if (typeof goal === 'string') return { text: cleanText(goal), status: 'active', source: 'task' }
  if (!goal || typeof goal !== 'object') return { text: '', status: 'none', source: 'task' }
  return {
    text: cleanText(goal.text),
    status: ['active', 'done', 'none'].includes(goal.status) ? goal.status : 'active',
    source: ['session', 'task'].includes(goal.source) ? goal.source : 'task',
  }
}

function normalizeAi(ai) {
  if (!ai || typeof ai !== 'object') return null
  return {
    analyzedAt: typeof ai.analyzedAt === 'string' ? ai.analyzedAt : new Date().toISOString(),
    model: cleanText(ai.model, 80),
    provider: cleanText(ai.provider, 80) || null,
    confidence: Number.isFinite(ai.confidence) ? Math.max(0, Math.min(1, ai.confidence)) : null,
    reason: cleanText(ai.reason, 200),
    engine: ai.engine === 'llm' ? 'llm' : 'rules',
  }
}

function normalizeDeliverySeries(series) {
  if (!Array.isArray(series)) return []
  const out = []
  for (const item of series) {
    if (!item || typeof item !== 'object') continue
    const key = cleanText(item.key, 80)
    if (!key) continue
    const versions = Array.isArray(item.versions)
      ? item.versions.slice(-20).map((version) => ({
          version: cleanText(version?.version, 40),
          at: typeof version?.at === 'string' ? version.at : new Date().toISOString(),
          digest: cleanText(version?.digest, 100),
          verdict: VERDICTS.includes(version?.verdict) ? version.verdict : 'pending',
        }))
      : []
    out.push({ key, versions })
    if (out.length >= 12) break
  }
  return out
}

function normalizeHistory(history) {
  if (!Array.isArray(history)) return []
  return history
    .filter((entry) => entry && typeof entry === 'object')
    .slice(-HISTORY_LIMIT)
    .map((entry) => ({
      at: typeof entry.at === 'string' ? entry.at : new Date().toISOString(),
      kind: ['create', 'status', 'progress', 'edit', 'archive', 'merge', 'ai', 'accept', 'delivery'].includes(entry.kind)
        ? entry.kind
        : 'edit',
      from: typeof entry.from === 'string' ? entry.from : undefined,
      to: typeof entry.to === 'string' ? entry.to : undefined,
      by: ['ai', 'user', 'source'].includes(entry.by) ? entry.by : 'user',
      engine: ['llm', 'rules'].includes(entry.engine) ? entry.engine : undefined,
      note: cleanText(entry.note, 240),
    }))
}

function normalizeReview(review) {
  if (!review || typeof review !== 'object') return null
  return {
    at: Number.isFinite(review.at) ? review.at : Date.now(),
    sessionId: cleanText(review.sessionId, 120),
    seq: Number.isInteger(review.seq) ? review.seq : 0,
    kind: ['completed', 'error', 'interrupted', 'aborted'].includes(review.kind) ? review.kind : 'completed',
  }
}

function normalizeTask(task) {
  const next = { ...task }
  next.id = typeof next.id === 'string' && next.id ? next.id : `t_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  next.title = cleanText(next.title, TITLE_LIMIT) || '未命名任务'
  next.status = STATUSES.includes(next.status) ? next.status : 'backlog'
  next.priority = PRIORITIES.includes(next.priority) ? next.priority : 'P2'
  next.goal = normalizeGoal(next.goal)
  next.origin = ORIGINS.includes(next.origin) ? next.origin : 'manual'
  next.creationSource = CREATION_SOURCES.includes(next.creationSource) ? next.creationSource : 'manual'
  next.project = cleanText(next.project, 80) || '默认项目'
  next.workspaceId = cleanText(next.workspaceId, 120)
  next.workspaceTitle = cleanText(next.workspaceTitle, 120)
  next.workspacePath = cleanText(next.workspacePath, 400)
  next.followUpDate = cleanDate(next.followUpDate)
  next.acceptedAt = typeof next.acceptedAt === 'string' && next.acceptedAt ? next.acceptedAt : null
  next.sessions = Array.isArray(next.sessions)
    ? next.sessions
        .filter((item) => item && typeof item === 'object' && cleanText(item.id, 120))
        .slice(0, 12)
        .map((item) => ({
          id: cleanText(item.id, 120),
          title: cleanText(item.title, 160),
          seqEnd: Number.isInteger(item.seqEnd) && item.seqEnd > 0 ? item.seqEnd : null,
          evidenceCount: Number.isInteger(item.evidenceCount) ? item.evidenceCount : 0,
        }))
    : []
  next.primarySessionId = cleanText(next.primarySessionId, 120) || next.sessions[0]?.id || ''
  next.issues = normalizeIssues(next.issues)
  next.nextSteps = cleanList(next.nextSteps, NEXT_STEP_LIMIT)
  next.evidence = normalizeEvidence(next.evidence)
  next.keyFacts = Array.isArray(next.keyFacts)
    ? next.keyFacts
        .filter((item) => item && typeof item === 'object' && cleanText(item.text, 60))
        .slice(0, KEY_FACT_LIMIT)
        .map((item) => ({
          id: typeof item.id === 'string' && item.id ? item.id : `k_${randomUUID().slice(0, 8)}`,
          text: cleanText(item.text, 60),
          kind: ['status', 'progress', 'issue', 'decision', 'artifact', 'goal'].includes(item.kind) ? item.kind : 'status',
          sessionId: cleanText(item.sessionId, 120),
          seq: Number.isInteger(item.seq) && item.seq > 0 ? item.seq : null,
        }))
    : []
  next.subtasks = normalizeSubtasks(next.subtasks)
  next.artifacts = Array.isArray(next.artifacts)
    ? next.artifacts
        .filter((item) => item && typeof item === 'object' && cleanText(item.name, 80))
        .slice(0, 24)
        .map((item) => ({
          id: typeof item.id === 'string' && item.id ? item.id : `a_${randomUUID().slice(0, 8)}`,
          name: cleanText(item.name, 80),
          path: cleanText(item.path, 300),
          description: cleanText(item.description, 160),
        }))
    : []
  next.tags = cleanList(next.tags, 12, 40)
  next.lockedFields = cleanList(next.lockedFields, 12, 40)
  next.deliverySeries = normalizeDeliverySeries(next.deliverySeries)
  next.ai = normalizeAi(next.ai)
  next.review = normalizeReview(next.review)
  next.archived = next.archived === true
  next.acceptance = next.acceptance && typeof next.acceptance === 'object'
    ? {
        status: VERDICTS.includes(next.acceptance.status) ? next.acceptance.status : 'pending',
        note: cleanText(next.acceptance.note, 400),
        engine: ACCEPTANCE_ENGINES.includes(next.acceptance.engine) ? next.acceptance.engine : 'manual',
        at: typeof next.acceptance.at === 'string' && next.acceptance.at ? next.acceptance.at : null,
      }
    : { status: 'pending', note: '', engine: 'manual', at: null }
  next.acceptanceCriteria = cleanText(next.acceptanceCriteria, 1000)
  next.lastActivityAt = Number.isFinite(next.lastActivityAt) ? next.lastActivityAt : Date.now()
  next.createdAt = typeof next.createdAt === 'string' ? next.createdAt : new Date().toISOString()
  next.updatedAt = typeof next.updatedAt === 'string' ? next.updatedAt : next.createdAt
  next.history = normalizeHistory(next.history)
  next.progress = integrateProgress(next)
  return next
}

function normalizeBoard(raw) {
  const board = emptyBoard()
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.tasks)) return board
  const seen = new Set()
  for (const item of raw.tasks) {
    if (!item || typeof item !== 'object') continue
    const task = normalizeTask(item)
    if (seen.has(task.id)) task.id = `t_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    seen.add(task.id)
    board.tasks.push(task)
  }
  board.savedAt = typeof raw.savedAt === 'string' ? raw.savedAt : null
  board.seq = Number.isInteger(raw.seq) ? raw.seq : 0
  return board
}

function readBoard() {
  const file = stateFile()
  if (!existsSync(file)) return emptyBoard()
  try {
    return normalizeBoard(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    // 损坏的状态文件改名保留，避免静默丢数据。
    const broken = `${file}.broken-${Date.now()}`
    try {
      renameSync(file, broken)
    } catch {
      /* 保留原文件即可 */
    }
    return emptyBoard()
  }
}

function pruneBackups() {
  const dir = backupDir()
  if (!existsSync(dir)) return
  const cutoff = Date.now() - BACKUP_KEEP_DAYS * 86_400_000
  for (const name of readdirSync(dir)) {
    const stamp = Date.parse(name.slice(0, 10))
    if (!Number.isFinite(stamp) || stamp >= cutoff) continue
    try {
      unlinkSync(path.join(dir, name))
    } catch {
      /* 备份清理失败不影响主流程 */
    }
  }
}

function writeBoard(board) {
  const file = stateFile()
  const dir = path.dirname(file)
  mkdirSync(dir, { recursive: true })
  if (existsSync(file)) {
    const day = new Date().toISOString().slice(0, 10)
    const target = path.join(backupDir(), `${day}-state.json`)
    try {
      mkdirSync(backupDir(), { recursive: true })
      if (!existsSync(target)) copyFileSync(file, target)
    } catch {
      /* 备份失败时仍然写入主文件 */
    }
  }
  const next = normalizeBoard({ ...board, savedAt: new Date().toISOString(), seq: (board.seq || 0) + 1 })
  const tmp = path.join(dir, `.state-${process.pid}-${Date.now()}.tmp`)
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
  pruneBackups()
  return next
}

function pushHistory(task, entry) {
  task.history.push({ at: new Date().toISOString(), by: 'user', ...entry })
  if (task.history.length > HISTORY_LIMIT) task.history = task.history.slice(-HISTORY_LIMIT)
}

/* ------------------------------ 查找与渲染 ------------------------------ */

function statusOf(task) {
  return STATUSES.includes(task.status) ? task.status : 'backlog'
}

function findTask(board, ref) {
  const needle = cleanText(ref, TITLE_LIMIT)
  if (!needle) return null
  const byId = board.tasks.find((task) => task.id === needle)
  if (byId) return byId
  const lowered = needle.toLowerCase()
  const exact = board.tasks.filter((task) => task.title.toLowerCase() === lowered)
  if (exact.length === 1) return exact[0]
  const partial = board.tasks.filter((task) => task.title.toLowerCase().includes(lowered))
  return partial.length === 1 ? partial[0] : null
}

function priorityRank(task) {
  const index = PRIORITIES.indexOf(task.priority)
  return index < 0 ? PRIORITIES.length : index
}

function daysSince(iso) {
  const stamp = Date.parse(iso)
  if (!Number.isFinite(stamp)) return 0
  return Math.max(0, Math.floor((Date.now() - stamp) / 86_400_000))
}

function acceptanceLabel(task) {
  if (!task.acceptanceCriteria && task.acceptance.status === 'pending') return ''
  const map = { pending: '待验收', passed: '已通过', failed: '未通过' }
  return map[task.acceptance.status] || '待验收'
}

function renderTask(task, { verbose = false } = {}) {
  const head = [`${task.id}`, `[${task.priority}]`, task.title, `· ${task.project}`, `· ${task.progress}%`]
  if (statusOf(task) === 'done') head.push(`· 完成于 ${task.updatedAt.slice(0, 10)}`)
  if (task.acceptanceCriteria) head.push(`· 验收：${acceptanceLabel(task)}`)
  if (task.followUpDate) head.push(`· 跟进 ${task.followUpDate}`)
  const lines = [head.join(' ')]
  if (task.goal.text) lines.push(`  目标（${task.goal.status}）：${task.goal.text}`)
  if (task.acceptanceCriteria) lines.push(`  验收标准：${task.acceptanceCriteria}`)
  if (task.evidence.length > 0) {
    const shown = verbose ? task.evidence : task.evidence.slice(0, 3)
    lines.push(`  证据：${shown.map((item) => `[${item.kind}${item.seq ? ` #${item.seq}` : ''}] ${item.quote || item.text}`).join('；')}`)
  }
  if (task.subtasks.length > 0) {
    const done = task.subtasks.filter((item) => item.done).length
    lines.push(`  子任务 ${done}/${task.subtasks.length}：${task.subtasks.slice(0, 6).map((item) => `${item.done ? '✓' : '·'}${item.text}`).join(' ')}`)
  }
  if (task.issues.length > 0) lines.push(`  遗留问题：${task.issues.map((item) => `(${item.severity}) ${item.text}`).join('；')}`)
  if (task.nextSteps.length > 0) lines.push(`  下一步：${task.nextSteps.join('；')}`)
  if (task.deliverySeries.length > 0) {
    lines.push(`  交付系列：${task.deliverySeries.map((series) => `${series.key}×${series.versions.length}`).join('、')}`)
  }
  if (task.ai) lines.push(`  研判（${task.ai.engine}）：${task.ai.reason || '—'}${task.ai.confidence !== null ? ` ${Math.round(task.ai.confidence * 100)}%` : ''}`)
  return lines.join('\n')
}

function renderBoard(board, { project = '', includeDone = true, includeArchived = false } = {}) {
  const wanted = cleanText(project, 80).toLowerCase()
  const tasks = board.tasks.filter((task) => {
    if (!includeArchived && task.archived) return false
    if (!includeDone && statusOf(task) === 'done') return false
    if (!wanted) return true
    return task.project.toLowerCase().includes(wanted)
  })
  if (tasks.length === 0) {
    const scope = wanted ? `项目「${project}」` : '看板'
    return `${scope}暂无任务卡片。用 kanban_task_create 建卡，字段：title 必填，另有 project、priority、goal、acceptance、status。`
  }
  const lines = [`任务看板 · 共 ${tasks.length} 张卡片${wanted ? `（项目 ${project}）` : ''}`]
  for (const status of STATUSES) {
    const group = tasks.filter((task) => statusOf(task) === status).sort((a, b) => priorityRank(a) - priorityRank(b))
    if (group.length === 0) continue
    lines.push('', `## ${STATUS_LABELS[status]}（${group.length}）`)
    for (const task of group) lines.push(renderTask(task))
  }
  const done = tasks.filter((task) => statusOf(task) === 'done').length
  const accepted = tasks.filter((task) => task.acceptance.status === 'passed').length
  lines.push('', `合计 ${tasks.length} 张：已完成 ${done}（验收通过 ${accepted}），未完成 ${tasks.length - done}。`)
  return lines.join('\n')
}

/* -------------------------------- 工具 -------------------------------- */

const READ_META = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }
const WRITE_META = { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false }

function recordActivity(ctx, kind, task, extra = {}) {
  try {
    const pending = ctx?.eventLog?.append?.(kind, {
      taskId: task?.id || '',
      title: task?.title || '',
      status: task?.status || '',
      ...extra,
    })
    if (pending && typeof pending.catch === 'function') pending.catch(() => {})
  } catch {
    /* 事件只是给投影消费，发不出去不影响看板 */
  }
}

function boardTool() {
  const board = readBoard()
  const input = arguments[0] || {}
  const project = typeof input.project === 'string' ? input.project : ''
  const includeDone = input.include_done !== false
  const includeArchived = input.include_archived === true
  return text(renderBoard(board, { project, includeDone, includeArchived }))
}

function createTool(ctx, input) {
  const title = cleanText(input.title, TITLE_LIMIT)
  if (!title) return failure('缺少 title：请给出一个可验收的任务标题（不超过 200 字）。')
  const board = readBoard()
  const now = new Date().toISOString()
  const status = STATUSES.includes(input.status) ? input.status : 'backlog'
  const task = normalizeTask({
    id: `t_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
    title,
    status,
    priority: PRIORITIES.includes(input.priority) ? input.priority : 'P2',
    project: typeof input.project === 'string' ? input.project : '默认项目',
    goal: { text: typeof input.goal === 'string' ? input.goal : '', status: input.goal ? 'active' : 'none' },
    acceptanceCriteria: typeof input.acceptance === 'string' ? input.acceptance : '',
    origin: input.origin === 'auto' ? 'auto' : 'manual',
    creationSource: CREATION_SOURCES.includes(input.creation_source) ? input.creation_source : 'manual',
    followUpDate: input.follow_up_date,
    tags: Array.isArray(input.tags) ? input.tags : [],
    nextSteps: Array.isArray(input.next_steps) ? input.next_steps : [],
    subtasks: Array.isArray(input.subtasks) ? input.subtasks : [],
    sessions: Array.isArray(input.sessions) ? input.sessions : [],
    progress: Number(input.progress) || 0,
    createdAt: now,
    updatedAt: now,
    lastActivityAt: Date.now(),
    history: [{ at: now, by: 'user', kind: 'create', note: `建卡：${title}` }],
  })
  if (['in_progress', 'done'].includes(status) && !task.acceptanceCriteria) {
    task.issues.push({
      id: `i_${randomUUID().slice(0, 8)}`,
      text: '缺少验收标准：完成前请用 kanban_task_update 的 acceptance 字段补上。',
      severity: 'high',
      sessionId: '',
      seq: null,
    })
  }
  board.tasks.push(task)
  const saved = writeBoard(board)
  recordActivity(ctx, 'card-created', task, { seq: saved.seq })
  return text(`已建卡。\n${renderTask(task)}\n\n下一步：用 kanban_task_update 调整状态、进度或补验收标准；用 kanban_task_review 复核待验收与受阻卡片。`)
}

function updateTool(ctx, input) {
  const ref = typeof input.task === 'string' ? input.task : ''
  const board = readBoard()
  const task = findTask(board, ref)
  if (!task) return failure(`没有找到唯一匹配的任务「${ref}」。先调用 kanban_board 查看卡片 id 或完整标题。`)
  const changes = []
  const now = new Date().toISOString()
  let forcedDone = false
  if (STATUSES.includes(input.status) && input.status !== task.status) {
    pushHistory(task, { kind: 'status', from: task.status, to: input.status, note: '状态变更' })
    task.status = input.status
    if (input.status === 'done') forcedDone = true
    changes.push(`状态 → ${STATUS_LABELS[input.status]}`)
  }
  if (PRIORITIES.includes(input.priority) && input.priority !== task.priority) {
    pushHistory(task, { kind: 'edit', note: `优先级 ${task.priority} → ${input.priority}` })
    task.priority = input.priority
    changes.push(`优先级 → ${input.priority}`)
  }
  if (input.progress !== undefined && input.progress !== null && Number.isFinite(Number(input.progress))) {
    const value = Math.max(0, Math.min(100, Math.round(Number(input.progress))))
    if (value !== task.progress) {
      pushHistory(task, { kind: 'progress', from: `${task.progress}%`, to: `${value}%`, note: '进度更新' })
      task.progress = value
      changes.push(`进度 → ${value}%`)
    }
  }
  if (typeof input.acceptance === 'string' && input.acceptance.trim()) {
    task.acceptanceCriteria = cleanText(input.acceptance, 1000)
    task.acceptance = { status: 'pending', note: '', engine: 'manual', at: null }
    task.acceptedAt = null
    pushHistory(task, { kind: 'edit', note: '更新验收标准' })
    changes.push('更新验收标准（重新待验收）')
  }
  if (typeof input.goal === 'string' && input.goal.trim()) {
    task.goal = { text: cleanText(input.goal), status: 'active', source: 'task' }
    pushHistory(task, { kind: 'edit', note: '更新目标' })
    changes.push('更新目标')
  }
  if (typeof input.follow_up_date === 'string') {
    task.followUpDate = cleanDate(input.follow_up_date)
    changes.push(task.followUpDate ? `跟进日期 → ${task.followUpDate}` : '清除跟进日期')
  }
  if (typeof input.note === 'string' && input.note.trim()) {
    pushHistory(task, { kind: 'edit', note: cleanText(input.note) })
    changes.push('补充进展')
  }
  if (typeof input.issue === 'string' && input.issue.trim()) {
    if (task.issues.length >= ISSUE_LIMIT) task.issues.shift()
    task.issues.push({
      id: `i_${randomUUID().slice(0, 8)}`,
      text: cleanText(input.issue, NOTE_LIMIT),
      severity: ['high', 'medium', 'low'].includes(input.issue_severity) ? input.issue_severity : 'medium',
      sessionId: '',
      seq: null,
    })
    if (task.status === 'in_progress') {
      task.status = 'blocked'
      pushHistory(task, { kind: 'status', from: 'in_progress', to: 'blocked', note: '登记遗留问题后受阻' })
    }
    changes.push('登记遗留问题')
  }
  if (typeof input.resolved_issue === 'string' && input.resolved_issue.trim()) {
    const needle = input.resolved_issue.trim()
    const before = task.issues.length
    task.issues = task.issues.filter((issue) => !issue.text.includes(needle))
    if (task.issues.length !== before) {
      pushHistory(task, { kind: 'edit', note: `已解决：${needle}` })
      changes.push('关闭遗留问题')
      if (task.issues.length === 0 && task.status === 'blocked') {
        task.status = 'in_progress'
        pushHistory(task, { kind: 'status', from: 'blocked', to: 'in_progress', note: '问题清空后恢复' })
        changes.push('状态 → 进行中')
      }
    }
  }
  if (Array.isArray(input.next_steps)) {
    task.nextSteps = cleanList(input.next_steps, NEXT_STEP_LIMIT)
    changes.push(task.nextSteps.length > 0 ? '更新下一步' : '清空下一步')
  }
  if (Array.isArray(input.subtasks)) {
    task.subtasks = normalizeSubtasks(input.subtasks)
    changes.push(`更新子任务（${task.subtasks.filter((item) => item.done).length}/${task.subtasks.length}）`)
  }
  if (input.subtask_done !== undefined) {
    const needle = cleanText(input.subtask_done, 60)
    const hit = task.subtasks.find((item) => item.text.includes(needle))
    if (hit) {
      hit.done = input.subtask_done_done !== false
      changes.push(`子任务「${hit.text}」→ ${hit.done ? '完成' : '未完成'}`)
    } else {
      changes.push(`未找到子任务「${needle}」`)
    }
  }
  if (input.archived !== undefined) {
    task.archived = input.archived === true
    pushHistory(task, { kind: 'archive', note: task.archived ? '归档' : '取消归档' })
    changes.push(task.archived ? '归档' : '取消归档')
  }
  if (changes.length === 0) return text(`没有需要改动的字段。当前卡片：\n${renderTask(task, { verbose: true })}`)
  if (forcedDone) {
    task.status = 'done'
    task.progress = 100
    if (changes.every((change) => !change.startsWith('进度'))) changes.push('进度 → 100%')
  }
  task.updatedAt = now
  task.lastActivityAt = Date.now()
  if (task.status === 'blocked' && task.issues.length === 0) {
    task.issues.push({ id: `i_${randomUUID().slice(0, 8)}`, text: '受阻原因未记录：请用 issue 字段补充。', severity: 'high', sessionId: '', seq: null })
  }
  const saved = writeBoard(board)
  const stored = saved.tasks.find((item) => item.id === task.id) || task
  // 进度一律以写入后的卡片为准：状态或子任务会覆盖手动传入的 progress，
  // 摘要不能报告一个落盘后不成立的旧值。
  const summary = []
  let progressReported = false
  for (const change of changes) {
    if (!change.startsWith('进度')) {
      summary.push(change)
      continue
    }
    if (progressReported) continue
    progressReported = true
    summary.push(`进度 → ${stored.progress}%`)
  }
  if (!progressReported && Array.isArray(input.subtasks)) summary.push(`进度 → ${stored.progress}%`)
  recordActivity(ctx, 'card-updated', stored, { seq: saved.seq, changes: summary.join('；') })
  return text(`已更新：${summary.join('；')}。\n${renderTask(stored, { verbose: true })}`)
}

function acceptTool(ctx, input) {
  const board = readBoard()
  const task = findTask(board, typeof input.task === 'string' ? input.task : '')
  if (!task) return failure('没有找到唯一匹配的任务。先调用 kanban_board 查看卡片 id 或完整标题。')
  const verdict = VERDICTS.includes(input.verdict) ? input.verdict : 'passed'
  if (verdict === 'passed' && !task.acceptanceCriteria) {
    return failure(
      '这张卡片没有验收标准，不能直接验收通过。先用 kanban_task_update 的 acceptance 字段写下可核对的标准，再重新验收；如果确实没达标，可以用 verdict=failed 记录原因。',
    )
  }
  const now = new Date().toISOString()
  task.acceptance = {
    status: verdict,
    note: cleanText(input.note, 400),
    engine: ACCEPTANCE_ENGINES.includes(input.engine) ? input.engine : 'manual',
    at: now,
  }
  task.acceptedAt = verdict === 'passed' ? now : null
  if (verdict === 'passed') {
    task.status = 'done'
    task.progress = 100
    task.review = null
  } else if (verdict === 'failed' && task.status === 'done') {
    task.status = 'in_progress'
    pushHistory(task, { kind: 'status', from: 'done', to: 'in_progress', note: '验收未通过，重新打开' })
  }
  if (typeof input.delivery_key === 'string' && input.delivery_key.trim()) {
    const key = cleanText(input.delivery_key, 80)
    let series = task.deliverySeries.find((item) => item.key === key)
    if (!series) {
      series = { key, versions: [] }
      task.deliverySeries.push(series)
    }
    series.versions.push({
      version: cleanText(input.delivery_version, 40) || `v${series.versions.length + 1}`,
      at: now,
      digest: cleanText(input.delivery_digest, 100),
      verdict,
    })
    changesPush(task, '记录交付版本')
  }
  pushHistory(task, { kind: 'accept', note: `验收 → ${verdict}` })
  task.updatedAt = now
  task.lastActivityAt = Date.now()
  const saved = writeBoard(board)
  const stored = saved.tasks.find((item) => item.id === task.id) || task
  recordActivity(ctx, 'card-accepted', stored, { seq: saved.seq, verdict })
  return text(`验收结论已记录：${acceptanceLabel(stored)}${stored.acceptedAt ? `（${stored.acceptedAt.slice(0, 19).replace('T', ' ')}）` : ''}。\n${renderTask(stored)}`)
}

function changesPush(task, note) {
  task.history.push({ at: new Date().toISOString(), by: 'user', kind: 'delivery', note })
  if (task.history.length > HISTORY_LIMIT) task.history = task.history.slice(-HISTORY_LIMIT)
}

function evidenceTool(ctx, input) {
  const board = readBoard()
  const task = findTask(board, typeof input.task === 'string' ? input.task : '')
  if (!task) return failure('没有找到唯一匹配的任务。先调用 kanban_board 查看卡片 id 或完整标题。')
  const entries = Array.isArray(input.items) && input.items.length > 0 ? input.items : [input]
  let added = 0
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const normalized = normalizeEvidence([
      {
        kind: entry.kind,
        text: entry.text,
        quote: entry.quote,
        seq: entry.seq,
        time: entry.time,
        sessionId: entry.session_id || input.session_id,
        sessionTitle: entry.session_title || input.session_title,
      },
    ])
    if (normalized.length === 0) continue
    task.evidence.push(normalized[0])
    if (task.evidence.length > EVIDENCE_LIMIT) task.evidence = task.evidence.slice(-EVIDENCE_LIMIT)
    added += 1
  }
  if (added === 0) return failure('没有可记录的证据：请给出 text 或 quote，并标明来源会话与事件序号。')
  const sessionId = cleanText(input.session_id, 120)
  if (sessionId && !task.sessions.some((item) => item.id === sessionId)) {
    task.sessions.push({
      id: sessionId,
      title: cleanText(input.session_title, 160),
      seqEnd: Number.isInteger(input.seq) ? input.seq : null,
      evidenceCount: added,
    })
    if (!task.primarySessionId) task.primarySessionId = sessionId
  }
  pushHistory(task, { kind: 'edit', note: `补充证据 ${added} 条` })
  task.updatedAt = new Date().toISOString()
  task.lastActivityAt = Date.now()
  const saved = writeBoard(board)
  const stored = saved.tasks.find((item) => item.id === task.id) || task
  recordActivity(ctx, 'evidence-added', stored, { seq: saved.seq, count: added })
  return text(`已记录 ${added} 条证据。\n${renderTask(stored, { verbose: true })}`)
}

function reviewTool(input) {
  const board = readBoard()
  const wanted = typeof input.project === 'string' ? cleanText(input.project, 80).toLowerCase() : ''
  const staleDays = Number.isInteger(input.stale_days) && input.stale_days > 0 ? input.stale_days : STALE_DEFAULT_DAYS
  const tasks = board.tasks.filter((task) => !task.archived && (!wanted || task.project.toLowerCase().includes(wanted)))
  const pending = tasks.filter((task) => statusOf(task) === 'done' && task.acceptance.status === 'pending')
  const failed = tasks.filter((task) => task.acceptance.status === 'failed')
  const blocked = tasks.filter((task) => statusOf(task) === 'blocked')
  const stale = tasks.filter((task) => ['in_progress', 'blocked'].includes(statusOf(task)) && daysSince(task.updatedAt) >= staleDays)
  const noNext = tasks.filter((task) => statusOf(task) === 'in_progress' && task.nextSteps.length === 0)
  const noEvidence = tasks.filter((task) => statusOf(task) === 'done' && task.acceptance.status === 'passed' && task.evidence.length === 0)
  const dueSoon = tasks.filter((task) => task.followUpDate && task.followUpDate <= new Date(Date.now() + 86_400_000).toISOString().slice(0, 10))
  const sections = []
  const add = (title, rows) => {
    if (rows.length === 0) return
    sections.push(`## ${title}（${rows.length}）`)
    for (const task of rows) {
      const extra = task.issues.length > 0 ? `｜问题：${task.issues[0].text}` : task.acceptance.note ? `｜验收说明：${task.acceptance.note}` : ''
      sections.push(`- ${task.id} [${task.priority}] ${task.title}｜${task.progress}%${extra}`)
    }
  }
  add('待验收', pending)
  add('验收未通过', failed)
  add('受阻', blocked)
  add(`停滞 ${staleDays} 天以上`, stale)
  add('进行中但缺少下一步', noNext)
  add('到期或今日跟进', dueSoon)
  add('已验收但无证据', noEvidence)
  if (sections.length === 0) {
    return text(`复核完成：${wanted ? `项目「${input.project}」` : '看板'}没有待验收、受阻、停滞或缺少下一步的卡片。\n如需新建交付项，使用 kanban_task_create。`)
  }
  return text([`复核结果（${tasks.length} 张活动卡片）`, ...sections].join('\n'))
}

function statsTool(input) {
  const board = readBoard()
  const wanted = typeof input.project === 'string' ? cleanText(input.project, 80).toLowerCase() : ''
  const tasks = board.tasks.filter((task) => !task.archived && (!wanted || task.project.toLowerCase().includes(wanted)))
  if (tasks.length === 0) return text('看板还没有活动卡片。用 kanban_task_create 建第一张卡。')
  const byStatus = STATUSES.map((status) => [status, tasks.filter((task) => statusOf(task) === status).length])
  const byPriority = PRIORITIES.map((priority) => [priority, tasks.filter((task) => task.priority === priority).length])
  const accepted = tasks.filter((task) => task.acceptance.status === 'passed').length
  const avg = Math.round(tasks.reduce((sum, task) => sum + task.progress, 0) / tasks.length)
  const projects = new Map()
  for (const task of tasks) projects.set(task.project, (projects.get(task.project) || 0) + 1)
  const lines = [
    `看板统计（${tasks.length} 张活动卡片）`,
    `状态：${byStatus.map(([status, count]) => `${STATUS_LABELS[status]} ${count}`).join('｜')}`,
    `优先级：${byPriority.map(([priority, count]) => `${priority} ${count}`).join('｜')}`,
    `平均进度 ${avg}%｜验收通过 ${accepted} 张`,
    `项目：${[...projects.entries()].map(([name, count]) => `${name} ${count}`).join('｜')}`,
  ]
  const archived = board.tasks.filter((task) => task.archived).length
  if (archived > 0) lines.push(`已归档 ${archived} 张（include_archived 可查看）。`)
  return text(lines.join('\n'))
}

function exportTool(input) {
  const board = readBoard()
  const dir = backupDir()
  mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = path.join(dir, `export-${stamp}.json`)
  const payload = { version: STORE_VERSION, exportedAt: new Date().toISOString(), tasks: board.tasks }
  writeFileSync(target, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  const count = board.tasks.length
  if (input.include_preview === true) {
    return text(`已导出 ${count} 张卡片到 ${target}\n\n${renderBoard(board, { includeArchived: true })}`)
  }
  return text(`已导出 ${count} 张卡片到 ${target}。导入端可按 version/tasks 结构校验后合并。`)
}

/* ------------------------------ 工具清单 ------------------------------ */

const TOOLS = [
  {
    name: 'kanban_board',
    description:
      '查看任务看板：按待办、进行中、受阻、已完成四档分组列出卡片标题、优先级、项目、进度、验收状态、目标、证据、子任务、下一步与遗留问题。只读。',
    meta: READ_META,
    parameters: objectSchema({
      project: opt(str('只看某个项目；按项目名包含匹配。')),
      include_done: opt(bool('是否显示已完成卡片，默认 true。')),
      include_archived: opt(bool('是否包含已归档卡片，默认 false。')),
    }),
    execute: (ctx, input) => boardTool(input),
  },
  {
    name: 'kanban_task_create',
    description:
      '新建任务卡片并写入看板。title 必填；可指定 project、status（backlog/in_progress/blocked/done）、priority（P0–P3）、goal、acceptance、follow_up_date、next_steps、subtasks、sessions、tags 与 origin。返回卡片 id 与摘要。',
    meta: WRITE_META,
    parameters: objectSchema(
      {
        title: str('任务标题，一句话说清可验收的结果，最多 200 字。'),
        project: opt(str('所属项目名，默认「默认项目」。')),
        status: opt(enumStr('初始状态，默认 backlog。', STATUSES)),
        priority: opt(enumStr('优先级，默认 P2。', PRIORITIES)),
        goal: opt(str('这张卡片要达成的目标，1–3 句。')),
        acceptance: opt(str('验收标准：怎样算完成。写具体可核对的条件。')),
        follow_up_date: opt(str('跟进日期 YYYY-MM-DD。')),
        progress: opt(int('初始进度 0–100；有子任务时按完成比例计算，done 时固定 100。', { minimum: 0, maximum: 100 })),
        next_steps: opt(strArray('接下来要做的步骤，最多 5 条。')),
        subtasks: opt(strArray('子任务清单，默认全部未完成。')),
        sessions: opt(objArray('来源会话。', {
          id: str('会话 id。'),
          title: opt(str('会话标题。')),
        }, ['id'])),
        tags: opt(strArray('标签，用于筛选。')),
        origin: opt(enumStr('来源：auto 自动提取、manual 手动。', ['auto', 'manual'])),
        creation_source: opt(enumStr('创建渠道。', CREATION_SOURCES)),
      },
      ['title'],
    ),
    execute: (ctx, input) => createTool(ctx, input),
  },
  {
    name: 'kanban_task_update',
    description:
      '更新已有卡片：按 id 或唯一标题匹配。可改 status、priority、progress、goal，补 acceptance 验收标准或 follow_up_date，追加进展 note、登记 issue、关闭 resolved_issue，替换 next_steps / subtasks、勾选 subtask_done，或归档 archived。每次更新记入卡片历史。',
    meta: WRITE_META,
    parameters: objectSchema(
      {
        task: str('卡片 id（如 t_1a2b3c4d5e6f7a8b）或能唯一匹配的标题片段。'),
        status: opt(enumStr('新状态。', STATUSES)),
        priority: opt(enumStr('新优先级。', PRIORITIES)),
        progress: opt(int('新进度 0–100；状态为 done 时固定 100，有子任务时按完成比例覆盖。', { minimum: 0, maximum: 100 })),
        goal: opt(str('新的任务目标。')),
        acceptance: opt(str('新的验收标准；设置后验收状态回到待验收。')),
        follow_up_date: opt(str('跟进日期 YYYY-MM-DD；传空串清除。')),
        note: opt(str('补充一条进展说明，只追加历史，不覆盖已有内容。')),
        issue: opt(str('登记一个遗留问题；卡片处于进行中时会同时转为受阻。')),
        issue_severity: opt(enumStr('问题严重度，默认 medium。', ['high', 'medium', 'low'])),
        resolved_issue: opt(str('按包含匹配关闭一个遗留问题；问题清空且受阻时自动恢复进行中。')),
        next_steps: opt(strArray('整体替换下一步清单；传空数组表示清空。')),
        subtasks: opt(strArray('整体替换子任务清单。')),
        subtask_done: opt(str('按包含匹配勾选一个子任务。')),
        subtask_done_done: opt(bool('配合 subtask_done：true 标记完成，false 取消完成，默认 true。')),
        archived: opt(bool('归档或取消归档。')),
      },
      ['task'],
    ),
    execute: (ctx, input) => updateTool(ctx, input),
  },
  {
    name: 'kanban_task_accept',
    description:
      '记录验收结论：verdict 为 passed 时卡片转为已完成、进度 100 并写入 acceptedAt；failed 时若已完成为重新打开。可同时记录交付系列 key / 版本 / 摘要，保留各版审核记录。',
    meta: WRITE_META,
    parameters: objectSchema(
      {
        task: str('卡片 id 或能唯一匹配的标题片段。'),
        verdict: enumStr('验收结论。', VERDICTS),
        note: opt(str('验收说明：依据哪些证据判定。')),
        engine: opt(enumStr('判定引擎：manual 人工、rules 规则、llm 模型。', ACCEPTANCE_ENGINES)),
        delivery_key: opt(str('交付系列键，例如 release。')),
        delivery_version: opt(str('该系列中的版本号，缺省按序生成。')),
        delivery_digest: opt(str('版本摘要，便于分辨同名版本。')),
      },
      ['task', 'verdict'],
    ),
    execute: (ctx, input) => acceptTool(ctx, input),
  },
  {
    name: 'kanban_task_evidence',
    description:
      '给卡片挂证据：记录来源类型、摘要、原文引用、事件序号与来源会话，最多保留 8 条。用于把会话里的关键结论、工具输出或交付物固定到卡片上。',
    meta: WRITE_META,
    parameters: objectSchema(
      {
        task: str('卡片 id 或能唯一匹配的标题片段。'),
        kind: opt(enumStr('证据类型。', EVIDENCE_KINDS)),
        text: opt(str('证据摘要，最多 200 字。')),
        quote: opt(str('原文片段，最多 160 字。')),
        seq: opt(int('来源会话中的事件序号。', { minimum: 1 })),
        session_id: opt(str('来源会话 id。')),
        session_title: opt(str('来源会话标题。')),
        items: opt(objArray('一次挂多条证据。', {
          kind: opt(enumStr('证据类型。', EVIDENCE_KINDS)),
          text: opt(str('证据摘要。')),
          quote: opt(str('原文片段。')),
          seq: opt(int('事件序号。', { minimum: 1 })),
        }, [])),
      },
      ['task'],
    ),
    execute: (ctx, input) => evidenceTool(ctx, input),
  },
  {
    name: 'kanban_task_review',
    description:
      '复核看板：列出待验收、验收未通过、受阻、停滞超过 N 天、进行中缺少下一步、到期跟进以及已验收但无证据的卡片。只读，用于交付前自查。',
    meta: READ_META,
    parameters: objectSchema({
      project: opt(str('只复核某个项目，按项目名包含匹配。')),
      stale_days: opt(int('停滞判定天数，默认 7，最小 1。', { minimum: 1 })),
    }),
    execute: (ctx, input) => reviewTool(input),
  },
  {
    name: 'kanban_stats',
    description: '看板统计：按状态、优先级、项目汇总数量，给出平均进度与验收通过数。只读。',
    meta: READ_META,
    parameters: objectSchema({ project: opt(str('只统计某个项目，按项目名包含匹配。')) }),
    execute: (ctx, input) => statsTool(input),
  },
  {
    name: 'kanban_export',
    description: '把看板导出为带 version 的 JSON 备份文件，写入看板数据目录的 backups/ 下，返回路径与卡片数。',
    meta: WRITE_META,
    parameters: objectSchema({ include_preview: opt(bool('导出后同时返回看板全文，默认 false。')) }),
    execute: (ctx, input) => exportTool(input),
  },
]

export const main = {
  name: 'super-kanban',
  async apply(ctx) {
    const workspace = ctx?.self?.info?.cwd
    if (typeof workspace === 'string' && workspace) hostWorkspaceDir = workspace
    const disposers = []
    try {
      for (const tool of TOOLS) {
        disposers.push(
          ctx.tools.register({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
            meta: { ...tool.meta },
            async execute(args) {
              const input = args !== null && typeof args === 'object' ? args : {}
              try {
                return await tool.execute(ctx, input)
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                return failure(`[${tool.name}] 执行失败：${message}\n请先运行 kanban_board 确认看板状态，再重试；数据目录：${dataDir()}`)
              }
            },
          }),
        )
      }
      disposers.push(
        ctx.skills.register({
          name: 'super-kanban',
          description: '用任务看板管理交付：怎么建卡、推进、挂证据、验收，以及看板工具的用法。',
          body: SKILL_BODY,
        }),
      )
      if (ctx.projections?.register) {
        const extId = typeof ctx?.self?.extId === 'string' && ctx.self.extId ? ctx.self.extId : 'agh-super-kanban'
        const prefix = `x/${extId}/`
        disposers.push(
          ctx.projections.register({
            name: PROJECTION_NAME,
            inputEventTypes: ['session/start'],
            maxStateBytes: 65536,
            stateVersion: 1,
            stateSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                seq: { type: 'number' },
                counts: { type: 'object' },
                lastEvent: { type: ['object', 'null'] },
              },
            },
            init: () => ({ seq: 0, counts: {}, lastEvent: null }),
            apply: (state, event) => {
              if (!event || typeof event.type !== 'string' || !event.type.startsWith(prefix)) return state
              const kind = event.type.slice(prefix.length)
              const counts = { ...(state.counts || {}) }
              counts[kind] = (counts[kind] || 0) + 1
              return {
                seq: Number(event.seq) || state.seq || 0,
                counts,
                lastEvent: { kind, taskId: event.data?.taskId || '', title: event.data?.title || '', at: Date.now() },
              }
            },
          }),
        )
      }
    } catch (error) {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          /* 清理失败不掩盖原始错误 */
        }
      }
      throw error
    }
    return () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          /* 卸载时忽略单个注册器失败 */
        }
      }
    }
  },
}

export default main

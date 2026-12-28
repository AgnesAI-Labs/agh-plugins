// Agnes 社区插件：Workflow Lite 的可移植半。
//
// 上游插件是一个宿主插件，有三块：文件仓储（一张工作流 = 一个 JSON，React Flow 原生
// nodes/edges/viewport，节点提示词内联在 data.prompt）、唯一一个模型可见工具
// `workflow_lite`（按 action 分派）、以及一个 web 画布客户端（React Flow + RPC）。
// 本包只承接前两块里可以在 AGH 插件面上表达的部分：图文件仓储 + `workflow_lite` 工具
// + 两个技能（编排怎么设计、运行状态怎么记）。画布客户端、触发卡片（HTTP 监听、定时、
// 进程池）、资源节点与子代理派发需要宿主进程提供的服务，本包不复刻、也不伪造。
//
// 设计要点（与上游一致）：
// - 插件不做调度：compile 只产出一份派发计划，模型照着执行；
// - 任何失败都是**返回**结构化 `{ error: { code, message, detail } }`，不抛；
// - 写入是「对象按字段合并、数组整份替换、对象给 null 恢复缺省、文字给空串清除」；
// - 定位一律用 id，label 只用于显示。

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const Kind = Symbol.for('TypeBox.Kind')
const TypeBoxOptional = Symbol.for('TypeBox.Optional')

const TOOL_NAME = 'workflow_lite'
const MAX_NODES = 200
const NODE_TYPE = 'step'
const RUN_STATUSES = ['running', 'waiting', 'done', 'failed', 'cancelled']
const MODES = ['auto', 'serial', 'subagent', 'team']
const REUSE = ['auto', 'reuse', 'fresh']
const NAME_RE = /^[\w\u4e00-\u9fa5][\w.\u4e00-\u9fa5-]{0,63}$/
const ID_RE = /^[A-Za-z0-9\u4e00-\u9fa5][A-Za-z0-9._\u4e00-\u9fa5-]{0,63}$/

/** 结构化失败：只带五个码。 */
class ToolError extends Error {
  constructor(code, message, detail) {
    super(message)
    this.code = code
    this.detail = detail
  }
}

function dataRoot() {
  const override = process.env.AGH_WORKFLOW_LITE_HOME
  if (typeof override === 'string' && override.trim() !== '') return path.resolve(override.trim())
  const home = process.env.AGH_HOME && process.env.AGH_HOME.trim() !== '' ? process.env.AGH_HOME : os.homedir()
  return path.join(home, '.agh-workflow-lite')
}

function dirs() {
  const root = dataRoot()
  return {
    root,
    workflows: path.join(root, 'workflows'),
    templates: path.join(root, 'templates', 'nodes'),
    runs: path.join(root, 'runs'),
    versions: path.join(root, 'versions'),
  }
}

function ensureDirs() {
  const d = dirs()
  for (const key of ['root', 'workflows', 'templates', 'runs', 'versions']) mkdirSync(d[key], { recursive: true })
  return d
}

function fail(code, message, detail) {
  throw new ToolError(code, message, detail)
}

function nowIso() {
  return new Date().toISOString()
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
}

function checkName(name, field = 'workflow') {
  const value = typeof name === 'string' ? name.trim() : ''
  if (value === '') fail('invalid_args', `缺少 ${field}。`)
  if (!NAME_RE.test(value)) {
    fail('invalid_args', `${field} "${value}" 不符合命名规则：字母、数字、下划线、点、连字符、中日韩文字，1-64 个字符，不能以点或连字符开头。`)
  }
  return value
}

function checkId(id, field = '节点 id') {
  const value = typeof id === 'string' ? id.trim() : ''
  if (value === '') fail('invalid_args', `缺少 ${field}。`)
  if (!ID_RE.test(value)) fail('invalid_args', `${field} "${value}" 不符合命名规则（字母数字下划线点连字符与中日韩文字，1-64 位）。`)
  return value
}

function workflowPath(name) {
  return path.join(dirs().workflows, `${name}.json`)
}

function emptyDocument() {
  return { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 }, settings: {} }
}

function readDocument(name) {
  const file = workflowPath(name)
  if (!existsSync(file)) fail('not_found', `没有工作流 "${name}"。先用 list 看有哪些，或用 create 新建。`)
  const doc = readJson(file, null)
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.nodes) || !Array.isArray(doc.edges)) {
    fail('io_error', `工作流 "${name}" 的文件不是合法的图（缺 nodes/edges）：${file}`)
  }
  if (!doc.viewport || typeof doc.viewport !== 'object') doc.viewport = { x: 0, y: 0, zoom: 1 }
  if (!doc.settings || typeof doc.settings !== 'object') doc.settings = {}
  return doc
}

function saveDocument(name, doc) {
  const d = ensureDirs()
  doc.updatedAt = nowIso()
  writeJson(path.join(d.workflows, `${name}.json`), doc)
  return d
}

function listWorkflowNames() {
  const d = dirs()
  if (!existsSync(d.workflows)) return []
  return readdirSync(d.workflows)
    .filter((f) => f.endsWith('.json') && !f.endsWith('.tmp'))
    .map((f) => f.slice(0, -5))
    .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
}

function stepsOf(doc) {
  return doc.nodes.filter((n) => n && n.type === NODE_TYPE)
}

function findNode(doc, id) {
  const key = String(id).toLowerCase()
  return doc.nodes.find((n) => typeof n?.id === 'string' && n.id.toLowerCase() === key) || null
}

function nodeLabel(node) {
  const label = node?.data?.label
  return typeof label === 'string' && label.trim() !== '' ? label.trim() : ''
}

function short(text, max = 60) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

function nextEdgeId(doc) {
  let index = doc.edges.length + 1
  const taken = new Set(doc.edges.map((e) => String(e?.id || '').toLowerCase()))
  while (taken.has(`e${index}`)) index += 1
  return `e${index}`
}

function edgeExists(doc, from, to) {
  return doc.edges.some((e) => e && e.source === from && e.target === to)
}

/** 校验：只想让模型知道哪里不对，所以返回问题清单而不是抛。level 只有 error / warning。 */
function validateDocument(doc, name) {
  const problems = []
  const add = (level, pathText, message) => problems.push({ level, path: pathText, message })
  const steps = stepsOf(doc)

  if (steps.length === 0) add('warning', 'nodes', '图里还没有步骤节点：compile 会产出空计划。')
  if (doc.nodes.length > MAX_NODES) add('error', 'nodes', `节点 ${doc.nodes.length} 个，超过上限 ${MAX_NODES}。`)

  const seen = new Map()
  for (const node of doc.nodes) {
    const id = typeof node?.id === 'string' ? node.id : ''
    if (id === '') {
      add('error', 'nodes', '有一个节点没有 id。')
      continue
    }
    const key = id.toLowerCase()
    if (seen.has(key)) add('error', `nodes.${id}`, `id 与 "${seen.get(key)}" 重名（id 在图内大小写不敏感唯一）。`)
    seen.set(key, id)
    if (node.type !== NODE_TYPE) {
      add('error', `nodes.${id}`, `未知节点类型 "${String(node.type)}"：本包只支持 step。`)
      continue
    }
    if (typeof node.data?.prompt !== 'string' || node.data.prompt.trim() === '') {
      add('error', `nodes.${id}.data.prompt`, `步骤 "${id}" 没有提示词：执行者拿不到任务。`)
    }
    const outputs = node.data?.outputs
    if (outputs !== undefined && !Array.isArray(outputs)) add('error', `nodes.${id}.data.outputs`, 'outputs 必须是字符串数组。')
  }

  for (const edge of doc.edges) {
    if (!edge || typeof edge.source !== 'string' || typeof edge.target !== 'string') {
      add('error', 'edges', '有一条连线缺少 source 或 target。')
      continue
    }
    if (!findNode(doc, edge.source)) add('error', `edges.${edge.id || '?'}`, `连线的起点 "${edge.source}" 不在图里。`)
    if (!findNode(doc, edge.target)) add('error', `edges.${edge.id || '?'}`, `连线的终点 "${edge.target}" 不在图里。`)
  }

  const order = topologicalOrder(doc)
  if (order === null) add('error', 'edges', '步骤之间有环：本包按有向无环图派发，先断开成环的那条线。')

  const settings = doc.settings || {}
  if (settings.mode !== undefined && !MODES.includes(settings.mode)) add('error', 'settings.mode', `执行方式只能是 ${MODES.join(' / ')}。`)
  if (settings.reuse !== undefined && !REUSE.includes(settings.reuse)) add('error', 'settings.reuse', `复用执行者只能是 ${REUSE.join(' / ')}。`)

  return { problems, order: order || steps.map((s) => s.id) }
}

/** 拓扑序；有环返回 null。稳定：同层按 id 排序，好让计划可复现。 */
function topologicalOrder(doc) {
  const steps = stepsOf(doc)
  const ids = new Set(steps.map((s) => s.id))
  const indegree = new Map(steps.map((s) => [s.id, 0]))
  const out = new Map(steps.map((s) => [s.id, []]))
  for (const edge of doc.edges) {
    if (!edge || !ids.has(edge.source) || !ids.has(edge.target)) continue
    indegree.set(edge.target, (indegree.get(edge.target) || 0) + 1)
    out.get(edge.source).push(edge.target)
  }
  const ready = [...indegree.entries()].filter(([, n]) => n === 0).map(([id]) => id).sort()
  const order = []
  while (ready.length > 0) {
    const id = ready.shift()
    order.push(id)
    for (const next of out.get(id) || []) {
      indegree.set(next, indegree.get(next) - 1)
      if (indegree.get(next) === 0) {
        ready.push(next)
        ready.sort()
      }
    }
  }
  return order.length === steps.length ? order : null
}

function upstreamOf(doc, id) {
  return doc.edges.filter((e) => e && e.target === id).map((e) => e.source)
}

function formatProblems(problems) {
  if (problems.length === 0) return '（没有发现问题）'
  return problems
    .map((p) => `- [${p.level}] ${p.path}: ${p.message}`)
    .join('\n')
}

/** 派发计划：一段给模型逐字读的正文。没有实例时留 {instance}，有实例时写实际路径。 */
function buildPlan(doc, name, options) {
  const { instance = null, tracked = false, goal = '', outRoot, full = false, state = null } = options
  const order = topologicalOrder(doc) || stepsOf(doc).map((s) => s.id)
  const steps = order.map((id) => findNode(doc, id)).filter(Boolean)
  const settings = doc.settings || {}
  const instanceId = instance || '{instance}'
  const root = outRoot || path.join(dirs().root, 'runs', instanceId, 'out')
  const lines = []

  lines.push(`# 派发计划 · ${name}`)
  lines.push('')
  lines.push(`目标: ${goal || settings.goal || '（未设定）'}`)
  lines.push(`执行方式: ${settings.mode || 'auto'}（auto = 你自行决定；serial = 你本人逐个做；subagent = 每步派一个子代理）`)
  lines.push(`复用执行者: ${settings.reuse || 'auto'}`)
  lines.push(`工作流实例: ${instanceId}`)
  lines.push(`产出根目录: ${root}`)
  lines.push(`步骤数: ${steps.length} · 连线数: ${doc.edges.length}`)
  lines.push('')
  lines.push('插件不做调度：它只把这张图编译成计划，执行由你组织。按下面的顺序做，每步的产出写进产出根目录。')

  steps.forEach((node, index) => {
    const id = node.id
    const deps = upstreamOf(doc, id)
    const data = node.data || {}
    lines.push('')
    lines.push(`## 步骤 ${index + 1} · ${id}${nodeLabel(node) ? `（${nodeLabel(node)}）` : ''}`)
    lines.push(`依赖: ${deps.length > 0 ? deps.join(', ') : '（无，可以立刻开始）'}`)
    if (Array.isArray(data.outputs) && data.outputs.length > 0) {
      lines.push(`产出文件: ${data.outputs.join(', ')}（相对产出根目录）`)
    }
    if (typeof data.preset === 'string' && data.preset !== '') lines.push(`预设: ${data.preset}`)
    if (typeof data.model === 'string' && data.model !== '') lines.push(`模型: ${data.model}`)
    if (instance) {
      lines.push(`任务描述: ${path.join(dirs().runs, instance, 'tasks', `${id}.md`)}`)
    }
    lines.push('提示词:')
    lines.push(full ? String(data.prompt || '') : short(data.prompt || '', 200))
  })

  if (tracked && state) {
    lines.push('')
    lines.push('## 运行状态')
    lines.push('这张图开了「记录运行状态」：进度用同一个工具的 state 动作记，不要直接编辑状态文件。')
    lines.push(`当前状态: ${state.status} · 轮次 ${state.round}`)
    for (const node of steps) {
      const entry = state.nodes[node.id] || { status: 'pending' }
      lines.push(`- ${node.id}: ${entry.status}${entry.note ? ` — ${entry.note}` : ''}`)
    }
  }

  lines.push('')
  lines.push('## 注意事项')
  const { problems } = validateDocument(doc, name)
  for (const problem of problems) lines.push(`- [${problem.level}] ${problem.path}: ${problem.message}`)
  if (problems.length === 0) lines.push('- 图校验通过。')
  lines.push('- 步骤之间只传执行结果：上游做完把结论写进自己的产出文件，下游从文件读，不要在计划里塞整段正文。')
  return lines.join('\n')
}

/* ---------------------------------------------------------------- 工作流实例 */

function slug(text) {
  return String(text).toLowerCase().replace(/[^\w\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'run'
}

function newRunId(name) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  return `${slug(name)}-${stamp}`
}

function runDir(runId) {
  return path.join(dirs().runs, runId)
}

function readRun(runId) {
  const file = path.join(runDir(runId), 'run.json')
  if (!existsSync(file)) fail('not_found', `没有实例 "${runId}"。用 runs 列出这张图的实例。`)
  const run = readJson(file, null)
  if (!run || typeof run !== 'object') fail('io_error', `实例文件读不出来：${file}`)
  return run
}

function saveRun(run) {
  writeJson(path.join(runDir(run.id), 'run.json'), run)
}

function listRuns(name) {
  const d = dirs()
  if (!existsSync(d.runs)) return []
  const out = []
  for (const entry of readdirSync(d.runs)) {
    const file = path.join(d.runs, entry, 'run.json')
    if (!existsSync(file)) continue
    const run = readJson(file, null)
    if (!run || typeof run !== 'object') continue
    if (name && run.workflow !== name) continue
    out.push(run)
  }
  return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
}

function stateText(run) {
  const lines = [`实例 ${run.id} · ${run.workflow}`, `状态: ${run.state.status} · 轮次 ${run.state.round} · 开始 ${run.createdAt}`, `更新: ${run.state.updatedAt}`]
  for (const [id, entry] of Object.entries(run.state.nodes)) {
    lines.push(`- ${id}: ${entry.status}${entry.note ? ` — ${entry.note}` : ''}${entry.at ? ` (${entry.at})` : ''}`)
  }
  if (run.state.log.length > 0) {
    lines.push('记录:')
    for (const item of run.state.log.slice(-8)) lines.push(`- ${item.at} ${item.text}`)
  }
  return lines.join('\n')
}

/** `state` 动作：不给 status 就是读，给了就是写（补时间、轮次、流水，不改别的）。 */
function applyState(run, args) {
  const node = typeof args.node === 'string' && args.node.trim() !== '' ? args.node.trim() : ''
  const status = typeof args.status === 'string' && args.status.trim() !== '' ? args.status.trim() : ''
  const note = typeof args.note === 'string' ? args.note : undefined

  if (status === '' && note === undefined) return stateText(run)

  if (node !== '') {
    if (!run.snapshot || !findNode(run.snapshot, node)) fail('not_found', `实例 ${run.id} 的图里没有节点 "${node}"。`)
    if (status !== '' && !RUN_STATUSES.includes(status)) {
      fail('invalid_args', `节点状态只能是 ${RUN_STATUSES.join(' / ')}。`)
    }
    const entry = run.state.nodes[node] || { status: 'pending' }
    if (status !== '') entry.status = status
    if (note !== undefined) entry.note = note
    entry.at = nowIso()
    run.state.nodes[node] = entry
    if (status === 'failed') run.state.status = 'failed'
  } else {
    if (status !== '' && !RUN_STATUSES.includes(status)) {
      fail('invalid_args', `实例状态只能是 ${RUN_STATUSES.join(' / ')}。`)
    }
    if (status !== '') {
      if (status === 'running' && run.state.status !== 'running') run.state.round += 1
      run.state.status = status
    }
    if (note !== undefined) run.state.note = note
  }

  run.state.updatedAt = nowIso()
  run.state.log.push({ at: run.state.updatedAt, text: `${node || '(整体)'} → ${status || '(note)'}${note ? `: ${note}` : ''}` })
  if (run.state.log.length > 200) run.state.log = run.state.log.slice(-200)
  saveRun(run)
  return `已记录。\n${stateText(run)}`
}

/* ---------------------------------------------------------------- 动作 */

function actionList(args) {
  const d = dirs()
  const names = listWorkflowNames()
  const lines = [`数据目录: ${d.root}`, `工作流（${names.length}）:`]
  if (names.length === 0) lines.push('- （还没有。用 create 新建一张空图。）')
  for (const name of names) {
    const doc = readJson(path.join(d.workflows, `${name}.json`), null)
    if (!doc) {
      lines.push(`- ${name}（文件读不出来）`)
      continue
    }
    const steps = stepsOf(doc)
    const goal = doc.settings?.goal ? ` · 目标: ${short(doc.settings.goal, 30)}` : ''
    lines.push(`- ${name} · ${steps.length} 步骤 · ${doc.edges.length} 连线 · 更新 ${doc.updatedAt || '未知'}${goal}`)
  }
  const templates = existsSync(d.templates) ? readdirSync(d.templates).filter((f) => f.endsWith('.json')) : []
  lines.push(`步骤模板（${templates.length}）:`)
  if (templates.length === 0) lines.push('- （还没有。用 save_as_template 把做好的步骤存下来。）')
  for (const file of templates.sort()) {
    const tpl = readJson(path.join(d.templates, file), null)
    lines.push(`- ${file.slice(0, -5)}${tpl?.label ? `（${tpl.label}）` : ''}${tpl?.prompt ? ` · ${short(tpl.prompt, 40)}` : ''}`)
  }
  return lines.join('\n')
}

function actionRead(args) {
  const name = checkName(args.workflow)
  const doc = readDocument(name)
  const nodeId = typeof args.node === 'string' && args.node.trim() !== '' ? args.node.trim() : ''

  if (nodeId !== '') {
    const node = findNode(doc, nodeId)
    if (!node) fail('not_found', `工作流 "${name}" 里没有节点 "${nodeId}"。`)
    return JSON.stringify({ workflow: name, node }, null, 2)
  }

  const steps = stepsOf(doc)
  const { problems } = validateDocument(doc, name)
  const lines = [
    `图 ${name} · ${steps.length} 步骤 · ${doc.edges.length} 连线`,
    `设置: 目标=${doc.settings?.goal || '（未设定）'} · 执行方式=${doc.settings?.mode || 'auto'} · 复用=${doc.settings?.reuse || 'auto'} · 记录运行状态=${doc.settings?.run_state === true}`,
    '步骤:',
  ]
  if (steps.length === 0) lines.push('- （空图）')
  for (const node of steps) {
    const data = node.data || {}
    const outputs = Array.isArray(data.outputs) && data.outputs.length > 0 ? ` · 产出 ${data.outputs.join(', ')}` : ''
    lines.push(`- ${node.id}${nodeLabel(node) ? `（${nodeLabel(node)}）` : ''} · 提示词 ${String(data.prompt || '').length} 字${outputs}`)
  }
  lines.push('连线:')
  if (doc.edges.length === 0) lines.push('- （无）')
  for (const edge of doc.edges) lines.push(`- ${edge.id || '?'}: ${edge.source} → ${edge.target}`)
  lines.push(`问题（${problems.filter((p) => p.level === 'error').length} 错误 / ${problems.filter((p) => p.level === 'warning').length} 警告）:`)
  lines.push(formatProblems(problems))
  lines.push('要读某个步骤的正文用 read 带 node。')
  return lines.join('\n')
}

function actionCheck(args) {
  const name = checkName(args.workflow)
  const doc = readDocument(name)
  const { problems } = validateDocument(doc, name)
  return `图 ${name} · ${stepsOf(doc).length} 步骤\n${formatProblems(problems)}`
}

function actionCompile(args) {
  const name = checkName(args.workflow)
  const doc = readDocument(name)
  const { problems } = validateDocument(doc, name)
  const errors = problems.filter((p) => p.level === 'error')
  if (errors.length > 0) {
    fail('invalid_args', `图 "${name}" 有 ${errors.length} 个错误，先修好再编译（不带 full 的 compile 会建实例，别浪费）。`, { problems: errors })
  }
  const full = args.full === true
  const goal = typeof args.goal === 'string' ? args.goal : ''
  const tracked = doc.settings?.run_state === true

  if (full) {
    return buildPlan(doc, name, { full: true, goal, tracked, instance: null })
  }

  const d = ensureDirs()
  let runId = newRunId(name)
  while (existsSync(runDir(runId))) runId = newRunId(name)
  const run = {
    id: runId,
    workflow: name,
    createdAt: nowIso(),
    goal: goal || doc.settings?.goal || '',
    snapshot: doc,
    state: { status: 'running', round: 1, updatedAt: nowIso(), note: '', nodes: {}, log: [{ at: nowIso(), text: '实例创建，计划已生成' }] },
  }
  mkdirSync(runDir(runId), { recursive: true })
  const tasksDir = path.join(runDir(runId), 'tasks')
  mkdirSync(tasksDir, { recursive: true })
  mkdirSync(path.join(runDir(runId), 'out'), { recursive: true })
  for (const node of stepsOf(doc)) {
    const body = [
      `# ${node.id}${nodeLabel(node) ? ` · ${nodeLabel(node)}` : ''}`,
      '',
      `工作流: ${name} · 实例: ${runId}`,
      `产出根目录: ${path.join(runDir(runId), 'out')}`,
      '',
      String(node.data?.prompt || ''),
    ].join('\n')
    writeFileSync(path.join(tasksDir, `${node.id}.md`), `${body}\n`, 'utf8')
  }
  saveRun(run)
  return `实例 ${runId} 已创建（任务描述在 ${tasksDir}）。\n\n${buildPlan(doc, name, {
    full: false,
    goal: run.goal,
    tracked,
    instance: runId,
    state: run.state,
  })}`
}

function actionCreate(args) {
  const name = checkName(args.workflow)
  const d = ensureDirs()
  if (existsSync(workflowPath(name))) fail('conflict', `工作流 "${name}" 已存在；要改它用 read 先看，或 rename_workflow 改名。`)
  const doc = emptyDocument()
  const goal = typeof args.goal === 'string' ? args.goal.trim() : ''
  if (goal !== '') doc.settings.goal = goal
  saveDocument(name, doc)
  return `已新建空图 "${name}"：${path.join(d.workflows, `${name}.json`)}\n下一步：read 读它，write_node 加步骤（提示词必填），connect 连起来，check 自查，最后 compile。`
}

function setField(target, key, value) {
  if (value === null) {
    delete target[key]
    return
  }
  if (typeof value === 'string' && value === '') {
    delete target[key]
    return
  }
  target[key] = value
}

function actionWriteNode(args) {
  const name = checkName(args.workflow)
  const doc = readDocument(name)
  const id = checkId(args.node, 'node')
  let node = findNode(doc, id)
  const created = node === null
  if (created) {
    if (stepsOf(doc).length >= MAX_NODES) fail('invalid_args', `步骤数已达上限 ${MAX_NODES}。`)
    if (typeof args.prompt !== 'string' || args.prompt.trim() === '') {
      fail('invalid_args', '新建步骤必须给 prompt：执行者拿不到任务。')
    }
    node = {
      id,
      type: NODE_TYPE,
      position: { x: 0, y: (doc.nodes.length + 1) * 160 },
      data: { label: '', prompt: '' },
    }
    doc.nodes.push(node)
  }

  const data = node.data
  if (args.label !== undefined) setField(data, 'label', args.label)
  if (args.prompt !== undefined) {
    if (typeof args.prompt !== 'string') fail('invalid_args', 'prompt 必须是字符串。')
    setField(data, 'prompt', args.prompt)
  }
  if (args.preset !== undefined) setField(data, 'preset', args.preset)
  if (args.model !== undefined) setField(data, 'model', args.model)
  if (args.outputs !== undefined) {
    if (args.outputs === null) delete data.outputs
    else if (!Array.isArray(args.outputs) || args.outputs.some((x) => typeof x !== 'string')) {
      fail('invalid_args', 'outputs 必须是字符串数组（数组整份替换）。')
    } else if (args.outputs.length === 0) delete data.outputs
    else data.outputs = args.outputs.map((x) => x.trim()).filter((x) => x !== '')
  }

  saveDocument(name, doc)
  const outputs = Array.isArray(data.outputs) && data.outputs.length > 0 ? ` · 产出 ${data.outputs.join(', ')}` : ''
  return `${created ? '已新建' : '已更新'}步骤 "${node.id}"${nodeLabel(node) ? `（${nodeLabel(node)}）` : ''}${outputs}。\n图 ${name}: ${stepsOf(doc).length} 步骤 · ${doc.edges.length} 连线`
}

function actionSetLabel(args) {
  const name = checkName(args.workflow)
  const doc = readDocument(name)
  const node = findNode(doc, checkId(args.node, 'node'))
  if (!node) fail('not_found', `工作流 "${name}" 里没有节点 "${args.node}"。`)
  if (typeof args.label !== 'string') fail('invalid_args', 'set_label 必须给 label（字符串；空串 = 清掉显示名）。')
  setField(node.data, 'label', args.label)
  saveDocument(name, doc)
  return `步骤 "${node.id}" 的显示名已改为 "${args.label}"（id 不可改）。`
}

function actionDeleteNode(args) {
  const name = checkName(args.workflow)
  const doc = readDocument(name)
  const node = findNode(doc, checkId(args.node, 'node'))
  if (!node) fail('not_found', `工作流 "${name}" 里没有节点 "${args.node}"。`)
  doc.nodes = doc.nodes.filter((n) => n !== node)
  const removed = doc.edges.filter((e) => e && (e.source === node.id || e.target === node.id))
  doc.edges = doc.edges.filter((e) => e && e.source !== node.id && e.target !== node.id)
  saveDocument(name, doc)
  return `已删步骤 "${node.id}"，连带删掉 ${removed.length} 条连线（${removed.map((e) => e.id).join(', ') || '无'}）。`
}

function actionConnect(args) {
  const name = checkName(args.workflow)
  const doc = readDocument(name)
  const from = checkId(args.from, 'from')
  const to = checkId(args.to, 'to')
  const source = findNode(doc, from)
  const target = findNode(doc, to)
  if (!source) fail('not_found', `起点 "${from}" 不在图 "${name}" 里。`)
  if (!target) fail('not_found', `终点 "${to}" 不在图 "${name}" 里。`)
  if (source === target) fail('invalid_args', '不能把步骤连到自己。')
  if (edgeExists(doc, source.id, target.id)) fail('conflict', `"${source.id}" → "${target.id}" 已经连过。`)
  const edge = { id: nextEdgeId(doc), source: source.id, target: target.id }
  if (typeof args.note === 'string' && args.note.trim() !== '') edge.data = { handoff_note: args.note.trim() }
  doc.edges.push(edge)
  saveDocument(name, doc)
  return `已连线 ${edge.id}: ${source.id} → ${target.id}。执行时上游的结论交给下游。`
}

function actionDisconnect(args) {
  const name = checkName(args.workflow)
  const doc = readDocument(name)
  let removed = []
  if (typeof args.edge === 'string' && args.edge.trim() !== '') {
    const key = args.edge.trim().toLowerCase()
    removed = doc.edges.filter((e) => String(e?.id || '').toLowerCase() === key)
    if (removed.length === 0) fail('not_found', `图 "${name}" 里没有连线 "${args.edge}"。`)
  } else {
    const from = checkId(args.from, 'from')
    const to = checkId(args.to, 'to')
    const source = findNode(doc, from)
    const target = findNode(doc, to)
    if (!source || !target) fail('not_found', `连线两端的节点必须都在图里（${from} / ${to}）。`)
    removed = doc.edges.filter((e) => e && e.source === source.id && e.target === target.id)
    if (removed.length === 0) fail('not_found', `"${source.id}" → "${target.id}" 没有连线。`)
  }
  const ids = new Set(removed.map((e) => e.id))
  doc.edges = doc.edges.filter((e) => !ids.has(e.id))
  saveDocument(name, doc)
  return `已断开 ${[...ids].join(', ')}。`
}

function actionRenameWorkflow(args) {
  const name = checkName(args.workflow)
  const doc = readDocument(name)
  const to = checkName(args.name, 'name')
  if (to === name) return `名字没变（"${name}"）。`
  if (existsSync(workflowPath(to))) fail('conflict', `已经有工作流叫 "${to}"。`)
  const d = ensureDirs()
  rmSync(workflowPath(name))
  doc.workflowId = doc.workflowId || name
  saveDocument(to, doc)
  return `已把 "${name}" 改名为 "${to}"（id 与实例不变）。旧文件已删除：${path.join(d.workflows, `${name}.json`)}`
}

function actionDeleteWorkflow(args) {
  const name = checkName(args.workflow)
  readDocument(name)
  const file = workflowPath(name)
  rmSync(file)
  const orphans = listRuns().filter((r) => r.workflow === name || String(r.id).startsWith(`${slug(name)}-`))
  return `已删除工作流 "${name}"（${file}）。留在 ${orphans.length} 个实例（不连带删，用 runs 还能看到）。`
}

function actionSaveAsTemplate(args) {
  const name = checkName(args.workflow)
  const doc = readDocument(name)
  const node = findNode(doc, checkId(args.node, 'node'))
  if (!node) fail('not_found', `工作流 "${name}" 里没有节点 "${args.node}"。`)
  const d = ensureDirs()
  const id = typeof args.name === 'string' && args.name.trim() !== '' ? checkId(args.name, 'name') : node.id
  const data = node.data || {}
  const template = {
    id,
    label: nodeLabel(node) || id,
    prompt: String(data.prompt || ''),
    outputs: Array.isArray(data.outputs) ? data.outputs : [],
    preset: data.preset,
    model: data.model,
    from: `${name}/${node.id}`,
    savedAt: nowIso(),
  }
  writeJson(path.join(d.templates, `${id}.json`), template)
  return `已把步骤 "${node.id}" 存成模板 "${id}"（${path.join(d.templates, `${id}.json`)}）。`
}

function actionConfigure(args) {
  const name = checkName(args.workflow)
  const doc = readDocument(name)
  const settings = doc.settings || (doc.settings = {})
  const changed = []

  if (args.goal !== undefined) {
    if (typeof args.goal !== 'string') fail('invalid_args', 'goal 必须是字符串（空串 = 清掉）。')
    if (args.goal.trim() === '') delete settings.goal
    else settings.goal = args.goal.trim()
    changed.push(`goal=${settings.goal || '（清掉）'}`)
  }
  if (args.mode !== undefined) {
    if (!MODES.includes(args.mode)) fail('invalid_args', `mode 只能是 ${MODES.join(' / ')}。`)
    if (args.mode === 'auto') delete settings.mode
    else settings.mode = args.mode
    changed.push(`mode=${settings.mode || 'auto'}`)
  }
  if (args.reuse !== undefined) {
    if (!REUSE.includes(args.reuse)) fail('invalid_args', `reuse 只能是 ${REUSE.join(' / ')}。`)
    if (args.reuse === 'auto') delete settings.reuse
    else settings.reuse = args.reuse
    changed.push(`reuse=${settings.reuse || 'auto'}`)
  }
  if (args.run_state !== undefined) {
    if (typeof args.run_state !== 'boolean') fail('invalid_args', 'run_state 必须是布尔值。')
    if (args.run_state) settings.run_state = true
    else delete settings.run_state
    changed.push(`run_state=${settings.run_state === true}`)
  }
  if (changed.length === 0) {
    return `图 ${name} 的设置：目标=${settings.goal || '（未设定）'} · 执行方式=${settings.mode || 'auto'} · 复用=${settings.reuse || 'auto'} · 记录运行状态=${settings.run_state === true}`
  }
  saveDocument(name, doc)
  return `已改 ${name} 的设置：${changed.join(' · ')}`
}

function actionHostInfo() {
  const d = dirs()
  const names = listWorkflowNames()
  const lines = [
    `数据目录: ${d.root}`,
    `（可用环境变量 AGH_WORKFLOW_LITE_HOME 覆盖；改了要重启会话才换目录。）`,
    `工作流 ${names.length} 个 · 上限 ${MAX_NODES} 个节点`,
    `可选的执行方式: ${MODES.join(' / ')}`,
    `可选的复用策略: ${REUSE.join(' / ')}`,
    `可记的运行状态: ${RUN_STATUSES.join(' / ')}`,
    '本机能力: 图文件仓储与计划编译可用；画布客户端、触发卡片（HTTP 监听/定时/进程池）、资源节点、子代理派发在本包里没有，不要承诺给用户。',
    '要选预设或模型，就看当前会话实际提供的那些；本工具不列会话目录。',
  ]
  return lines.join('\n')
}

function actionRuns(args) {
  const name = typeof args.workflow === 'string' && args.workflow.trim() !== '' ? checkName(args.workflow) : ''
  const runs = listRuns(name)
  const lines = [`实例（${runs.length}）${name ? ` · 图 ${name}` : ''}:`]
  if (runs.length === 0) lines.push('- （还没有。compile 不带 full 会建一个。）')
  for (const run of runs.slice(0, 30)) {
    const tracked = Object.values(run.state?.nodes || {})
    const done = tracked.filter((x) => x.status === 'done').length
    const total = Array.isArray(run.snapshot?.nodes) ? stepsOf(run.snapshot).length : tracked.length
    lines.push(`- ${run.id} · ${run.workflow} · ${run.state?.status || '未知'} · 轮次 ${run.state?.round ?? 1} · ${done}/${total} 步完成 · ${run.createdAt}`)
  }
  lines.push('用 resume 拿某个实例的计划接着跑；用 state 看或改进度。')
  return lines.join('\n')
}

function actionResume(args) {
  const runId = typeof args.run === 'string' && args.run.trim() !== '' ? args.run.trim() : ''
  if (runId === '') fail('invalid_args', 'resume 要给 run（实例 id）。先用 runs 列。')
  const run = readRun(runId)
  const doc = run.snapshot
  if (!doc || !Array.isArray(doc.nodes)) fail('io_error', `实例 ${runId} 的快照坏了，没有图可编译。`)
  const tracked = doc.settings?.run_state === true
  return `# 接着跑实例 ${runId}\n\n${buildPlan(doc, run.workflow, {
    full: false,
    goal: run.goal,
    tracked,
    instance: runId,
    state: run.state,
  })}`
}

function actionVersion(args) {
  const name = checkName(args.workflow)
  const d = ensureDirs()
  const dir = path.join(d.versions, name)
  const op = typeof args.op === 'string' && args.op.trim() !== '' ? args.op.trim() : 'list'

  if (op === 'list') {
    const items = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json') && !f.endsWith('.tmp')).sort().reverse() : []
    const lines = [`版本（${items.length}）· 图 ${name}:`]
    if (items.length === 0) lines.push('- （还没有。version 带 op=save 存一份。）')
    for (const file of items.slice(0, 20)) {
      const meta = readJson(path.join(dir, file), null)
      lines.push(`- ${file.slice(0, -5)}${meta?.note ? ` · ${meta.note}` : ''} · ${meta?.savedAt || ''}`)
    }
    return lines.join('\n')
  }

  if (op === 'save') {
    const doc = readDocument(name)
    const versionId = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)
    const record = { id: versionId, savedAt: nowIso(), note: typeof args.note === 'string' ? args.note : '', document: doc }
    writeJson(path.join(dir, `${versionId}.json`), record)
    return `已存版本 ${versionId}（${stepsOf(doc).length} 步骤）。`
  }

  if (op === 'restore') {
    const versionId = typeof args.version === 'string' ? args.version.trim() : ''
    if (versionId === '') fail('invalid_args', 'restore 要给 version（版本 id，用 op=list 看）。')
    const record = readJson(path.join(dir, `${versionId}.json`), null)
    if (!record || !record.document) fail('not_found', `图 "${name}" 没有版本 "${versionId}"。`)
    const current = readDocument(name)
    const backupId = `${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}-before-restore`
    writeJson(path.join(dir, `${backupId}.json`), { id: backupId, savedAt: nowIso(), note: `恢复 ${versionId} 前的现场`, document: current })
    saveDocument(name, record.document)
    return `已把 "${name}" 恢复到版本 ${versionId}；恢复前的现场存成 ${backupId}。`
  }

  if (op === 'note') {
    return '版本备注随 save 一起写：version 带 op=save 与 note。'
  }

  fail('invalid_args', `version 的 op 只能是 list / save / restore / note。`)
}

function actionState(args) {
  const runId = typeof args.run === 'string' && args.run.trim() !== '' ? args.run.trim() : ''
  if (runId === '') fail('invalid_args', 'state 要给 run（实例 id）。先用 runs 列。')
  return applyState(readRun(runId), args)
}

const HANDLERS = {
  list: actionList,
  read: actionRead,
  check: actionCheck,
  compile: actionCompile,
  create: actionCreate,
  write_node: actionWriteNode,
  set_label: actionSetLabel,
  delete_node: actionDeleteNode,
  connect: actionConnect,
  disconnect: actionDisconnect,
  rename_workflow: actionRenameWorkflow,
  delete_workflow: actionDeleteWorkflow,
  save_as_template: actionSaveAsTemplate,
  configure: actionConfigure,
  host_info: actionHostInfo,
  runs: actionRuns,
  resume: actionResume,
  state: actionState,
  version: actionVersion,
}

const ACTIONS = Object.keys(HANDLERS)

/* ---------------------------------------------------------------- 工具面 */

const DESCRIPTION = [
  '管理轻量工作流的图文件：一张图 = 一个 JSON（React Flow 原生 nodes/edges/viewport），',
  '每个步骤的提示词内联在 node.data.prompt。插件不执行任何节点，只把图编译成一份派发计划，执行由你组织。',
  '动作：list 列出图与步骤模板 / read 读图（不给 node 只回索引与问题，给 node 才回那一步的正文）/ ',
  'check 查一张图的全部问题 / compile 编译成派发计划（full=true 是整卷预览、不建实例；不带 full 会建一个实例并把任务描述写进 <数据目录>/runs/<实例>/tasks/，只在真要执行时用）/ ',
  'create 新建空图 / write_node 新建或覆盖一个步骤（新步骤必须给 prompt）/ set_label 改显示名（id 不可改）/ delete_node 删步骤（连带删线）/ ',
  'connect、disconnect 增删连线 / rename_workflow、delete_workflow 改名删图 / save_as_template 把一个步骤存成模板 / ',
  'configure 改图设置（goal 目标、mode 执行方式、reuse 复用执行者、run_state 记录运行状态）/ ',
  'host_info 看数据目录与本机可用的能力 / runs 列实例 / resume 拿一个实例的计划接着跑 / ',
  'state 看或改实例的运行状态（开了 run_state 的图按计划末尾「运行状态」段用它记进度，不要直接编辑状态文件）/ ',
  'version 管存下的版本（op: list / save / restore）。',
  '定位一律用 id，label 只用于显示。写入时：新建没给的用缺省，修改没给的不动；对象按字段合并，数组整份替换，对象给 null 恢复缺省，文字给空串清除。',
  '新建或修改图之前先读 skill workflow-authoring；开了运行状态的图执行时读 skill workflow-run-state。',
].join('')

const S = (description, extra = {}) => ({ [Kind]: 'String', [TypeBoxOptional]: 'Optional', type: 'string', description, ...extra })

const PARAMETERS = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      [Kind]: 'String',
      type: 'string',
      enum: ACTIONS,
      description: '要做的动作。先用 list / read 看清楚图，再写。',
    },
    workflow: S('工作流名（图文件名，不含 .json）。除 host_info 外都要。'),
    node: S('节点 id。read 读一步正文、write_node 定位、state 改某一步的状态都用它。'),
    label: S('步骤的显示名（可重复，只用于显示）。'),
    prompt: S('步骤的提示词（执行者拿到的任务）。新步骤必填。'),
    preset: S('新建会话用的 Agent 预设名；留空清除。'),
    model: S('这一步用的模型名；留空清除。'),
    outputs: {
      [Kind]: 'Array',
      [TypeBoxOptional]: 'Optional',
      type: 'array',
      items: { [Kind]: 'String', type: 'string' },
      description: '这一步的产出文件名（相对产出根目录）。数组整份替换。',
    },
    from: S('连线的起点节点 id。'),
    to: S('连线的终点节点 id。'),
    edge: S('连线 id（disconnect 按 id 断）。'),
    note: S('连线备注（交给下游的说明），或 state / version 的备注文字。'),
    name: S('新名字：rename_workflow 的目标名，或 save_as_template 的模板 id。'),
    goal: S('工作流目标（configure 改它；compile 也可临时给）。空串清除。'),
    mode: { [Kind]: 'String', [TypeBoxOptional]: 'Optional', type: 'string', enum: MODES, description: '执行方式：auto / serial / subagent / team。' },
    reuse: { [Kind]: 'String', [TypeBoxOptional]: 'Optional', type: 'string', enum: REUSE, description: '复用执行者：auto / reuse / fresh。' },
    run_state: { [Kind]: 'Boolean', [TypeBoxOptional]: 'Optional', type: 'boolean', description: 'true = 这张图记录运行状态（计划末尾带状态段）。' },
    full: { [Kind]: 'Boolean', [TypeBoxOptional]: 'Optional', type: 'boolean', description: 'compile 的整卷预览：不建实例、不写文件。' },
    run: S('工作流实例 id（resume / state 用）。'),
    status: { [Kind]: 'String', [TypeBoxOptional]: 'Optional', type: 'string', enum: RUN_STATUSES, description: 'state 要写的新状态。' },
    op: { [Kind]: 'String', [TypeBoxOptional]: 'Optional', type: 'string', enum: ['list', 'save', 'restore', 'note'], description: 'version 的子动作，缺省 list。' },
    version: S('版本 id（version op=restore 用）。'),
  },
}

function okText(text) {
  return { content: [{ type: 'text', text: text === undefined || text === null || text === '' ? '（没有输出）' : String(text) }] }
}

function errorText(error) {
  if (error instanceof ToolError) {
    const payload = { error: { code: error.code, message: error.message } }
    if (error.detail !== undefined) payload.error.detail = error.detail
    return { content: [{ type: 'text', text: `${error.message}\n${JSON.stringify(payload, null, 2)}` }], isError: true }
  }
  const message = error instanceof Error ? error.message : String(error)
  const payload = { error: { code: 'io_error', message } }
  return { content: [{ type: 'text', text: `工具执行失败：${message}\n${JSON.stringify(payload, null, 2)}` }], isError: true }
}

function executeAction(args) {
  const input = args && typeof args === 'object' ? args : {}
  const action = typeof input.action === 'string' ? input.action : ''
  const handler = HANDLERS[action]
  if (!handler) {
    fail('invalid_args', `未知动作 "${action}"。可用：${ACTIONS.join(' / ')}。`)
  }
  return handler(input)
}

function skillBody(relative) {
  try {
    const text = readFileSync(path.join(here, relative), 'utf8')
    return text.trim() === '' ? '' : text
  } catch {
    return ''
  }
}

/** 插件体：一个工具 + 两个技能。数据目录在 apply 时定住，运行中改环境变量要重启才换。 */
export const main = {
  name: '@xiaoso/agh-workflow-lite',
  inject: ['tools', 'skills'],

  apply(ctx) {
    const skills = [
      {
        name: 'workflow-authoring',
        description: '怎么设计一张轻量工作流图：步骤怎么拆、提示词怎么写、产出与连线怎么定、建完怎么自检。',
        file: 'skills/workflow-authoring/SKILL.md',
      },
      {
        name: 'workflow-run-state',
        description: '工作流实例的运行状态：字段含义、什么时候用 state 动作记进度、不要直接编辑状态文件。',
        file: 'skills/workflow-run-state/SKILL.md',
      },
    ]
    for (const skill of skills) {
      const body = skillBody(skill.file)
      if (body === '') continue
      try {
        ctx.skills.register({ name: skill.name, description: skill.description, body })
      } catch (error) {
        ctx.logger?.warn?.(`[workflow-lite] 技能 ${skill.name} 注册失败：${error?.message || error}`)
      }
    }

    ctx.tools.register({
      name: TOOL_NAME,
      description: DESCRIPTION,
      parameters: PARAMETERS,
      meta: {
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: false,
        isOpenWorld: false,
      },
      async execute(args) {
        try {
          return okText(executeAction(args))
        } catch (error) {
          return errorText(error)
        }
      },
    })
  },
}

export default main







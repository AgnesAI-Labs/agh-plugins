// Board ledger: the persisted card store plus every mutation the tools expose.
//
// The board is a single JSON document written atomically. It is the only
// authority over card columns, parent links, execution records and schedules,
// so a tool call either commits a complete new revision or changes nothing.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { CronError, isValidTimeZone, nextFireAfter, parseCron } from './cron.mjs'

export const BOARD_SCHEMA_VERSION = 1
export const STATUSES = ['todo', 'running', 'done', 'failed']
export const PERMISSIONS = ['read-only', 'workspace-write', 'danger-full-access']
export const DEFAULT_SESSION_PERMISSION = 'read-only'
export const PERMISSION_RANK = new Map([
  ['read-only', 0],
  ['workspace-write', 1],
  ['danger-full-access', 2],
])
export const SUBTASK_DEPTH_MIN = 1
export const SUBTASK_DEPTH_MAX = 3
export const DEFAULT_SUBTASK_DEPTH = 1
export const TASK_TAG_LIMIT = 8
export const TAG_NAME_MAX_LENGTH = 32
export const TAG_PROMPT_MAX_LENGTH = 200
export const EXECUTION_HISTORY_LIMIT = 20
export const EXECUTION_SUMMARY_LIMIT = 4000
export const LIST_LIMIT_DEFAULT = 50
export const LIST_LIMIT_MAX = 200
/** An occurrence older than this is a missed one: it is skipped, never fired late. */
export const SCHEDULE_GRACE_MS = 5 * 60 * 1000
export const ARCHIVABLE_STATUSES = ['todo', 'done', 'failed']

const TASK_FIELDS = [
  'id', 'title', 'status', 'description', 'parentId', 'subtaskCount', 'archivedAt', 'tags',
  'workspaceId', 'mode', 'permission', 'model', 'reasoningEffort', 'reuseSession',
  'schedule', 'permissionConfirmedAt', 'permissionPending',
  'executionCount', 'latestExecution', 'createdAt', 'updatedAt',
]

const TASK_DETAIL_FIELDS = [
  ...TASK_FIELDS,
  'prompt', 'depth', 'parent', 'subtasks', 'executions',
]

export class BoardError extends Error {
  constructor(code, message) {
    super(code + ': ' + message)
    this.name = 'BoardError'
    this.code = code
    this.reason = message
  }
}

export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

export function sessionDefaultPermission() {
  const raw = (process.env.AGH_TASK_BOARD_SESSION_PERMISSION || '').trim()
  return PERMISSIONS.includes(raw) ? raw : DEFAULT_SESSION_PERMISSION
}

export function maxSubtaskDepth() {
  const raw = Number(process.env.AGH_TASK_BOARD_MAX_SUBTASK_DEPTH)
  if (!Number.isFinite(raw)) return DEFAULT_SUBTASK_DEPTH
  return Math.min(Math.max(Math.trunc(raw), SUBTASK_DEPTH_MIN), SUBTASK_DEPTH_MAX)
}

export function boardDirectory() {
  const explicit = (process.env.AGH_TASK_BOARD_HOME || '').trim()
  if (explicit !== '') return path.resolve(explicit)
  return path.resolve(process.cwd(), '.agh-task-board')
}

export function boardFile() {
  return path.join(boardDirectory(), 'board.json')
}

function emptyBoard() {
  return { schemaVersion: BOARD_SCHEMA_VERSION, revision: 0, tasks: [] }
}

function normalizeLoaded(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BoardError('board-unreadable', 'board.json is not an object')
  }
  const tasks = []
  for (const entry of Array.isArray(raw.tasks) ? raw.tasks : []) {
    if (!entry || typeof entry !== 'object') continue
    if (typeof entry.id !== 'string' || typeof entry.title !== 'string') continue
    if (!STATUSES.includes(entry.status)) continue
    tasks.push({
      ...entry,
      description: typeof entry.description === 'string' ? entry.description : '',
      prompt: typeof entry.prompt === 'string' ? entry.prompt : '',
      executions: Array.isArray(entry.executions) ? entry.executions : [],
      tags: normalizeTags(entry.tags),
    })
  }
  return {
    schemaVersion: BOARD_SCHEMA_VERSION,
    revision: Number.isFinite(raw.revision) ? raw.revision : 0,
    tasks,
  }
}

export function readBoard() {
  const file = boardFile()
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptyBoard()
    throw new BoardError('board-unreadable', 'cannot read ' + file + ': ' + messageOf(error))
  }
  try {
    return normalizeLoaded(JSON.parse(text))
  } catch (error) {
    if (error instanceof BoardError) throw error
    throw new BoardError('board-unreadable', 'board.json is not valid JSON: ' + messageOf(error))
  }
}

/** Write via a sibling temp file and rename so a crash cannot leave a torn board. */
export function writeBoard(board) {
  const dir = boardDirectory()
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'board.json')
  const temp = path.join(dir, '.board-' + process.pid + '-' + crypto.randomBytes(4).toString('hex') + '.tmp')
  const next = { ...board, schemaVersion: BOARD_SCHEMA_VERSION, revision: (board.revision ?? 0) + 1 }
  fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', 'utf8')
  fs.renameSync(temp, file)
  return next
}

export function findTask(board, taskId) {
  return board.tasks.find(task => task.id === taskId)
}

export function requireTask(board, taskId) {
  const task = findTask(board, taskId)
  if (task === undefined) throw new BoardError('task-not-found', 'no task with id ' + taskId)
  return task
}

export function directSubtasks(board, taskId) {
  return board.tasks.filter(task => task.parentId === taskId)
}

export function taskDepth(board, taskId) {
  let depth = 0
  let current = findTask(board, taskId)
  const seen = new Set()
  while (current && current.parentId !== undefined && !seen.has(current.id)) {
    seen.add(current.id)
    current = findTask(board, current.parentId)
    depth += 1
    if (depth > board.tasks.length) break
  }
  return depth
}

export function ancestorsOf(board, taskId) {
  const chain = []
  const seen = new Set([taskId])
  let current = findTask(board, taskId)
  while (current && current.parentId !== undefined && !seen.has(current.parentId)) {
    const parent = findTask(board, current.parentId)
    if (parent === undefined) break
    chain.push(parent)
    seen.add(parent.id)
    current = parent
  }
  return chain
}

export function descendantIds(board, taskId) {
  const ids = new Set()
  const queue = [taskId]
  while (queue.length > 0) {
    const id = queue.shift()
    for (const child of directSubtasks(board, id)) {
      if (ids.has(child.id)) continue
      ids.add(child.id)
      queue.push(child.id)
    }
  }
  return [...ids]
}

export function openExecution(task) {
  return task.executions.find(execution => execution.endedAt === undefined)
}

export function normalizeTags(value) {
  if (!Array.isArray(value)) return undefined
  const tags = []
  const seen = new Set()
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    if (typeof entry.name !== 'string') continue
    const name = entry.name.trim()
    if (name === '' || name.length > TAG_NAME_MAX_LENGTH || seen.has(name)) continue
    const rawPrefix = typeof entry.promptPrefix === 'string' ? entry.promptPrefix.trim() : ''
    const promptPrefix = rawPrefix === '' ? undefined : rawPrefix.slice(0, TAG_PROMPT_MAX_LENGTH)
    seen.add(name)
    tags.push(promptPrefix === undefined ? { name } : { name, promptPrefix })
    if (tags.length >= TASK_TAG_LIMIT) break
  }
  return tags.length === 0 ? undefined : tags
}

export function normalizePermission(value) {
  if (value === undefined || value === null) return undefined
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '' || text === 'session-default') return null
  if (!PERMISSIONS.includes(text)) {
    throw new BoardError('invalid-permission', 'permission must be one of ' + PERMISSIONS.join(', ') + ' (or an empty string to clear it)')
  }
  return text
}

export function effectivePermission(task) {
  return task.permission
}

export function permissionPending(task, sessionDefault = sessionDefaultPermission()) {
  const rank = PERMISSION_RANK.get(effectivePermission(task)) ?? -1
  const base = PERMISSION_RANK.get(sessionDefault) ?? 0
  return rank > base && task.permissionConfirmedAt === undefined
}

export function resolveTimeZone(value, fallback) {
  if (value === null) return undefined
  if (value === undefined) return fallback
  const text = String(value).trim()
  if (text === '') return undefined
  if (!isValidTimeZone(text)) throw new BoardError('invalid-time-zone', 'unknown IANA time zone "' + text + '"')
  return text
}

export function hostTimeZone() {
  const configured = (process.env.AGH_TASK_BOARD_TIME_ZONE || '').trim()
  if (configured !== '' && isValidTimeZone(configured)) return configured
  const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone
  return isValidTimeZone(resolved) ? resolved : 'UTC'
}

export function scheduleView(schedule) {
  if (schedule === undefined) return undefined
  return {
    enabled: schedule.enabled,
    mode: schedule.mode,
    ...(schedule.cron === undefined ? {} : { cron: schedule.cron }),
    ...(schedule.at === undefined ? {} : { at: schedule.at }),
    ...(schedule.timeZone === undefined ? {} : { timeZone: schedule.timeZone }),
    ...(schedule.nextRunAt === undefined ? {} : { nextRunAt: schedule.nextRunAt }),
    ...(schedule.lastTriggeredAt === undefined ? {} : { lastTriggeredAt: schedule.lastTriggeredAt }),
    runCount: schedule.runCount,
    ...(schedule.maxRuns === undefined ? {} : { maxRuns: schedule.maxRuns }),
    ...(schedule.endedAt === undefined ? {} : { endedAt: schedule.endedAt }),
    ...(schedule.endedReason === undefined ? {} : { endedReason: schedule.endedReason }),
    ...(schedule.skippedAt === undefined ? {} : { skippedAt: schedule.skippedAt }),
    ...(schedule.skippedReason === undefined ? {} : { skippedReason: schedule.skippedReason }),
  }
}

export function executionView(execution) {
  return {
    id: execution.id,
    ...(execution.sessionId === undefined ? {} : { sessionId: execution.sessionId }),
    startedAt: execution.startedAt,
    ...(execution.endedAt === undefined ? {} : { endedAt: execution.endedAt }),
    ...(execution.result === undefined ? {} : { result: execution.result }),
    ...(execution.summary === undefined ? {} : { summary: execution.summary }),
    ...(execution.error === undefined ? {} : { error: execution.error }),
    ...(execution.errorCode === undefined ? {} : { errorCode: execution.errorCode }),
    ...(execution.retryHint === undefined ? {} : { retryHint: execution.retryHint }),
    ...(execution.initiatedBy === undefined ? {} : { initiatedBy: execution.initiatedBy }),
    ...(execution.external === true ? { external: true } : {}),
  }
}

export function tagView(tag) {
  return { name: tag.name, ...(tag.promptPrefix === undefined ? {} : { promptPrefix: tag.promptPrefix }) }
}

export function taskSummary(board, task, options = {}) {
  const latest = task.executions.at(-1)
  const subtaskCount = directSubtasks(board, task.id).length
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    ...(options.description === false ? {} : { description: task.description }),
    ...(task.parentId === undefined ? {} : { parentId: task.parentId }),
    ...(subtaskCount === 0 ? {} : { subtaskCount }),
    ...(task.archivedAt === undefined ? {} : { archivedAt: task.archivedAt }),
    ...(task.tags === undefined ? {} : { tags: task.tags.map(tagView) }),
    ...(task.workspaceId === undefined ? {} : { workspaceId: task.workspaceId }),
    ...(task.mode === undefined ? {} : { mode: task.mode }),
    ...(task.permission === undefined ? {} : { permission: task.permission }),
    ...(task.model === undefined ? {} : { model: task.model }),
    ...(task.reasoningEffort === undefined ? {} : { reasoningEffort: task.reasoningEffort }),
    ...(task.reuseSession === true ? { reuseSession: true } : {}),
    ...(task.schedule === undefined ? {} : { schedule: scheduleView(task.schedule) }),
    ...(task.permissionConfirmedAt === undefined ? {} : { permissionConfirmedAt: task.permissionConfirmedAt }),
    ...(permissionPending(task) ? { permissionPending: true } : {}),
    executionCount: task.executions.length,
    ...(latest === undefined || options.latestExecution === false ? {} : { latestExecution: executionView(latest) }),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  }
}

export function taskDetail(board, task, options = {}) {
  const parent = task.parentId === undefined ? undefined : findTask(board, task.parentId)
  const summaryOptions = {
    ...(options.description === undefined ? {} : { description: options.description }),
    ...(options.latestExecution === undefined ? {} : { latestExecution: options.latestExecution }),
  }
  return {
    ...taskSummary(board, task, summaryOptions),
    ...(options.prompt === false ? {} : { prompt: task.prompt }),
    depth: taskDepth(board, task.id),
    ...(parent === undefined ? {} : { parent: { id: parent.id, title: parent.title, status: parent.status } }),
    ...(options.subtasks === false ? {} : {
      subtasks: directSubtasks(board, task.id).map(child => taskSummary(board, child, summaryOptions)),
    }),
    ...(options.executions === false ? {} : {
      executions: task.executions.slice(-10).map(executionView),
    }),
  }
}

export function boardSummary(board, now = Date.now()) {
  const counts = { todo: 0, running: 0, done: 0, failed: 0, archived: 0 }
  for (const task of board.tasks) {
    if (task.archivedAt !== undefined) counts.archived += 1
    else if (counts[task.status] !== undefined) counts[task.status] += 1
  }
  return {
    revision: board.revision,
    timeZone: hostTimeZone(),
    store: boardFile(),
    maxSubtaskDepth: maxSubtaskDepth(),
    sessionDefaultPermission: sessionDefaultPermission(),
    counts,
    dueSchedules: dueSchedules(board, now).map(entry => ({
      taskId: entry.task.id,
      title: entry.task.title,
      mode: entry.task.schedule.mode,
      nextRunAt: entry.task.schedule.nextRunAt,
      fireable: entry.fireable,
      missed: entry.missed,
    })),
  }
}

export function fieldProjection(raw, allowed) {
  if (raw === undefined) return {}
  if (!Array.isArray(raw) || raw.some(item => typeof item !== 'string')) {
    return { error: 'fields must be an array of field names' }
  }
  if (raw.length === 0) return { error: 'fields must name at least one field' }
  const invalid = raw.filter(name => !allowed.includes(name))
  if (invalid.length > 0) {
    return { error: 'unknown field(s): ' + invalid.join(', ') + '; allowed fields: ' + allowed.join(', ') }
  }
  return { selected: new Set(raw) }
}

export function projectFields(view, selected) {
  if (selected === undefined) return view
  const projected = {}
  for (const key of selected) {
    if (Object.prototype.hasOwnProperty.call(view, key)) projected[key] = view[key]
  }
  return projected
}

export { TASK_FIELDS, TASK_DETAIL_FIELDS }

// ---------------------------------------------------------------- scheduling

export function scheduleStopReasons() {
  return ['fired', 'limit', 'no-target', 'missed', 'busy']
}

function scheduleBudget(schedule) {
  if (schedule.mode === 'once') return 1
  return schedule.maxRuns
}

function scheduleExhausted(schedule) {
  const budget = scheduleBudget(schedule)
  return budget !== undefined && schedule.runCount >= budget
}

function computeNextRun(schedule, fromMs, timeZone) {
  if (schedule.mode === 'once') {
    return schedule.at !== undefined && schedule.at > fromMs ? schedule.at : undefined
  }
  if (schedule.cron === undefined) return undefined
  const rule = parseCron(schedule.cron)
  return nextFireAfter(rule, fromMs, timeZone ?? hostTimeZone())
}

function normalizeScheduleInput(input, previous, now) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new BoardError('invalid-schedule', 'schedule must be an object')
  }
  const mode = input.mode ?? previous?.mode ?? 'cron'
  if (mode !== 'cron' && mode !== 'once') {
    throw new BoardError('invalid-schedule', 'schedule mode must be "cron" or "once"')
  }
  const timeZone = resolveTimeZone(
    input.timeZone === null ? null : input.timeZone,
    previous?.timeZone ?? hostTimeZone(),
  )
  const schedule = {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : previous?.enabled ?? true,
    mode,
    runCount: previous?.runCount ?? 0,
    ...(timeZone === undefined ? {} : { timeZone }),
  }
  if (mode === 'cron') {
    const cron = input.cron ?? previous?.cron
    if (typeof cron !== 'string' || cron.trim() === '') {
      throw new BoardError('invalid-schedule', 'a cron schedule needs a 5-field cron expression')
    }
    try {
      parseCron(cron)
    } catch (error) {
      if (error instanceof CronError) throw new BoardError('invalid-cron', error.message)
      throw error
    }
    schedule.cron = cron.trim().split(/\s+/).join(' ')
  } else {
    const at = input.at ?? (typeof input.atMs === 'number' ? input.atMs : undefined) ?? previous?.at
    if (!Number.isFinite(at)) throw new BoardError('invalid-schedule', 'a one-shot schedule needs at (ms since epoch)')
    if (at <= now) throw new BoardError('invalid-schedule', 'at must be in the future')
    schedule.at = Math.trunc(at)
  }
  const rawMax = input.maxRuns
  if (rawMax === null) {
    // explicit clear
  } else if (rawMax !== undefined) {
    if (!Number.isInteger(rawMax) || rawMax < 0) {
      throw new BoardError('invalid-schedule', 'maxRuns must be a whole number (0 clears the cap)')
    }
    if (rawMax > 0) schedule.maxRuns = rawMax
  } else if (previous?.maxRuns !== undefined) {
    schedule.maxRuns = previous.maxRuns
  }
  if (schedule.endedAt !== undefined && input.enabled !== true) delete schedule.nextRunAt
  schedule.nextRunAt = schedule.enabled ? computeNextRun(schedule, now, timeZone) : undefined
  if (schedule.enabled && schedule.nextRunAt === undefined && schedule.mode === 'cron') {
    throw new BoardError('invalid-cron', 'the cron expression never fires within a year')
  }
  return schedule
}

/** The state a missed occurrence leaves behind: skipped, or ended, never late. */
function skipMissedOccurrence(schedule, now) {
  if (schedule.mode === 'once') {
    return { ...schedule, enabled: false, nextRunAt: undefined, endedAt: now, endedReason: 'missed' }
  }
  const next = schedule.cron === undefined ? undefined : computeNextRun(schedule, now, schedule.timeZone)
  if (next === undefined) {
    return { ...schedule, enabled: false, nextRunAt: undefined, endedAt: now, endedReason: 'no-target' }
  }
  return { ...schedule, nextRunAt: next, skippedAt: now, skippedReason: 'missed' }
}

/** Rules whose next fire instant has passed. Missed instants are never replayed. */
export function dueSchedules(board, now = Date.now()) {
  const due = []
  for (const task of board.tasks) {
    const schedule = task.schedule
    if (schedule === undefined || schedule.enabled !== true) continue
    if (task.archivedAt !== undefined) continue
    if (schedule.endedAt !== undefined || schedule.nextRunAt === undefined) continue
    if (schedule.nextRunAt > now) continue
    const fireable = now - schedule.nextRunAt <= SCHEDULE_GRACE_MS
    due.push({ task, schedule, missed: !fireable, fireable })
  }
  return due.sort((a, b) => a.schedule.nextRunAt - b.schedule.nextRunAt)
}

// ------------------------------------------------------------------- actions

export function listTasks(filters = {}) {
  const board = readBoard()
  const now = Date.now()
  const limit = Number.isFinite(filters.limit)
    ? Math.min(Math.max(Math.trunc(filters.limit), 1), LIST_LIMIT_MAX)
    : LIST_LIMIT_DEFAULT
  if (filters.status !== undefined && !STATUSES.includes(filters.status)) {
    throw new BoardError('invalid-status', 'status must be one of ' + STATUSES.join(', '))
  }
  const query = typeof filters.query === 'string' ? filters.query.trim().toLowerCase() : ''
  const tag = typeof filters.tag === 'string' ? filters.tag.trim() : ''
  const projection = fieldProjection(filters.fields, TASK_FIELDS)
  if (projection.error !== undefined) throw new BoardError('invalid-fields', projection.error)
  const matched = board.tasks.filter(task => {
    if (filters.includeArchived !== true && task.archivedAt !== undefined) return false
    if (filters.status !== undefined && task.status !== filters.status) return false
    if (typeof filters.parentId === 'string' && filters.parentId !== '' && task.parentId !== filters.parentId) return false
    if (filters.rootsOnly === true && task.parentId !== undefined) return false
    if (tag !== '' && !(task.tags ?? []).some(item => item.name === tag)) return false
    if (query !== '') {
      const haystack = [task.title, task.description, task.prompt, ...(task.tags ?? []).map(item => item.name)]
        .join('\n')
        .toLowerCase()
      if (!haystack.includes(query)) return false
    }
    return true
  })
  const rows = matched.slice(0, limit).map(task => projectFields(
    taskSummary(board, task, {
      description: filters.includeDescription !== false,
      latestExecution: filters.includeLatestExecution !== false,
    }),
    projection.selected,
  ))
  return { ok: true, board: boardSummary(board, now), matched: matched.length, tasks: rows }
}

export function getTask(taskId, options = {}) {
  const board = readBoard()
  const task = requireTask(board, taskId)
  const projection = fieldProjection(options.fields, TASK_DETAIL_FIELDS)
  if (projection.error !== undefined) throw new BoardError('invalid-fields', projection.error)
  const detail = taskDetail(board, task, {
    prompt: options.includePrompt !== false,
    description: options.includeDescription !== false,
    subtasks: options.includeSubtasks !== false,
    executions: options.includeExecutions !== false,
    latestExecution: options.includeLatestExecution !== false,
  })
  return { ok: true, task: projectFields(detail, projection.selected) }
}

export function createTask(input) {
  const board = readBoard()
  const now = Date.now()
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (title === '') throw new BoardError('title-required', 'title must not be blank')
  let parent
  if (typeof input.parentId === 'string' && input.parentId.trim() !== '') {
    parent = requireTask(board, input.parentId.trim())
    if (parent.archivedAt !== undefined) throw new BoardError('parent-archived', 'parent task is archived')
    if (taskDepth(board, parent.id) + 1 > maxSubtaskDepth()) {
      throw new BoardError(
        'subtask-depth-exceeded',
        'subtask depth limit is ' + maxSubtaskDepth() + '; create the card at the root or raise AGH_TASK_BOARD_MAX_SUBTASK_DEPTH',
      )
    }
  }
  // A subtask inherits every execution target it does not override, including
  // the parent permission and the human confirmation the parent already carries.
  const explicitPermission = normalizePermission(input.permission)
  const permission = explicitPermission === null
    ? undefined
    : explicitPermission ?? parent?.permission
  const inheritedConfirmation = explicitPermission === undefined &&
    parent?.permissionConfirmedAt !== undefined &&
    permission === parent.permission
    ? parent.permissionConfirmedAt
    : undefined
  const pick = (value, inherited) => {
    const text = typeof value === 'string' ? value.trim() : ''
    if (text !== '') return text
    return inherited
  }
  const tags = normalizeTags(input.tags)
  const id = crypto.randomUUID()
  const task = {
    id,
    title,
    description: typeof input.description === 'string' ? input.description : '',
    prompt: typeof input.prompt === 'string' && input.prompt.trim() !== '' ? input.prompt : title,
    status: 'todo',
    createdAt: now,
    updatedAt: now,
    executions: [],
    ...(parent === undefined ? {} : { parentId: parent.id }),
    ...(permission === undefined ? {} : { permission }),
    ...(inheritedConfirmation === undefined ? {} : { permissionConfirmedAt: inheritedConfirmation }),
    ...(pick(input.workspaceId, parent?.workspaceId) === undefined ? {} : { workspaceId: pick(input.workspaceId, parent?.workspaceId) }),
    ...(pick(input.mode, parent?.mode) === undefined ? {} : { mode: pick(input.mode, parent?.mode) }),
    ...(pick(input.model, parent?.model) === undefined ? {} : { model: pick(input.model, parent?.model) }),
    ...(pick(input.reasoningEffort, parent?.reasoningEffort) === undefined
      ? {}
      : { reasoningEffort: pick(input.reasoningEffort, parent?.reasoningEffort) }),
    ...(input.reuseSession === true ? { reuseSession: true } : {}),
    ...(tags === undefined ? {} : { tags }),
  }
  if (input.schedule !== undefined) {
    task.schedule = normalizeScheduleInput(input.schedule, undefined, now)
  }
  const next = writeBoard({ ...board, tasks: [...board.tasks, task] })
  return taskDetail(next, findTask(next, id))
}

export function updateTask(taskId, patch = {}) {
  const board = readBoard()
  const task = requireTask(board, taskId)
  const hasExecutions = task.executions.length > 0
  const changes = {}
  if (patch.title !== undefined) {
    const title = typeof patch.title === 'string' ? patch.title.trim() : ''
    if (title === '') throw new BoardError('title-required', 'title must not be blank')
    changes.title = title
  }
  if (patch.description !== undefined) changes.description = String(patch.description)
  if (patch.prompt !== undefined) changes.prompt = String(patch.prompt)
  if (hasExecutions) {
    for (const frozen of ['title', 'description', 'prompt']) {
      if (changes[frozen] !== undefined && changes[frozen] !== task[frozen]) {
        throw new BoardError('card-frozen', frozen + ' is frozen because the card already has an execution record')
      }
    }
  }
  let clearPermission = false
  if (patch.permission !== undefined) {
    const permission = normalizePermission(patch.permission)
    if (permission === null || permission === undefined) clearPermission = true
    else changes.permission = permission
  }
  for (const key of ['workspaceId', 'mode', 'model', 'reasoningEffort']) {
    if (patch[key] === undefined) continue
    const text = String(patch[key]).trim()
    if (text === '') continue
    changes[key] = text
  }
  const cleared = []
  for (const key of ['workspaceId', 'mode', 'model', 'reasoningEffort']) {
    if (patch[key] === '') cleared.push(key)
  }
  if (patch.reuseSession !== undefined) {
    if (patch.reuseSession === true) changes.reuseSession = true
    else cleared.push('reuseSession')
  }
  if (patch.tags !== undefined) {
    const tags = normalizeTags(patch.tags)
    if (tags === undefined) cleared.push('tags')
    else changes.tags = tags
  }
  if (patch.schedule !== undefined) {
    changes.schedule = normalizeScheduleInput(patch.schedule, task.schedule, Date.now())
  }
  for (const key of cleared) delete changes[key]
  const updated = { ...task, ...changes, updatedAt: Date.now() }
  for (const key of cleared) delete updated[key]
  if (clearPermission) {
    delete updated.permission
    delete updated.permissionConfirmedAt
  } else if (changes.permission !== undefined && changes.permission !== task.permission) {
    delete updated.permissionConfirmedAt
  }
  const next = writeBoard({ ...board, tasks: board.tasks.map(item => (item.id === taskId ? updated : item)) })
  return taskDetail(next, findTask(next, taskId))
}

export function setParent(taskId, parentId) {
  const board = readBoard()
  const task = requireTask(board, taskId)
  if (openExecution(task) !== undefined) {
    throw new BoardError('execution-open', 'the card has an unsettled execution; settle it before changing its link')
  }
  const updated = { ...task, updatedAt: Date.now() }
  if (parentId === null || parentId === '') {
    delete updated.parentId
  } else {
    const parent = requireTask(board, parentId)
    if (parent.archivedAt !== undefined) throw new BoardError('parent-archived', 'parent task is archived')
    if (parentId === taskId) throw new BoardError('cycle', 'a task cannot be its own parent')
    if (descendantIds(board, taskId).includes(parentId)) {
      throw new BoardError('cycle', 'the new parent is a descendant of this task')
    }
    const height = 1 + subtreeHeight(board, taskId)
    if (taskDepth(board, parentId) + height > maxSubtaskDepth()) {
      throw new BoardError(
        'subtask-depth-exceeded',
        'the resulting depth exceeds the limit of ' + maxSubtaskDepth(),
      )
    }
    updated.parentId = parentId
  }
  const next = writeBoard({ ...board, tasks: board.tasks.map(item => (item.id === taskId ? updated : item)) })
  return taskSummary(next, findTask(next, taskId))
}

function subtreeHeight(board, taskId) {
  const children = directSubtasks(board, taskId)
  if (children.length === 0) return 0
  return 1 + Math.max(...children.map(child => subtreeHeight(board, child.id)))
}

function retainExecutions(executions) {
  if (executions.length <= EXECUTION_HISTORY_LIMIT) return [...executions]
  const open = executions.filter(execution => execution.endedAt === undefined)
  const settled = executions.filter(execution => execution.endedAt !== undefined)
  const keep = Math.max(EXECUTION_HISTORY_LIMIT - open.length, 0)
  return [...settled.slice(Math.max(settled.length - keep, 0)), ...open]
}

function promptFor(task) {
  const prefix = (task.tags ?? []).map(tag => tag.promptPrefix).filter(Boolean)
  if (prefix.length === 0) return task.prompt
  return prefix.join('\n') + '\n\n' + task.prompt
}

export function runTask(taskId, options = {}) {
  const board = readBoard()
  const task = requireTask(board, taskId)
  const now = Date.now()
  if (task.archivedAt !== undefined) throw new BoardError('task-archived', 'restore the card before running it')
  const open = openExecution(task)
  if (open !== undefined) {
    throw new BoardError('run-in-flight', 'the card already has an open execution ' + open.id + '; settle it first')
  }
  if (permissionPending(task, sessionDefaultPermission())) {
    throw new BoardError(
      'confirmation-required',
      'the card permission ' + task.permission + ' is above the session default ' + sessionDefaultPermission() +
      ' and no human confirmed it; lower the pin with task_board_update, or raise AGH_TASK_BOARD_SESSION_PERMISSION for this deployment',
    )
  }
  const scheduled = options.scheduled === true
  if (scheduled) {
    const schedule = task.schedule
    if (schedule === undefined || schedule.enabled !== true || schedule.nextRunAt === undefined) {
      throw new BoardError('not-scheduled', 'the card has no armed schedule')
    }
    if (schedule.nextRunAt > now) {
      throw new BoardError('not-due', 'the next scheduled run is at ' + new Date(schedule.nextRunAt).toISOString())
    }
    if (now - schedule.nextRunAt > SCHEDULE_GRACE_MS) {
      // A missed occurrence is skipped exactly like the host scheduler skips it:
      // a one-shot stops as missed, a recurring rule moves to its next future
      // instant and records the skip. It is never fired late.
      const skipped = skipMissedOccurrence(schedule, now)
      const next = writeBoard({
        ...board,
        tasks: board.tasks.map(item => (item.id === taskId ? { ...item, schedule: skipped, updatedAt: now } : item)),
      })
      const state = scheduleView(skipped)
      throw new BoardError(
        'occurrence-missed',
        'the occurrence at ' + new Date(schedule.nextRunAt).toISOString() + ' is more than ' +
        Math.round(SCHEDULE_GRACE_MS / 60000) + ' minutes old, so it was skipped rather than fired late: ' +
        (skipped.endedReason !== undefined
          ? 'the rule ended (' + skipped.endedReason + ')'
          : 'the rule moved on to ' + new Date(skipped.nextRunAt).toISOString()) +
        ' ' + JSON.stringify(scheduleView(state)) + ' ' + JSON.stringify({ revision: next.revision }),
      )
    }
  }
  if (options.rerun === true && task.status !== 'done' && task.status !== 'failed') {
    throw new BoardError('not-settled', 'rerun only applies to a settled card in the done or failed column')
  }
  const execution = {
    id: crypto.randomUUID(),
    startedAt: now,
    ...(typeof options.sessionId === 'string' && options.sessionId !== '' ? { sessionId: options.sessionId } : {}),
    ...(typeof options.initiator === 'string' && options.initiator !== '' ? { initiatedBy: options.initiator } : {}),
    ...(scheduled ? { scheduled: true } : {}),
  }
  let schedule = task.schedule
  if (scheduled) {
    const budget = scheduleBudget(schedule)
    const runCount = schedule.runCount + 1
    const nextFrom = Math.max(now, schedule.nextRunAt)
    const nextRunAt = schedule.mode === 'once' ? undefined : computeNextRun({ ...schedule, runCount }, nextFrom, schedule.timeZone)
    const exhausted = budget !== undefined && runCount >= budget
    schedule = {
      ...schedule,
      runCount,
      lastTriggeredAt: now,
      ...(nextRunAt === undefined ? {} : { nextRunAt }),
      ...(nextRunAt === undefined
        ? { endedAt: now, endedReason: schedule.mode === 'once' ? 'fired' : 'limit' }
        : {}),
      ...(exhausted && nextRunAt !== undefined ? { endedAt: now, endedReason: 'limit' } : {}),
    }
    if (nextRunAt === undefined || exhausted) delete schedule.nextRunAt
  } else if (task.schedule !== undefined && task.schedule.enabled === true) {
    // A manual run never consumes the schedule budget and never re-arms it.
    const nextRunAt = task.schedule.nextRunAt !== undefined && task.schedule.nextRunAt > now
      ? task.schedule.nextRunAt
      : computeNextRun(task.schedule, now, task.schedule.timeZone)
    schedule = { ...task.schedule, ...(nextRunAt === undefined ? {} : { nextRunAt }) }
  }
  const updated = {
    ...task,
    status: 'running',
    updatedAt: now,
    executions: retainExecutions([...task.executions, execution]),
    ...(schedule === undefined ? {} : { schedule }),
  }
  const next = writeBoard({ ...board, tasks: board.tasks.map(item => (item.id === taskId ? updated : item)) })
  return {
    ok: true,
    executionId: execution.id,
    prompt: promptFor(updated),
    task: taskSummary(next, findTask(next, taskId)),
  }
}

export function settleTask(taskId, verdict, options = {}) {
  const board = readBoard()
  const task = requireTask(board, taskId)
  const now = Date.now()
  if (verdict !== 'succeeded' && verdict !== 'failed') {
    throw new BoardError('invalid-result', 'result must be succeeded or failed')
  }
  const initiator = typeof options.initiatedBy === 'string' ? options.initiatedBy.trim() : ''
  if (initiator === '') {
    throw new BoardError('missing-initiator', 'record-outcome needs initiatedBy naming who completed the work')
  }
  const summary = typeof options.summary === 'string' ? options.summary.trim().slice(0, EXECUTION_SUMMARY_LIMIT) : ''
  const open = openExecution(task)
  const record = {
    id: open?.id ?? crypto.randomUUID(),
    startedAt: open?.startedAt ?? now,
    endedAt: now,
    result: verdict,
    initiatedBy: initiator,
    external: true,
    ...(summary === '' ? {} : { summary }),
    ...(open?.sessionId === undefined ? {} : { sessionId: open.sessionId }),
  }
  const executions = open === undefined
    ? [...task.executions, record]
    : task.executions.map(execution => (execution.id === open.id ? record : execution))
  const updated = {
    ...task,
    status: verdict === 'succeeded' ? 'done' : 'failed',
    updatedAt: now,
    executions: retainExecutions(executions),
  }
  const next = writeBoard({ ...board, tasks: board.tasks.map(item => (item.id === taskId ? updated : item)) })
  return taskSummary(next, findTask(next, taskId))
}

export function manageTask(taskId, action, options = {}) {
  const board = readBoard()
  const task = requireTask(board, taskId)
  const now = Date.now()
  const open = openExecution(task)
  if (action === 'record-outcome') {
    return settleTask(taskId, options.result, options)
  }
  if (STATUSES.includes(action.replace(/^move-/, '')) && action.startsWith('move-')) {
    if (open !== undefined) {
      throw new BoardError('execution-open', 'the card has an open execution; task_board_run owns its column until it settles')
    }
    const status = action.slice('move-'.length)
    const updated = { ...task, status, updatedAt: now }
    const next = writeBoard({ ...board, tasks: board.tasks.map(item => (item.id === taskId ? updated : item)) })
    return taskSummary(next, findTask(next, taskId))
  }
  if (action === 'settle') {
    if (open === undefined) {
      throw new BoardError('no-open-execution', 'the card has no open execution to settle')
    }
    const record = {
      id: open.id,
      startedAt: open.startedAt,
      endedAt: now,
      result: 'cancelled',
      error: 'settled by ' + (options.initiator ?? 'the operator'),
      errorCode: 'settled-by-operator',
    }
    const updated = {
      ...task,
      status: 'todo',
      updatedAt: now,
      executions: retainExecutions(task.executions.map(execution => (execution.id === open.id ? record : execution))),
    }
    const next = writeBoard({ ...board, tasks: board.tasks.map(item => (item.id === taskId ? updated : item)) })
    return taskSummary(next, findTask(next, taskId))
  }
  if (action === 'archive' || action === 'restore') {
    if (action === 'archive') {
      if (task.archivedAt !== undefined) {
        throw new BoardError('already-archived', 'the card is already archived')
      }
      const group = [taskId, ...descendantIds(board, taskId)]
        .map(id => findTask(board, id))
        .filter(member => member !== undefined && member.archivedAt === undefined)
      const declining = group.find(member => !ARCHIVABLE_STATUSES.includes(member.status))
      if (declining !== undefined) {
        throw new BoardError(
          'not-archivable',
          'a card in the ' + declining.status + ' column cannot be archived; only ' + ARCHIVABLE_STATUSES.join(', ') + ' cards are',
        )
      }
      for (const member of group) {
        if (openExecution(member) !== undefined) {
          throw new BoardError('execution-open', 'task ' + member.id + ' has an unsettled execution')
        }
      }
      const targets = new Set([taskId, ...descendantIds(board, taskId)])
      // Archive leaves every ancestor on the board; only the card and its
      // descendants leave, and each armed schedule is disarmed as it goes.
      const next = writeBoard({
        ...board,
        tasks: board.tasks.map(item => {
          if (!targets.has(item.id) || item.archivedAt !== undefined) return item
          const schedule = item.schedule === undefined
            ? undefined
            : { ...item.schedule, enabled: false, nextRunAt: undefined }
          return {
            ...item,
            ...(schedule === undefined ? {} : { schedule }),
            archivedAt: now,
            updatedAt: now,
          }
        }),
      })
      return taskSummary(next, findTask(next, taskId))
    }
    if (task.archivedAt === undefined) {
      throw new BoardError('not-archived', 'the card is not archived')
    }
    const subtree = new Set([taskId, ...descendantIds(board, taskId)])
    const withAncestors = new Set([...subtree, ...ancestorsOf(board, taskId).map(item => item.id)])
    const next = writeBoard({
      ...board,
      tasks: board.tasks.map(item => {
        if (!withAncestors.has(item.id) || item.archivedAt === undefined) return item
        const restored = { ...item, updatedAt: now }
        delete restored.archivedAt
        return restored
      }),
    })
    return taskSummary(next, findTask(next, taskId))
  }
  if (action === 'delete') {
    if (open !== undefined) throw new BoardError('execution-open', 'the card has an open execution')
    const children = directSubtasks(board, taskId)
    if (children.length > 0) {
      throw new BoardError('has-subtasks', 'delete or detach its ' + children.length + ' subtask(s) first')
    }
    writeBoard({ ...board, tasks: board.tasks.filter(item => item.id !== taskId) })
    return { id: taskId, deleted: true }
  }
  throw new BoardError('unknown-action', 'unsupported action ' + action)
}

export function setSchedule(taskId, patch = {}) {
  const board = readBoard()
  const task = requireTask(board, taskId)
  const now = Date.now()
  if (
    patch.enabled === undefined &&
    patch.mode === undefined &&
    patch.cron === undefined &&
    patch.at === undefined &&
    patch.timeZone === undefined &&
    patch.maxRuns === undefined
  ) {
    throw new BoardError('nothing-to-change', 'pass enabled, mode, cron, at, timeZone and/or maxRuns')
  }
  const merged = {
    enabled: patch.enabled ?? task.schedule?.enabled ?? true,
    mode: patch.mode ?? task.schedule?.mode ?? 'cron',
    ...(patch.cron !== undefined ? { cron: patch.cron } : task.schedule?.cron === undefined ? {} : { cron: task.schedule.cron }),
    ...(patch.at !== undefined ? { at: patch.at } : task.schedule?.at === undefined ? {} : { at: task.schedule.at }),
    ...(patch.timeZone !== undefined
      ? { timeZone: patch.timeZone === '' ? null : patch.timeZone }
      : task.schedule?.timeZone === undefined ? {} : { timeZone: task.schedule.timeZone }),
    ...(patch.maxRuns !== undefined ? { maxRuns: patch.maxRuns } : {}),
  }
  const schedule = normalizeScheduleInput(merged, task.schedule, now)
  const updated = { ...task, schedule, updatedAt: now }
  const next = writeBoard({ ...board, tasks: board.tasks.map(item => (item.id === taskId ? updated : item)) })
  return { schedule: scheduleView(schedule), task: taskSummary(next, findTask(next, taskId)) }
}

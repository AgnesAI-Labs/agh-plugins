// AGH community plugin: task board ledger with agent-facing card tools.
//
// The upstream package is a web-GUI plugin: a Host-authoritative board, a React
// client mounted in the GUI sidebar, Host cron scheduling, and a bundle of
// `task_board_*` agent tools. AGH plugins expose tools, skills, hooks,
// services, projections, slots, resources, eventLog, providers and
// profileRuntime, but no host-side session launcher and no board GUI, so this
// conversion keeps the part that maps cleanly:
//
//   * the eight `task_board_*` tools, backed by one atomic JSON ledger, with the
//     same card fields, columns, subtask depth limit, permission gate, run and
//     schedule semantics the upstream tools document;
//   * a `task-board` skill that tells the model how to drive the board.
//
// What intentionally does not carry over, and is reported as tool output rather
// than faked: the sidebar board UI, and Host-launched sessions. A run claims the
// card and returns its prompt; the calling session (or a subagent it spawns)
// does the work and records the outcome with task_board_manage
// action=record-outcome, so every terminal column keeps a real execution record.
// Schedules are evaluated whenever a tool reads the board; missed instants are
// skipped, never replayed, exactly like the upstream Host scheduler.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BoardError,
  LIST_LIMIT_MAX,
  PERMISSIONS,
  STATUSES,
  boardSummary,
  createTask,
  getTask,
  hostTimeZone,
  listTasks,
  manageTask,
  maxSubtaskDepth,
  messageOf,
  runTask,
  scheduleView,
  setParent,
  setSchedule,
  updateTask,
} from './lib/board.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const TypeBoxOptional = Symbol.for('TypeBox.Optional')

const here = path.dirname(fileURLToPath(import.meta.url))

function objectSchema(properties, required = []) {
  return {
    [Kind]: 'Object',
    type: 'object',
    properties,
    ...(required.length === 0 ? {} : { required }),
    additionalProperties: false,
  }
}

function stringSchema(description, extra = {}) {
  return { [Kind]: 'String', type: 'string', description, ...extra }
}

function optionalString(description, extra = {}) {
  return { [Kind]: 'String', [TypeBoxOptional]: 'Optional', type: 'string', description, ...extra }
}

function optionalBoolean(description) {
  return { [Kind]: 'Boolean', [TypeBoxOptional]: 'Optional', type: 'boolean', description }
}

function optionalInteger(description, extra = {}) {
  return { [Kind]: 'Integer', [TypeBoxOptional]: 'Optional', type: 'integer', description, ...extra }
}

function optionalArray(description, items) {
  return { [Kind]: 'Array', [TypeBoxOptional]: 'Optional', type: 'array', items, description }
}

const tagsSchema = optionalArray(
  'Labels: the name renders as a badge and drives the board filter; promptPrefix is injected ahead of the execution prompt on every run.',
  objectSchema({
    name: stringSchema('Label name (unique within the task, at most 32 characters).'),
    promptPrefix: optionalString('Optional prompt line injected before the task prompt (at most 200 characters).'),
  }, ['name']),
)

const scheduleSchema = objectSchema({
  enabled: { [Kind]: 'Boolean', type: 'boolean', description: 'Whether the schedule is armed.' },
  mode: optionalString('The kind of plan: "cron" for a recurring rule, "once" for a single future instant.', {
    enum: ['cron', 'once'],
  }),
  cron: optionalString('5-field cron of a recurring rule: minute hour day-of-month month day-of-week.'),
  at: optionalInteger('Planned instant of a one-shot, in milliseconds since the Unix epoch (UTC). Must be in the future.'),
  timeZone: optionalString('IANA zone the wall clock is read in (for example Asia/Shanghai); omit to use the board zone.'),
  maxRuns: optionalInteger('Maximum scheduled executions of a recurring rule (positive whole number); omit for unlimited.'),
}, ['enabled'])

const META_READ = Object.freeze({
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
})

const META_WRITE = Object.freeze({
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: false,
})

const META_DESTRUCTIVE = Object.freeze({
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  isOpenWorld: false,
})

function text(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] }
}

function failure(error) {
  if (error instanceof BoardError) {
    return {
      content: [{ type: 'text', text: JSON.stringify({ ok: false, code: error.code, message: error.reason }, null, 2) }],
      isError: true,
    }
  }
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        ok: false,
        code: 'board-failure',
        message: messageOf(error),
        hint: 'Check that the board directory is writable, or point AGH_TASK_BOARD_HOME at a writable directory.',
      }, null, 2),
    }],
    isError: true,
  }
}

function callingSessionId(exec) {
  const agent = exec && typeof exec === 'object' ? exec.agent : undefined
  const id = agent && agent.session ? agent.session.id : undefined
  return typeof id === 'string' && id !== '' ? id : undefined
}

const listParameters = objectSchema({
  status: optionalString('Only cards in this column.', { enum: [...STATUSES] }),
  parentId: optionalString('Only the direct subtasks of this task id.'),
  rootsOnly: optionalBoolean('Only tasks that have no parent (default false).'),
  includeArchived: optionalBoolean('Include archived tasks (default false).'),
  tag: optionalString('Only tasks carrying this label name.'),
  query: optionalString('Case-insensitive match against title, description, prompt and label names.'),
  limit: optionalInteger(`Maximum rows to return (default 50, maximum ${LIST_LIMIT_MAX}).`, { minimum: 1, maximum: LIST_LIMIT_MAX }),
  includeDescription: optionalBoolean('Include each card description (default true).'),
  includeLatestExecution: optionalBoolean('Include each card latest execution (default true).'),
  fields: optionalArray(
    'Optional top-level card field allowlist applied after the include switches; unknown names are refused.',
    { [Kind]: 'String', type: 'string' },
  ),
})

const getParameters = objectSchema({
  taskId: stringSchema('Task id, as reported by task_board_list or task_board_create.'),
  includePrompt: optionalBoolean('Include the execution prompt (default true).'),
  includeDescription: optionalBoolean('Include the card description (default true).'),
  includeSubtasks: optionalBoolean('Include direct subtask summaries (default true).'),
  includeExecutions: optionalBoolean('Include the last ten execution attempts (default true).'),
  includeLatestExecution: optionalBoolean('Include latestExecution in the card summary (default true).'),
  fields: optionalArray(
    'Optional top-level field allowlist applied after the include switches; id is not implicit and unknown names are refused.',
    { [Kind]: 'String', type: 'string' },
  ),
}, ['taskId'])

const createParameters = objectSchema({
  title: stringSchema('Short display title (one line).'),
  description: optionalString('Longer human description shown in the detail view.'),
  prompt: optionalString('The instruction the executing session follows; the title is used when blank.'),
  parentId: optionalString('Parent task id, making this a subtask. Omit for a root task.'),
  workspaceId: optionalString('Workspace the execution belongs to; omit to leave it unset.'),
  mode: optionalString('Agent preset id the execution session is composed from.'),
  permission: optionalString('Permission preset for the execution session; above the session default it needs a human confirmation.', {
    enum: [...PERMISSIONS],
  }),
  model: optionalString('Pinned model as provider/model (or a model id).'),
  reasoningEffort: optionalString('Reasoning effort id for that model.'),
  reuseSession: optionalBoolean('Continue later runs in the previous execution session instead of a fresh conversation.'),
  tags: tagsSchema,
  schedule: scheduleSchema,
}, ['title'])

const updateParameters = objectSchema({
  taskId: stringSchema('Task id to edit.'),
  title: optionalString('New title (a blank title is refused).'),
  description: optionalString('New description.'),
  prompt: optionalString('New execution prompt.'),
  workspaceId: optionalString('New workspace id; an empty string clears it.'),
  mode: optionalString('New agent preset id; an empty string clears it.'),
  permission: optionalString('New permission preset; an empty string clears it back to the session default.', {
    enum: [...PERMISSIONS, ''],
  }),
  model: optionalString('New pinned model; an empty string clears it.'),
  reasoningEffort: optionalString('New reasoning effort id; an empty string clears it.'),
  reuseSession: optionalBoolean('Set false to clear session reuse.'),
  tags: tagsSchema,
  schedule: scheduleSchema,
}, ['taskId'])

const setParentParameters = objectSchema({
  taskId: stringSchema('The task whose parent link changes.'),
  parentId: stringSchema('Parent task id, or an empty string to detach the task back to the root board.'),
}, ['taskId', 'parentId'])

const runParameters = objectSchema({
  taskId: stringSchema('The task to run; only this card is claimed, its subtasks stay for the running session to dispatch.'),
  rerun: optionalBoolean('Re-run a settled task: reset its column to todo before starting (default false).'),
  scheduled: optionalBoolean('Consume a due schedule occurrence instead of a manual run (default false).'),
}, ['taskId'])

const manageParameters = objectSchema({
  taskId: stringSchema('The task to act on.'),
  action: stringSchema('The lifecycle operation to perform.', {
    enum: ['move-todo', 'move-running', 'move-done', 'move-failed', 'archive', 'restore', 'delete', 'settle', 'record-outcome'],
  }),
  result: optionalString('record-outcome only: the verdict the executing session actually reached.', {
    enum: ['succeeded', 'failed'],
  }),
  initiatedBy: optionalString('record-outcome only: who completed the work (for example your own agent name).'),
  summary: optionalString('record-outcome only: optional free-text note stored with the outcome.'),
}, ['taskId', 'action'])

const scheduleParameters = objectSchema({
  taskId: stringSchema('The task whose schedule changes.'),
  enabled: optionalBoolean('Arm (true) or disarm (false) the schedule.'),
  mode: optionalString('The kind of plan: "cron" for a recurring rule, "once" for a single future instant.', {
    enum: ['cron', 'once'],
  }),
  cron: optionalString('5-field cron expression of a recurring rule: minute hour day-of-month month day-of-week.'),
  at: optionalInteger('Planned instant of a one-shot, in milliseconds since the Unix epoch (UTC). Must be in the future.'),
  timeZone: optionalString('IANA zone the wall clock is read in; omit to keep the stored zone, or pass an empty string to clear it.'),
  maxRuns: optionalInteger('Maximum scheduled executions of a recurring rule; omit to keep the stored cap, pass 0 to clear it.'),
}, ['taskId'])

const RUN_NOTE = [
  'This call claims the card and returns its prompt; AGH has no host-side session launcher, so the calling session',
  '(or a subagent it spawns) performs the work and must then settle the card with task_board_manage',
  'action=record-outcome, result=succeeded|failed and initiatedBy. Until then the card stays in the running column',
  'and further runs are refused with run-in-flight.',
].join(' ')

const listTool = {
  name: 'task_board_list',
  description: [
    'List cards on the task board ledger (todo, running, done, failed, plus archived cards on request).',
    'Filters: status column, parentId (direct subtasks), rootsOnly, tag, free-text query, and archived inclusion.',
    'Returns each card id, title, column, parent/subtask link, execution targets, schedule and latest run outcome,',
    'plus the board summary: revision, wall-clock zone, ledger file, subtask depth limit, session-default permission,',
    'column counts and dueSchedules (armed rules whose next instant has passed). A due entry carries fireable,',
    'which is true only inside the 5 minute grace window; an entry with fireable:false is a missed occurrence that',
    'task_board_run scheduled=true will skip instead of firing, so rearm it with task_board_schedule enabled=true.',
    'Narrow wide queries with includeDescription:false, includeLatestExecution:false, or fields (a top-level field',
    'allowlist); limit still counts all matching cards and slices only the returned rows. Use task_board_get for',
  ].join(' '),
  parameters: listParameters,
  meta: META_READ,
  async execute(args) {
    try {
      return text(listTasks(args ?? {}))
    } catch (error) {
      return failure(error)
    }
  },
}

const getTool = {
  name: 'task_board_get',
  description: [
    'Read one task board card. Without projection options it returns the full detail: prompt, description, labels,',
    'column, parent link, direct subtasks, execution targets, schedule, permission gate state, and the last ten',
    'execution attempts with their outcomes.',
    'Narrow large cards with includePrompt:false, includeDescription:false, includeSubtasks:false,',
    'includeExecutions:false, includeLatestExecution:false, or fields (a top-level field allowlist applied after',
    'those include switches); unknown field names are refused.',
    'Use it before running or editing a card, and after a run to read the settled outcome.',
  ].join(' '),
  parameters: getParameters,
  meta: META_READ,
  async execute(args) {
    try {
      const { taskId, ...options } = args ?? {}
      if (typeof taskId !== 'string' || taskId.trim() === '') {
        throw new BoardError('task-id-required', 'taskId is required')
      }
      return text(getTask(taskId, options))
    } catch (error) {
      return failure(error)
    }
  },
}

const createTool = {
  name: 'task_board_create',
  description: [
    'Create a task on the task board ledger, or a subtask by passing parentId.',
    'The board caps subtask depth (default one level, maximum three, set by AGH_TASK_BOARD_MAX_SUBTASK_DEPTH):',
    'a subtask of a subtask is refused unless the deployment is configured deeper.',
    'A subtask inherits every execution target it does not override (workspace, agent preset, permission, model,',
    'reasoning effort) from its parent, together with the parent human permission confirmation.',
    'The card lands in the todo column and does NOT run; call task_board_run to claim and execute it.',
    'A permission above the board session default is stored but cannot run until the deployment raises',
    'AGH_TASK_BOARD_SESSION_PERMISSION; there is no board UI in AGH, so a tool call never confirms it.',
  ].join(' '),
  parameters: createParameters,
  meta: META_WRITE,
  async execute(args) {
    try {
      return text({ ok: true, task: createTask(args ?? {}) })
    } catch (error) {
      return failure(error)
    }
  },
}

const updateTool = {
  name: 'task_board_update',
  description: [
    'Edit a task board card: title, description, prompt, labels, and the execution targets (workspace, agent preset,',
    'permission, model, reasoning effort, session reuse). Only the fields you pass change; pass an empty string to',
    'clear a target, or an empty labels array to clear the labels.',
    'Title, description and prompt freeze once the card has an execution record; the execution targets stay editable',
    'because they only affect future runs. Changing the pinned permission clears any confirmation.',
  ].join(' '),
  parameters: updateParameters,
  meta: META_WRITE,
  async execute(args) {
    try {
      const { taskId, ...patch } = args ?? {}
      if (typeof taskId !== 'string' || taskId.trim() === '') {
        throw new BoardError('task-id-required', 'taskId is required')
      }
      return text({ ok: true, task: updateTask(taskId, patch) })
    } catch (error) {
      return failure(error)
    }
  },
}

const setParentTool = {
  name: 'task_board_set_parent',
  description: [
    'Attach an existing task under a parent (making it a subtask) or detach it back to the root board by setting',
    'its parentId. Pass an empty parentId to detach.',
    'The board refuses the link when the parent is unknown or archived, when the moved task is one of its own',
    'descendants, when the resulting depth exceeds the deployment subtask limit (default one level, maximum three),',
    'or while the task has an unsettled execution.',
  ].join(' '),
  parameters: setParentParameters,
  meta: META_WRITE,
  async execute(args) {
    try {
      const { taskId, parentId } = args ?? {}
      if (typeof taskId !== 'string' || taskId.trim() === '') {
        throw new BoardError('task-id-required', 'taskId is required')
      }
      if (typeof parentId !== 'string') {
        throw new BoardError('parent-required', 'parentId is required (an empty string detaches the card)')
      }
      return text({ ok: true, task: setParent(taskId, parentId.trim()) })
    } catch (error) {
      return failure(error)
    }
  },
}

const runTool = {
  name: 'task_board_run',
  description: [
    'Claim a task board card for execution now, or re-run a settled one, and return its prompt.',
    'Running opens ONE execution record for that card; no record is opened for its subtasks, and the claimed',
    'session dispatches them itself.',
    'A card whose effective permission is above the deployment session default is refused with',
    'confirmation-required: this tool cannot confirm a permission binding, because AGH has no board UI and no',
    'human-in-the-loop confirmation surface.',
    'A second run request against a card that already has a run in flight is refused with run-in-flight instead of',
    'overwriting it.',
    RUN_NOTE,
  ].join(' '),
  parameters: runParameters,
  meta: META_WRITE,
  async execute(args, exec) {
    try {
      const { taskId, rerun, scheduled } = args ?? {}
      if (typeof taskId !== 'string' || taskId.trim() === '') {
        throw new BoardError('task-id-required', 'taskId is required')
      }
      const started = runTask(taskId, {
        rerun: rerun === true,
        scheduled: scheduled === true,
        sessionId: callingSessionId(exec),
      })
      return text({ ok: true, started: [started], ...started, note: RUN_NOTE })
    } catch (error) {
      return failure(error)
    }
  },
}

const manageTool = {
  name: 'task_board_manage',
  description: [
    'Move, archive, restore, delete, or settle one task board card.',
    'move-todo, move-running, move-done and move-failed are the manual column moves and cover every column; a card',
    'with an open execution cannot be moved, because its run owns the column until it settles.',
    'A manual move writes the card column only and never fabricates an execution record, so done and failed there',
    'declare work finished outside a tracked run. Use task_board_manage action=record-outcome when YOU actually',
    'finished or failed the card: it writes the terminal column and one execution record together, which is what',
    'task_board_run expects.',
    'settle force-closes the open execution of a card the board can no longer observe and records it cancelled,',
    'so the card returns to the todo column and can be run again.',
    'archive takes the card and its descendants off the board and leaves its ancestors in place; it is refused when',
    'any member has an unsettled execution, and when a member sits in the running column (only todo, done and',
    'failed cards are archivable). Archiving disarms each schedule it takes off the board, so an archived card',
    'never shows up as due. restore brings the card, its ancestors and its subtree back; delete removes one card',
    'and is refused while it still has subtasks or runs.',
  ].join(' '),
  parameters: manageParameters,
  meta: META_DESTRUCTIVE,
  async execute(args, exec) {
    try {
      const { taskId, action, result, initiatedBy, summary } = args ?? {}
      if (typeof taskId !== 'string' || taskId.trim() === '') {
        throw new BoardError('task-id-required', 'taskId is required')
      }
      if (typeof action !== 'string' || action.trim() === '') {
        throw new BoardError('action-required', 'action is required')
      }
      const initiator = typeof initiatedBy === 'string' && initiatedBy.trim() !== ''
        ? initiatedBy.trim()
        : callingSessionId(exec) ?? 'unknown-initiator'
      if (action === 'record-outcome') {
        if (result !== 'succeeded' && result !== 'failed') {
          throw new BoardError('missing-result', 'record-outcome needs result=succeeded or result=failed')
        }
        if (typeof initiatedBy !== 'string' || initiatedBy.trim() === '') {
          throw new BoardError('missing-initiator', 'record-outcome needs initiatedBy naming who completed the work')
        }
        const task = manageTask(taskId, action, { result, initiatedBy: initiator, summary })
        return text({
          ok: true,
          action,
          task,
          note: 'The outcome is recorded as its own execution, so the terminal column and the run history agree.',
        })
      }
      const outcome = manageTask(taskId, action, { initiator })
      return text({ ok: true, action, ...(action === 'delete' ? { taskId } : { task: outcome }) })
    } catch (error) {
      return failure(error)
    }
  },
}

const scheduleTool = {
  name: 'task_board_schedule',
  description: [
    'Arm, change, or disarm a scheduled run of one task. Two kinds of plan exist: a recurring 5-field cron rule',
    '(day-of-month and day-of-week follow Vixie semantics: both restricted means OR, otherwise AND), and a one-shot',
    'that runs once at a future instant.',
    'For a one-shot pass mode "once" with at (the planned instant, ms since epoch UTC). For a recurring rule pass',
    'mode "cron" (or omit mode) with a cron expression, optionally capped by maxRuns (a positive whole number of',
    'scheduled executions; omit for unlimited, pass 0 to clear a cap).',
    'The wall clock is read in the stored IANA time zone; omit timeZone to use the board zone reported by',
    'task_board_list. Instants that do not exist in that zone are skipped, and an ambiguous fall-back wall time',
    'fires once, at the earlier instant.',
    'AGH has no host cron surface, so a rule is evaluated when the board is read: task_board_list reports due',
    'schedules and task_board_run with scheduled=true consumes one occurrence inside a 5 minute grace window.',
    'An occurrence older than that is missed, never fired late: a one-shot ends (endedReason missed) and a recurring',
    'rule moves to its next future instant and records skippedReason missed, both reported as',
    'occurrence-missed. Occurrences missed while nothing called the board are therefore skipped, never queued.',
    'A manual run never consumes the budget, and a card already running skips its occurrence without consuming it.',
  ].join(' '),
  parameters: scheduleParameters,
  meta: META_WRITE,
  async execute(args) {
    try {
      const { taskId, ...patch } = args ?? {}
      if (typeof taskId !== 'string' || taskId.trim() === '') {
        throw new BoardError('task-id-required', 'taskId is required')
      }
      const result = setSchedule(taskId, patch)
      return text({ ok: true, schedule: result.schedule ?? null, task: result.task })
    } catch (error) {
      return failure(error)
    }
  },
}

const TOOLS = [listTool, getTool, createTool, updateTool, setParentTool, runTool, manageTool, scheduleTool]

function bundledSkill() {
  const document = readFileSync(path.join(here, 'skills', 'task-board', 'SKILL.md'), 'utf8')
  const match = document.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!match) throw new Error('skills/task-board/SKILL.md is missing frontmatter')
  const name = /^name:\s*(.+)$/m.exec(match[1])?.[1]?.trim() ?? 'task-board'
  const description = /^description:\s*(.+)$/m.exec(match[1])?.[1]?.trim() ?? ''
  return {
    name,
    description,
    body: document.slice(match[0].length).trimEnd(),
  }
}

const skill = bundledSkill()

export const main = {
  inject: ['tools', 'skills'],
  apply(ctx) {
    for (const tool of TOOLS) ctx.tools.register(tool)
    ctx.skills.register(skill)
  },
}

export default main

export { hostTimeZone, maxSubtaskDepth, PERMISSIONS, STATUSES, boardSummary, scheduleView }

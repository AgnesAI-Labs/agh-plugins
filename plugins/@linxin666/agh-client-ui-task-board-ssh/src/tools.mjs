/**
 * The model-visible tools of the task board provider: the unified entry plus the
 * three compatibility entries, and a read-only ledger reader.
 */
import {
  bindCard, boardView, cancelOf, cardPhase, createCard, followUp, logOf, parseTarget, persistCard,
  preflight, queueView, removeCard, runsView, runCard, statusOf, targetView, waitFor,
} from './engine.mjs'
import { findCard, isRunId, listRuns } from './store.mjs'
import { hostAliases } from './settings.mjs'
import { projectionState } from './runtime.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')
const optional = (schema) => ({ ...schema, [Optional]: 'Optional' })
const string = (extra = {}) => ({ [Kind]: 'String', type: 'string', ...extra })
const integer = (maximum) => ({ [Kind]: 'Integer', type: 'integer', minimum: 0, maximum })
const boolean = () => ({ [Kind]: 'Boolean', type: 'boolean' })
const enumeration = (...values) => ({
  [Kind]: 'Union',
  anyOf: values.map((value) => ({ [Kind]: 'Literal', type: 'string', const: value })),
})

const TARGET_PARAMETERS = {
  host: optional(string({ maxLength: 64 })),
  mode: optional(enumeration('direct', 'proxy')),
  agent: optional(enumeration('dsh', 'claude', 'codex', 'custom')),
  agentCommand: optional(string({ maxLength: 2048 })),
  agentResumeCommand: optional(string({ maxLength: 2048 })),
  workspaceKind: optional(enumeration('in-place', 'git')),
  workspacePath: optional(string({ maxLength: 1024 })),
  repositoryUrl: optional(string({ maxLength: 1024 })),
  workspaceId: optional(string({ maxLength: 64 })),
  base: optional(string({ maxLength: 200 })),
}

const LOG_PARAMETERS = {
  runId: optional(string({ maxLength: 40 })),
  tail: optional(integer(2000)),
  since: optional(integer(Number.MAX_SAFE_INTEGER)),
  raw: optional(boolean()),
  offset: optional(integer(Number.MAX_SAFE_INTEGER)),
  limit: optional(integer(131072)),
  maxBytes: optional(integer(131072)),
  statsOnly: optional(boolean()),
}

const CODE_HELP = 'Refusals carry a stable code: host-required, host-unknown, host-unreachable, agent-missing, agent-command-refused, workspace-refused, workspace-unknown, git-missing, directory-missing, run-active, task-unknown, run-required, run-unknown, state-unconfigured, ssh-missing or ssh-timeout.'

function result(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }
}

function refuse(error) {
  return result(`${error.code}: ${error.message}\n${CODE_HELP}`, true)
}

function hostLines(settings) {
  const aliases = hostAliases(settings)
  if (aliases.length === 0) return 'No host alias is configured yet; add {alias, target} to the plugin hosts setting.'
  return `Host aliases: ${aliases.map((host) => host.alias).join(', ')}`
}

function cardLine(entry) {
  const target = entry.target === null
    ? 'no target'
    : `${entry.target.mode}/${entry.target.agent}/${entry.target.workspace.kind} on ${entry.target.host}`
  return `- ${entry.taskId} [${entry.phase}] ${entry.title} (${target}, ${entry.executions} execution(s))`
}

function boardMarker(taskId, phase, host, runId) {
  return `board: ${JSON.stringify({ taskId, phase, host, runId })}`
}

function logBody(log) {
  const header = log.mode === 'filtered'
    ? [
      `filtered lines ${log.since}..${log.nextSince} (${log.lines} line(s), ${log.filteredLines} noise line(s) dropped)`,
      log.eof ? 'end of the log' : 'continue with since ' + log.nextSince,
    ]
    : [
      `raw bytes ${log.offset}..${log.nextOffset}`,
      log.eof ? 'end of the log' : `continue with offset ${log.nextOffset}`,
    ]
  if (log.statsOnly === true) header.push('stats only: no text returned')
  if (log.truncated === true) header.push('reply clipped at maxBytes')
  return `${header.join('\n')}\n\n${log.text}`
}

function waitLines(waited) {
  return [
    waited.timedOut === true
      ? `wait timed out after ${waited.elapsedMs}ms; the run is still ${waited.phase} on ${waited.host}`
      : `settled after ${waited.elapsedMs}ms`,
  ]
}

export function buildTools(settings) {
  const unified = {
    name: 'task_board_ssh',
    description: [
      'Run a task board card as an agent session on a host alias from the configured allowlist, end to end: task_board_ssh {action:"create", title, prompt, host, workspacePath, run:true, wait:true} checks the host, the agent program and the workspace first, creates the card, starts the run and blocks until the run settles or timeoutMs passes.',
      'Actions: create (preflight, then the card and its target; run:true starts it, wait:true blocks for the verdict), bind (set or replace the target of an existing card; refused while a run is in flight), read (current target plus the host aliases and the projection state), run (start a bound card and get runId, phase, pid, logPath; preflight:false skips the checks), status (one shape whether running or settled: phase, exitCode, bytes, cancelled; wait:true blocks), log (tail N filtered lines, since a filtered cursor, or one raw byte page by offset/limit; statsOnly and maxBytes), followup (one more instruction for the same session; kind rework asks again for wrong work), cancel (signal the recorded process group and record exit 143).',
      'direct mode starts a headless agent on the host and keeps no local session; proxy mode writes the launcher, the prompt and the card command into the local state directory and runs the agent here with TASK_BOARD_REMOTE_HOST exported, so a local session drives the host. in-place edits an existing remote directory; git clones a repositoryUrl or sends a git bundle of a configured workspaceId to a per-run checkout on branch task-board/<runId>. Agents: dsh, claude, codex, custom.',
      `A card is persisted only after preflight passes, so a refused create leaves no card. ${CODE_HELP}`,
    ].join(' '),
    parameters: {
      [Kind]: 'Object',
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: enumeration('create', 'bind', 'read', 'run', 'status', 'log', 'followup', 'cancel'),
        taskId: optional(string({ maxLength: 40 })),
        title: optional(string({ maxLength: 120 })),
        prompt: optional(string({ maxLength: 262144 })),
        description: optional(string({ maxLength: 2000 })),
        parentId: optional(string({ maxLength: 40 })),
        run: optional(boolean()),
        wait: optional(boolean()),
        timeoutMs: optional(integer(600000)),
        preflight: optional(boolean()),
        force: optional(boolean()),
        text: optional(string({ maxLength: 262144 })),
        kind: optional(enumeration('follow-up', 'rework')),
        ...LOG_PARAMETERS,
        ...TARGET_PARAMETERS,
      },
    },
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true, costHint: {} },
    async execute(args) {
      try {
        const action = String(args?.action ?? '')
        if (action === 'create') return await createAction(args)
        if (action === 'read' && (args?.taskId === undefined || args.taskId === '')) {
          const cards = boardView()
          return result([`cards: ${cards.length}`, ...cards.map(cardLine), '', hostLines(settings), `projection: ${projectionState()}`].join('\n'))
        }
        if (args?.taskId === undefined || args.taskId === '') return refuse({ code: 'task-required', message: 'taskId is required' })
        switch (action) {
          case 'read':
            return readAction(args.taskId)
          case 'bind':
            return bindAction(args)
          case 'run':
            return await runAction(args.taskId, args)
          case 'status':
            return await statusAction(args.taskId, args)
          case 'log':
            return await logAction(args.taskId, args)
          case 'followup':
            return await followAction(args.taskId, args)
          case 'cancel':
            return await cancelAction(args.taskId)
          default:
            return refuse({ code: 'unknown-action', message: 'action must be create, bind, read, run, status, log, followup or cancel' })
        }
      } catch (error) {
        return result(`task-board-ssh-failed: ${error?.message ?? String(error)}`, true)
      }
    },
  }

  function readAction(taskId) {
    const card = findCard(taskId)
    if (card === null) return refuse({ code: 'task-unknown', message: `no card ${taskId}` })
    return result([
      `card ${card.taskId}: ${card.title}`,
      `target: ${JSON.stringify(targetView(card))}`,
      `phase: ${cardPhase(card)}`,
      `executions: ${(card.executions ?? []).length}`,
      hostLines(settings),
      `projection: ${projectionState()}`,
    ].join('\n'))
  }

  function bindAction(args) {
    const parsed = parseTarget(settings, args ?? {})
    if (!parsed.ok) return refuse(parsed)
    const bound = bindCard(args.taskId, parsed.target, { force: args.force === true })
    return bound.ok ? result(`card ${bound.taskId} bound to ${JSON.stringify(bound.target)}`) : refuse(bound)
  }

  async function createAction(args) {
    const parsed = parseTarget(settings, args ?? {})
    if (!parsed.ok) return refuse(parsed)
    const created = createCard({ title: args?.title, prompt: args?.prompt, description: args?.description, parentId: args?.parentId })
    if (!created.ok) return refuse(created)
    if (args?.preflight !== false) {
      const pre = await preflight(settings, parsed.target)
      if (!pre.ok) return refuse(pre)
    }
    const card = { ...created.card, target: parsed.target }
    persistCard(card)
    if (args?.run !== true) {
      return result(`created card ${card.taskId} bound to ${parsed.target.host.alias} (${parsed.target.mode}/${parsed.target.agent.kind}/${parsed.target.workspace.kind}).\nStart it with task_board_ssh {action:"run", taskId:"${card.taskId}"}.`)
    }
    const started = await runCard(settings, card.taskId, { preflight: false })
    if (!started.ok) {
      removeCard(card.taskId)
      return refuse(started)
    }
    return result(await startText(started, args))
  }

  async function startText(started, args) {
    const head = [
      `started run ${started.runId} for card ${started.taskId} on ${started.host} (${started.mode}, ${started.workspace} workspace)`,
      `preflight: ${started.preflight.join(', ')}`,
      `phase: ${started.phase}${started.pid === '' ? '' : `, pid ${started.pid}`}`,
      `log: ${started.logPath}`,
    ]
    head.push(boardMarker(started.taskId, started.phase, started.host, started.runId))
    if (args?.wait !== true) return head.join('\n')
    const waited = await waitFor(settings, started.taskId, started.runId, { timeoutMs: args?.timeoutMs })
    if (!waited.ok) return `${head.join('\n')}\n${waited.code}: ${waited.message}`
    return [...head, ...waitLines(waited), `verdict: ${waited.phase}${waited.exitCode === '' ? '' : ` (exit ${waited.exitCode})`}`].join('\n')
  }

  async function runAction(taskId, args) {
    const started = await runCard(settings, taskId, { preflight: args?.preflight !== false })
    return started.ok ? result(await startText(started, args)) : refuse(started)
  }

  async function statusAction(taskId, args) {
    const status = args?.wait === true
      ? await waitFor(settings, taskId, args?.runId, { timeoutMs: args?.timeoutMs })
      : await statusOf(settings, taskId, args?.runId)
    if (!status.ok) return refuse(status)
    const lines = [
      `card ${status.taskId} run ${status.runId} on ${status.host} (${status.mode}/${status.agent}): ${status.phase}`,
      status.pid === '' ? '' : `pid: ${status.pid}`,
      status.exitCode === '' ? '' : `exit: ${status.exitCode}`,
      `log bytes: ${status.bytes}${status.cancelled === true ? ' (cancelled)' : ''}`,
      boardMarker(status.taskId, status.phase, status.host, status.runId),
      ...(status.waited === true ? waitLines(status) : []),
    ].filter((line) => line !== '')
    return result(lines.join('\n'))
  }

  async function logAction(taskId, args) {
    const log = await logOf(settings, taskId, {
      runId: args?.runId,
      offset: args?.offset,
      limit: args?.limit,
      tail: args?.tail,
      since: args?.since,
      maxBytes: args?.maxBytes,
      statsOnly: args?.statsOnly,
      filter: args?.raw !== true,
    })
    if (!log.ok) return refuse(log)
    log.statsOnly = args?.statsOnly === true
    return result(`card ${log.taskId} run ${log.runId}: ${logBody(log)}`)
  }

  async function followAction(taskId, args) {
    const instruction = typeof args?.text === 'string' ? args.text.trim() : ''
    if (instruction === '') return refuse({ code: 'text-required', message: 'followup needs text' })
    const follow = await followUp(settings, taskId, instruction, args?.kind === 'rework' ? 'rework' : 'follow-up')
    if (!follow.ok) return refuse(follow)
    return result(`card ${follow.taskId}: ${follow.kind} started run ${follow.runId} (resumed session: ${follow.resumed === true ? 'yes' : 'no, a fresh run carries the previous summary'})`)
  }

  async function cancelAction(taskId) {
    const cancelled = await cancelOf(settings, taskId)
    if (!cancelled.ok) return refuse(cancelled)
    return result(`card ${cancelled.taskId} run ${cancelled.runId} on ${cancelled.host}: ${cancelled.phase} (exit ${cancelled.exitCode})`)
  }

  const target = {
    name: 'task_board_ssh_target',
    description: `Compatibility entry of task_board_ssh (actions read and set). Read or pin the target of one card against the configured host allowlist; pinning preflights the host, the agent program and the workspace first and refuses with a stable code before anything is saved, and it is refused while the card has a run in flight unless force:true. ${CODE_HELP}`,
    parameters: {
      [Kind]: 'Object',
      type: 'object',
      additionalProperties: false,
      required: ['action', 'taskId'],
      properties: {
        action: enumeration('read', 'set'),
        taskId: string({ maxLength: 40 }),
        force: optional(boolean()),
        preflight: optional(boolean()),
        ...TARGET_PARAMETERS,
      },
    },
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true, costHint: {} },
    async execute(args) {
      const card = findCard(args?.taskId)
      if (card === null) return refuse({ code: 'task-unknown', message: `no card ${args?.taskId}` })
      if (args?.action === 'read') return result(`card ${card.taskId} target: ${JSON.stringify(targetView(card))}\nphase: ${cardPhase(card)}\n${hostLines(settings)}`)
      if (args?.action !== 'set') return refuse({ code: 'unknown-action', message: 'action must be read or set' })
      const parsed = parseTarget(settings, args ?? {})
      if (!parsed.ok) return refuse(parsed)
      if (args?.preflight !== false) {
        const pre = await preflight(settings, parsed.target)
        if (!pre.ok) return refuse(pre)
      }
      const bound = bindCard(card.taskId, parsed.target, { force: args?.force === true })
      return bound.ok ? result(`card ${bound.taskId} bound to ${JSON.stringify(bound.target)}`) : refuse(bound)
    },
  }

  const status = {
    name: 'task_board_ssh_status',
    description: `Compatibility entry of task_board_ssh (actions status and log). Read the run state of one card: phase, exitCode, bytes and cancelled are the same for a running and a settled run. wait:true with timeoutMs blocks until the run settles and answers timedOut. Pass tail or since for the filtered log, or offset/limit for one raw byte page. ${CODE_HELP}`,
    parameters: {
      [Kind]: 'Object',
      type: 'object',
      additionalProperties: false,
      required: ['taskId'],
      properties: {
        taskId: string({ maxLength: 40 }),
        wait: optional(boolean()),
        timeoutMs: optional(integer(600000)),
        ...LOG_PARAMETERS,
      },
    },
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true, costHint: {} },
    async execute(args) {
      const state = args?.wait === true
        ? await waitFor(settings, args?.taskId, args?.runId, { timeoutMs: args?.timeoutMs })
        : await statusOf(settings, args?.taskId, args?.runId)
      if (!state.ok) return refuse(state)
      const paging = args?.tail !== undefined || args?.since !== undefined || args?.offset !== undefined || args?.limit !== undefined || args?.statsOnly === true
      const head = `card ${state.taskId} run ${state.runId}: ${state.phase}${state.exitCode === '' ? '' : ` (exit ${state.exitCode})`}, ${state.bytes} log bytes`
      if (!paging) return result([head, ...(state.waited === true ? waitLines(state) : [])].join('\n'))
      const log = await logOf(settings, state.taskId, {
        runId: state.runId, offset: args?.offset, limit: args?.limit, tail: args?.tail, since: args?.since,
        maxBytes: args?.maxBytes, statsOnly: args?.statsOnly, filter: args?.raw !== true,
      })
      if (!log.ok) return refuse(log)
      log.statsOnly = args?.statsOnly === true
      return result(`${head}\n${logBody(log)}`)
    },
  }

  const follow = {
    name: 'task_board_ssh_follow_up',
    description: `Compatibility entry of task_board_ssh (action followup). Send one more instruction to the session of a card. It re-enters the card run with the earlier session resumed when the previous log carries a session id and the agent has a resume command; otherwise a fresh run carries the previous summary and the reply says so. ${CODE_HELP}`,
    parameters: {
      [Kind]: 'Object',
      type: 'object',
      additionalProperties: false,
      required: ['taskId', 'text'],
      properties: {
        taskId: string({ maxLength: 40 }),
        text: string({ maxLength: 262144 }),
        kind: optional(enumeration('follow-up', 'rework')),
      },
    },
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true, costHint: {} },
    async execute(args) {
      const followResult = await followUp(settings, args?.taskId, String(args?.text ?? ''), args?.kind === 'rework' ? 'rework' : 'follow-up')
      if (!followResult.ok) return refuse(followResult)
      return result(`card ${followResult.taskId}: run ${followResult.runId} started (resumed session: ${followResult.resumed === true ? 'yes' : 'no, a fresh run carries the previous summary'})`)
    },
  }

  const ledger = {
    name: 'task_board_ssh_runs',
    description: 'List the local ledger of runs plus the per-host queue depth: run id, card, host, agent, mode, last known phase and exit code. Read-only and offline; it never contacts a host.',
    parameters: {
      [Kind]: 'Object',
      type: 'object',
      additionalProperties: false,
      properties: { limit: optional(integer(200)) },
    },
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false, costHint: {} },
    async execute(args) {
      const rows = listRuns(args?.limit)
      const lines = ['| run | card | host | agent | phase | exit |', '| --- | --- | --- | --- | --- | --- |']
      for (const row of rows) {
        lines.push(`| ${row.runId} | ${row.taskId === '' ? '-' : row.taskId} | ${row.host} | ${row.agent} | ${row.phase} | ${row.exitCode === '' ? '-' : row.exitCode} |`)
      }
      if (rows.length === 0) lines.push('| (none) | - | - | - | idle | - |')
      const queue = queueView()
      const view = runsView()
      lines.push('', `queue: ${queue.length === 0 ? 'idle' : queue.map((lane) => `${lane.alias} ${lane.active} active/${lane.waiting} waiting`).join(', ')}`, `state directory configured: ${view.stateRoot === null ? 'no' : 'yes'}`, `projection: ${projectionState()}`)
      return result(lines.join('\n'))
    },
  }

  return [unified, target, status, follow, ledger]
}

export function registerTools(ctx, settings) {
  for (const tool of buildTools(settings)) ctx.tools.register(tool)
}

export { isRunId }

// Formation tools: plan, status, step and the objective debrief that decides a win.
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import {
  AgentSquadError, object, field, stringField, meta, ok, guard, text, findOperation, findSquad,
  loadFormations, loadSquads, saveFormations, preset, candidatesFromSquad, FORMATIONS,
  BRIEF_MAX, PIN_MAX, ID_MAX,
} from './core.mjs'
import {
  buildPlan, candidateOf, dispatchable, gateObjectives, boundedInteger, operationView,
  startTasks, reportTasks,
} from './tools-formation.mjs'

const MAX_ENGINEERS = 8
const MAX_CANDIDATES = 64
const OBJECTIVE_COMMAND_MAX = 500
const OBJECTIVE_DIR_MAX = 240
const AREA_MAX = 200
const LESSON_MAX = 500
const MAX_LESSONS = 100
const MAX_OPERATIONS = 100
const MAX_REWORK_LIMIT = 10
const DEFAULT_MAX_REWORK = 3
const DEFAULT_TIMEOUT_MS = 120000
const MIN_TIMEOUT_MS = 1000
const MAX_TIMEOUT_MS = 600000
const OUTPUT_TAIL_MAX = 8000

const TERMINAL = new Set(['won', 'lost', 'ended'])

// ---------------------------------------------------------------- objective runner

function appendTail(current, chunk) {
  const next = current + chunk
  return next.length <= OUTPUT_TAIL_MAX ? next : next.slice(next.length - OUTPUT_TAIL_MAX)
}

function runCommand(command, cwd, timeoutMs) {
  return new Promise((resolvePromise) => {
    const isPosix = process.platform !== 'win32'
    let child
    try {
      child = spawn(command, { cwd, shell: true, windowsHide: true, detached: isPosix, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolvePromise({ exitCode: null, timedOut: false, output: String(error?.message ?? error) })
      return
    }
    let output = ''
    let timedOut = false
    let settled = false
    let graceTimer
    const finish = (exitCode) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (graceTimer !== undefined) clearTimeout(graceTimer)
      resolvePromise({ exitCode, timedOut, output })
    }
    const stopTree = () => {
      if (child.pid !== undefined && isPosix) {
        try { process.kill(-child.pid, 'SIGKILL') } catch { /* already gone */ }
      }
      try { child.kill('SIGKILL') } catch { /* already exited */ }
      if (graceTimer === undefined) {
        graceTimer = setTimeout(() => finish(null), 2000)
        graceTimer.unref?.()
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      stopTree()
      finish(null)
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on('data', (chunk) => { output = appendTail(output, String(chunk)) })
    child.stderr?.on('data', (chunk) => { output = appendTail(output, String(chunk)) })
    child.on('error', (error) => {
      output = appendTail(output, (output === '' ? '' : '\n') + String(error?.message ?? error))
      finish(null)
    })
    child.on('close', (code) => finish(code))
  })
}

function insideRoot(root, candidatePath) {
  return candidatePath === root || candidatePath.startsWith(root + sep)
}

async function runObjectives(objectives, workspaceRoot, timeoutMs) {
  let root
  try {
    root = realpathSync(workspaceRoot)
  } catch {
    throw new AgentSquadError('workspace-unknown', 'the formation workspace root does not exist: ' + workspaceRoot)
  }
  const runs = []
  for (const objective of objectives) {
    const targetPath = resolve(root, objective.dir ?? '.')
    if (!insideRoot(root, targetPath)) {
      throw new AgentSquadError('objective-outside-workspace', 'objective directory escapes the workspace root: ' + String(objective.dir ?? '.'))
    }
    let real
    try {
      real = realpathSync(targetPath)
    } catch {
      real = undefined
    }
    if (real !== undefined && !insideRoot(root, real)) {
      throw new AgentSquadError('objective-outside-workspace', 'objective directory escapes the workspace root through a symlink: ' + String(objective.dir ?? '.'))
    }
    if (real === undefined) {
      runs.push({
        command: objective.command,
        ...(objective.dir === undefined ? {} : { dir: objective.dir }),
        cwd: targetPath,
        ok: false,
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        tail: 'objective directory does not exist: ' + String(objective.dir ?? '.'),
      })
      continue
    }
    const startedAt = Date.now()
    const result = await runCommand(objective.command, targetPath, timeoutMs)
    runs.push({
      command: objective.command,
      ...(objective.dir === undefined ? {} : { dir: objective.dir }),
      cwd: targetPath,
      ok: !result.timedOut && result.exitCode === 0,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs: Math.max(0, Date.now() - startedAt),
      tail: result.output.length <= OUTPUT_TAIL_MAX ? result.output : result.output.slice(-OUTPUT_TAIL_MAX),
    })
  }
  return runs
}

// ---------------------------------------------------------------- tools

const presetsTool = {
  name: 'squad_formation_presets',
  description: 'List the four formation presets with their rhythm and gate rule.',
  parameters: object({}),
  meta: meta(),
  execute: guard(() => ok(FORMATIONS.map((entry) => ({ preset: entry.preset, rhythm: entry.rhythm, gate: entry.gate })))),
}

const planTool = {
  name: 'squad_formation_plan',
  description: 'Plan a formation operation with one of four presets: relay (one engineer at a time, checked before the next starts), pincer (disjoint areas in parallel, one whole review), race (same task in parallel worktrees, reviewer picks the best) or cover (a step then a review, never two unchecked). Records slots, steps, objectives and the rework budget.',
  parameters: object({
    formation: stringField({ enum: ['relay', 'pincer', 'race', 'cover'], description: 'Preset id' }),
    task: stringField({ maxLength: BRIEF_MAX, description: 'Concrete task for this operation' }),
    squadId: stringField({ maxLength: ID_MAX, description: 'Squad id or name whose members are the candidate roster' }),
    goal: stringField({ maxLength: BRIEF_MAX, description: 'Optional goal kept with the operation' }),
    candidates: field('array', {
      description: 'Explicit candidates; alternative to squadId',
      items: object({
        target: stringField({ maxLength: 160 }),
        name: stringField({ maxLength: 120 }),
        runtime: stringField({ maxLength: 32 }),
        harness: stringField({ maxLength: 48 }),
        adapter: stringField({ maxLength: 64 }),
        preset: stringField({ maxLength: PIN_MAX }),
        model: stringField({ maxLength: PIN_MAX }),
        area: stringField({ maxLength: AREA_MAX }),
        brief: stringField({ maxLength: BRIEF_MAX }),
      }, ['target']),
    }),
    engineerTargets: field('array', { description: 'Target strings to assign as engineers in order; repeats allowed for race attempts', items: stringField({ maxLength: 160 }) }),
    engineerCount: field('integer', { minimum: 1, maximum: MAX_ENGINEERS, description: 'Engineer slots when engineerTargets is omitted' }),
    reviewerTarget: stringField({ maxLength: 160, description: 'Explicit reviewer; omit to choose a different agent kind automatically' }),
    scoutTarget: stringField({ maxLength: 160, description: 'Read-only scout allowed to start during briefing' }),
    areas: field('array', { description: 'Distinct area directories for pincer; defaults to distinct objective dirs', items: stringField({ maxLength: AREA_MAX }) }),
    objectives: field('array', {
      description: 'Test objectives that decide the win; only real green runs pass',
      items: object({ command: stringField({ maxLength: OBJECTIVE_COMMAND_MAX }), dir: stringField({ maxLength: OBJECTIVE_DIR_MAX }) }, ['command']),
    }),
    cwd: stringField({ maxLength: 1024, description: 'Workspace root the objective dirs resolve inside' }),
    budgetCny: field('number', { minimum: 0 }),
    budgetTokens: field('integer', { minimum: 0 }),
    confirmBriefing: field('boolean', { description: 'Default true: engineers wait at the briefing gate until it is answered' }),
    maxRework: field('integer', { minimum: 0, maximum: MAX_REWORK_LIMIT, description: 'Reworks allowed per failed slot before the lead must ask the user' }),
    timeoutMs: field('integer', { minimum: MIN_TIMEOUT_MS, maximum: MAX_TIMEOUT_MS, description: 'Per-objective command timeout in milliseconds' }),
  }, ['formation', 'task']),
  meta: meta({ reads: false }),
  execute: guard((args, ctx) => {
    const kind = preset(args.formation)
    const task = text(args.task, 'task', BRIEF_MAX, { required: true })
    const objectives = gateObjectives(args.objectives)
    const maxRework = boundedInteger(args.maxRework, 'maxRework', 0, MAX_REWORK_LIMIT, DEFAULT_MAX_REWORK)
    const timeoutMs = boundedInteger(args.timeoutMs, 'timeoutMs', MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS)
    const cwd = text(args.cwd, 'cwd', 1024)
    if (cwd !== undefined && cwd.includes('\u0000')) throw new AgentSquadError('invalid-request', 'the cwd must not contain a NUL byte')
    let candidates
    let squadName
    if (args.candidates !== undefined) {
      if (!Array.isArray(args.candidates) || args.candidates.length === 0 || args.candidates.length > MAX_CANDIDATES) {
        throw new AgentSquadError('invalid-request', 'a formation needs between 1 and ' + MAX_CANDIDATES + ' candidates')
      }
      candidates = args.candidates.map((raw) => {
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new AgentSquadError('invalid-request', 'each candidate must be an object')
        return candidateOf(raw)
      })
    } else {
      if (args.squadId === undefined) throw new AgentSquadError('invalid-request', 'pass squadId or explicit candidates to plan a formation')
      const squad = findSquad(loadSquads(ctx), args.squadId)
      squadName = squad.name
      candidates = candidatesFromSquad(squad).map(candidateOf)
    }
    if (candidates.length === 0) throw new AgentSquadError('invalid-request', 'the candidate list is empty; add squad members first')
    const built = buildPlan({
      kind,
      candidates,
      task,
      engineerTargets: args.engineerTargets,
      engineerCount: args.engineerCount,
      reviewerTarget: args.reviewerTarget,
      scoutTarget: args.scoutTarget,
      areas: args.areas,
      objectives,
    })
    const at = Date.now()
    const operation = {
      id: 'op_' + randomUUID().replace(/-/g, '').slice(0, 20),
      formation: kind.preset,
      formationLabel: kind.label,
      play: kind.play,
      task,
      ...(text(args.goal, 'goal', BRIEF_MAX) === undefined ? {} : { goal: text(args.goal, 'goal', BRIEF_MAX) }),
      ...(squadName === undefined ? {} : { squadName }),
      ...(cwd === undefined ? {} : { cwd }),
      phase: args.confirmBriefing === false ? 'battle' : 'briefing',
      paused: false,
      currentStepIndex: 0,
      tasks: {},
      reworks: {},
      slots: built.slots,
      steps: built.steps,
      reviewerHeterogeneous: built.reviewerHeterogeneous,
      reviewerSeparateMember: built.reviewerSeparateMember,
      worktrees: kind.worktrees,
      objectives,
      maxRework,
      timeoutMs,
      reports: [],
      lessons: [],
      debriefs: [],
      budget: {
        cny: args.budgetCny,
        tokens: args.budgetTokens,
        unmeasurable: args.budgetCny !== undefined || args.budgetTokens !== undefined,
        note: 'this Host serves no usage feed, so budget spend stays unmeasured instead of being reported as zero',
      },
      ask: {
        opened: false,
        kind: 'briefing',
        reason: 'this Host has no unified-ask surface; answer with squad_formation_step action "go" or "end"',
      },
      createdAt: at,
      updatedAt: at,
    }
    const ledger = loadFormations(ctx)
    if (ledger.operations.length >= MAX_OPERATIONS) ledger.operations = ledger.operations.slice(-(MAX_OPERATIONS - 1))
    ledger.operations.push(operation)
    saveFormations(ctx, ledger)
    const reviewer = built.slots.find((slot) => slot.role === 'reviewer')
    const engineers = built.slots.filter((slot) => slot.role === 'engineer')
    const briefing = [
      kind.play,
      'Task: ' + task,
      operation.goal === undefined ? '' : 'Goal: ' + operation.goal,
      'Reviewer: ' + (reviewer === undefined ? 'reviewer' : reviewer.name) + (built.reviewerHeterogeneous ? ' (a different agent kind from the first engineer)' : ' (no heterogeneous reviewer available; reported honestly)'),
      'Engineers: ' + engineers.map((slot) => slot.name + (slot.area === undefined ? '' : ' [' + slot.area + ']')).join(', '),
      objectives.length === 0 ? 'Objectives: none set — a debrief then wins only with signoff: true' : 'Objectives: ' + objectives.length + ' command(s); all must exit 0',
      operation.phase === 'battle' ? 'The briefing gate is waived; dispatchable slots can start now.' : 'Briefing gate: answer with action "go" to start work, or "end" to close it.',
    ].filter((line) => line !== '')
    return ok({ ok: true, operation: operationView(operation), briefing: briefing.join('\n') })
  }),
}

const statusTool = {
  name: 'squad_formation_status',
  description: 'Read one formation operation, or list presets and every operation when no id is given: phase, pause, current step, slot tasks, reworks, lessons, debrief history and ask state.',
  parameters: object({ operationId: stringField({ maxLength: ID_MAX }) }),
  meta: meta(),
  execute: guard((args, ctx) => {
    const ledger = loadFormations(ctx)
    if (args.operationId === undefined) {
      return ok({ ok: true, presets: FORMATIONS, operations: ledger.operations.map(operationView) })
    }
    return ok({ ok: true, operation: operationView(findOperation(ledger, args.operationId)) })
  }),
}

const stepTool = {
  name: 'squad_formation_step',
  description: 'Gate and advance one formation operation. action next lists currently allowed slots; start claims allowed slotKeys; report records finished slots [{ slotKey, ok, summary? }] and advances the step only when every task is done; lesson, pause, resume and end are lifecycle controls. go answers the briefing gate on a Host with no ask surface.',
  parameters: object({
    operationId: stringField({ maxLength: ID_MAX }),
    action: stringField({ enum: ['next', 'go', 'start', 'report', 'lesson', 'pause', 'resume', 'end'] }),
    slotKeys: field('array', { items: stringField({ maxLength: 120 }) }),
    reports: field('array', {
      items: object({
        slotKey: stringField({ maxLength: 120 }),
        ok: field('boolean'),
        summary: stringField({ maxLength: 2000 }),
        stepIndex: field('number'),
      }, ['slotKey', 'ok']),
    }),
    text: stringField({ maxLength: LESSON_MAX }),
    target: stringField({ maxLength: 160 }),
    lost: field('boolean', { description: 'With action end, close as lost instead of ended by hand' }),
  }, ['operationId']),
  meta: meta({ reads: false }),
  execute: guard((args, ctx) => {
    const ledger = loadFormations(ctx)
    const operation = findOperation(ledger, args.operationId)
    const action = args.action ?? 'next'
    let result = {}
    let message
    if (action === 'next') {
      const allowed = dispatchable(operation)
      return ok({
        ok: true,
        action,
        message: allowed.length === 0
          ? (TERMINAL.has(operation.phase) ? 'the operation is ' + operation.phase : 'nothing is dispatchable right now')
          : allowed.length + ' slot(s) are dispatchable',
        allowed,
        operation: operationView(operation),
      })
    }
    if (action === 'go') {
      if (operation.phase !== 'briefing') throw new AgentSquadError('formation-gate', 'the briefing was already answered')
      operation.phase = 'battle'
      message = 'the briefing is answered; dispatchable engineer slots may start'
    } else if (action === 'start') {
      const claimed = startTasks(operation, args.slotKeys)
      result = { claimed }
      message = 'claimed ' + claimed.map((item) => item.slotKey).join(', ')
    } else if (action === 'report') {
      const reported = reportTasks(operation, args.reports ?? [])
      result = reported
      message = 'recorded ' + (args.reports ?? []).length + ' report(s)'
        + (reported.allStepsDone ? '; every step is done, run the debrief' : '')
        + (reported.needsUser ? '; rework budget exhausted on ' + reported.exhaustedSlots.join(', ') : '')
    } else if (action === 'lesson') {
      const lessonText = text(args.text, 'lesson text', LESSON_MAX, { required: true })
      const lessonTarget = text(args.target, 'target', 160)
      operation.lessons.push({ text: lessonText, ...(lessonTarget === undefined ? {} : { target: lessonTarget }), at: Date.now() })
      if (operation.lessons.length > MAX_LESSONS) operation.lessons = operation.lessons.slice(-MAX_LESSONS)
      result = { lessonsAdded: 1 }
      message = 'recorded a lesson'
    } else if (action === 'pause') {
      if (TERMINAL.has(operation.phase)) throw new AgentSquadError('formation-gate', 'the operation is already ' + operation.phase)
      operation.paused = true
      operation.pauseReason = 'user'
      message = 'the operation is paused; dispatch is refused until it resumes'
    } else if (action === 'resume') {
      if (TERMINAL.has(operation.phase)) throw new AgentSquadError('formation-gate', 'the operation is already ' + operation.phase)
      if (operation.pauseReason === 'budget') throw new AgentSquadError('formation-paused', 'a budget pause is lifted only by a raised budget, never by resume')
      operation.paused = false
      delete operation.pauseReason
      message = 'the operation resumes'
    } else {
      operation.phase = args.lost === true ? 'lost' : 'ended'
      operation.paused = false
      operation.endedAt = Date.now()
      message = 'the operation is ' + operation.phase
    }
    operation.updatedAt = Date.now()
    saveFormations(ctx, ledger)
    return ok({ ok: true, action, message, ...result, operation: operationView(operation) })
  }),
}

const debriefTool = {
  name: 'squad_formation_debrief',
  description: 'Run the operation objectives for real inside the planned workspace root (relative dirs only; traversal and symlink escape are refused before anything runs). The operation is won ONLY when every objective exits 0; with zero objectives it wins only with signoff: true. A failure keeps the operation active, returns bounded output tails and records failure lessons.',
  parameters: object({
    operationId: stringField({ maxLength: ID_MAX }),
    signoff: field('boolean', { description: 'Reviewer signoff; only sufficient when the operation has no objectives' }),
  }, ['operationId']),
  // Runs host shell commands taken from the plan, so it is destructive, open-world and asks first.
  meta: meta({ reads: false, destructive: true, openWorld: true, approval: 'always' }),
  execute: guard(async (args, ctx) => {
    const ledger = loadFormations(ctx)
    const operation = findOperation(ledger, args.operationId)
    if (TERMINAL.has(operation.phase)) throw new AgentSquadError('formation-gate', 'the operation is already ' + operation.phase)
    if (operation.cwd === undefined) {
      throw new AgentSquadError('workspace-unknown', 'the operation records no workspace root; plan it with cwd before a debrief')
    }
    const runs = await runObjectives(operation.objectives, operation.cwd, operation.timeoutMs)
    const won = operation.objectives.length > 0
      ? runs.length === operation.objectives.length && runs.every((run) => run.ok)
      : args.signoff === true
    let lessonsAdded = 0
    if (won) {
      operation.phase = 'won'
      operation.paused = false
      operation.wonAt = Date.now()
    } else {
      for (const run of runs.filter((entry) => !entry.ok).slice(0, 5)) {
        const tail = run.tail.replace(/\s+/gu, ' ').trim().slice(0, 300)
        operation.lessons.push({ text: 'objective failed: ' + run.command + ' (exit ' + String(run.exitCode) + (run.timedOut ? ', timed out' : '') + ')' + (tail === '' ? '' : ': ' + tail), at: Date.now() })
        lessonsAdded += 1
      }
      if (operation.lessons.length > MAX_LESSONS) operation.lessons = operation.lessons.slice(-MAX_LESSONS)
    }
    operation.debriefs.push({ at: Date.now(), won, signoff: args.signoff === true, runs })
    if (operation.debriefs.length > 20) operation.debriefs = operation.debriefs.slice(-20)
    operation.updatedAt = Date.now()
    saveFormations(ctx, ledger)
    const summary = won
      ? 'won: ' + (operation.objectives.length === 0 ? 'signed off with no objectives to run' : 'all ' + runs.length + ' objective(s) exited 0')
      : 'not won: ' + (operation.objectives.length === 0
        ? 'no objectives are set and signoff was not given'
        : runs.filter((run) => !run.ok).length + ' of ' + runs.length + ' objective(s) failed') + '; the operation stays ' + operation.phase
    return ok({ ok: true, won, text: summary, runs, lessonsAdded, operation: operationView(operation) })
  }),
}

export const formationTools = [presetsTool, planTool, statusTool, stepTool, debriefTool]



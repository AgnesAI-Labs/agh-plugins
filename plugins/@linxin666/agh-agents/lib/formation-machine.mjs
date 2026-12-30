import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { SquadError } from './squads.mjs'

export const FORMATION_PHASES = Object.freeze(['briefing', 'battle', 'paused', 'ended'])
const OBJECTIVE_TIMEOUT_DEFAULT = 120_000
const OBJECTIVE_TIMEOUT_MAX = 600_000
const TAIL_BYTES = 8 * 1024

function nowIso(now) {
  return new Date(now).toISOString()
}

function tail(text) {
  const value = typeof text === 'string' ? text : ''
  if (Buffer.byteLength(value, 'utf8') <= TAIL_BYTES) return value
  return value.slice(-TAIL_BYTES)
}

/** Resolve one objective directory strictly inside the workspace root. */
export function resolveObjectiveDir(root, dir) {
  if (typeof root !== 'string' || root.trim() === '') {
    throw new SquadError('objective-outside-workspace', 'an objective needs a workspace root; pin a workspace on the squad or pass cwd')
  }
  const raw = typeof dir === 'string' && dir.trim() !== '' ? dir.trim() : '.'
  if (path.isAbsolute(raw)) throw new SquadError('objective-outside-workspace', `objective dir "${raw}" is absolute; objectives stay inside the workspace`)
  const segments = raw.split(/[\\/]+/).filter((segment) => segment !== '' && segment !== '.')
  if (segments.includes('..')) throw new SquadError('objective-outside-workspace', `objective dir "${raw}" escapes the workspace with ".."`)
  const base = fs.realpathSync(root)
  const candidate = path.resolve(base, raw)
  let real
  try {
    real = fs.realpathSync(candidate)
  } catch {
    throw new SquadError('objective-dir-missing', `objective dir "${raw}" does not exist under the workspace`)
  }
  const relative = path.relative(base, real)
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new SquadError('objective-outside-workspace', `objective dir "${raw}" resolves outside the workspace through a symlink`)
  }
  return real
}

/** Run one objective command for real and return its exit code and bounded output tails. */
export function runObjective(root, objective, fallbackTimeoutMs) {
  const cwd = resolveObjectiveDir(root, objective.dir)
  const timeout = Number.isFinite(objective.timeoutMs)
    ? Math.min(Math.max(Math.trunc(objective.timeoutMs), 1000), OBJECTIVE_TIMEOUT_MAX)
    : fallbackTimeoutMs
  const result = spawnSync('bash', ['-lc', objective.command], {
    cwd,
    timeout,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, CI: '1' },
  })
  const timedOut = result.error !== undefined && result.error?.code === 'ETIMEDOUT'
  const exitCode = typeof result.status === 'number' ? result.status : timedOut ? 124 : 1
  return {
    name: typeof objective.name === 'string' && objective.name.trim() !== '' ? objective.name.trim() : objective.command,
    dir: objective.dir ?? '.',
    command: objective.command,
    exitCode,
    passed: exitCode === 0,
    timedOut,
    stdout: tail(result.stdout),
    stderr: tail(result.stderr),
    ...(result.error === undefined || timedOut ? {} : { error: String(result.error.message ?? result.error) }),
  }
}

export function createOperation({ plan, task, squadId, squadName, candidates, confirmBriefing, objectives, budgetCny, budgetTokens, cwd, workspaceRoot, askId, skills, now }) {
  const briefing = confirmBriefing !== false
  return {
    id: plan.operationId,
    formation: plan.formation,
    phase: briefing ? 'briefing' : 'battle',
    task,
    ...(squadId === undefined ? {} : { squadId, squadName }),
    candidates: candidates.map((candidate) => candidate.target),
    reviewer: plan.reviewer,
    reviewerHeterogeneous: plan.reviewerHeterogeneous,
    steps: plan.steps,
    objectives: objectives ?? [],
    privateSkills: Array.isArray(skills) ? skills.map((entry) => entry.name) : [],
    ...(cwd === undefined ? {} : { cwd }),
    ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    ...(budgetCny === undefined ? {} : { budgetCny }),
    ...(budgetTokens === undefined ? {} : { budgetTokens }),
    budgetUnmeasurable: budgetCny !== undefined || budgetTokens !== undefined,
    budgetSpentCny: null,
    ...(briefing ? { askId: askId ?? null } : {}),
    paused: false,
    claims: [],
    reports: [],
    lessons: [],
    pendingDigest: [],
    createdAt: now,
    updatedAt: now,
  }
}

function findSlots(operation, slotKeys) {
  const slots = []
  for (const step of Array.isArray(operation.steps) ? operation.steps : []) {
    for (const slot of Array.isArray(step.slots) ? step.slots : []) {
      if (slotKeys === undefined || slotKeys.includes(slot.slotKey)) slots.push({ step, slot })
    }
  }
  return slots
}

function scoutOnly(operation) {
  return findSlots(operation, undefined).filter((entry) => entry.step.action === 'scout')
}

function pushLesson(operation, text, now, source) {
  const value = typeof text === 'string' ? text.trim() : ''
  if (value === '') return undefined
  const lesson = { text: value.slice(0, 2000), source, at: now }
  operation.lessons = [...(operation.lessons ?? []), lesson].slice(-50)
  return lesson
}

/**
 * Advance one formation: claim a slot, record reports or lessons, or pause/resume/end.
 * Gates are real: briefing allows scout claims only, a paused operation refuses claims.
 */
export function stepOperation(operation, input, now = Date.now()) {
  const action = typeof input.action === 'string' && input.action.trim() !== '' ? input.action.trim() : 'claim'
  const allowed = ['claim', 'start', 'next', 'report', 'lesson', 'pause', 'resume', 'end']
  if (!allowed.includes(action)) throw new SquadError('formation-step-unknown', `action must be one of ${allowed.join(', ')}`)
  if (operation.phase === 'ended' && action !== 'report') throw new SquadError('formation-ended', `operation ${operation.id} has ended`)
  if (operation.phase === 'paused' && action !== 'resume' && action !== 'end' && action !== 'report') {
    throw new SquadError('formation-paused', `operation ${operation.id} is paused; resume it or end it`)
  }
  if (action === 'next') {
    const slots = findSlots(operation, undefined).map((entry) => ({
      slotKey: entry.slot.slotKey,
      action: entry.step.action,
      gate: entry.step.gate,
      target: entry.slot.target,
      name: entry.slot.name,
      claimed: (operation.claims ?? []).some((claim) => claim.slotKeys.includes(entry.slot.slotKey)),
    }))
    const allowed = operation.phase === 'briefing'
      ? slots.filter((slot) => slot.action === 'scout' && !slot.claimed)
      : operation.phase === 'battle'
        ? slots.filter((slot) => !slot.claimed)
        : []
    return { operation, action, message: `${allowed.length} slot(s) may be claimed now`, allowed, slots }
  }
  if (action === 'claim' || action === 'start') {
    const slotKeys = Array.isArray(input.slotKeys) ? input.slotKeys : []
    if (slotKeys.length === 0) throw new SquadError('formation-gate', 'pass slotKeys naming the slots to claim')
    const found = findSlots(operation, slotKeys)
    if (found.length !== slotKeys.length) {
      const known = findSlots(operation, undefined).map((entry) => entry.slot.slotKey)
      throw new SquadError('formation-slot-unknown', `slotKeys ${slotKeys.join(', ')} do not match any planned slot; planned: ${known.join(', ')}`)
    }
    if (operation.phase === 'briefing') {
      const scouts = scoutOnly(operation).map((entry) => entry.slot.slotKey)
      const refused = slotKeys.filter((key) => !scouts.includes(key))
      if (refused.length > 0) {
        throw new SquadError('formation-gate', `operation ${operation.id} is still in briefing; only scout slots may be claimed before a human answers Go (${refused.join(', ')})`)
      }
    }
    if (action === 'start') {
      const started = slotKeys.filter((key) => (operation.claims ?? []).some((claim) => claim.slotKeys.includes(key)))
      if (started.length > 0) throw new SquadError('formation-gate', `slot(s) ${started.join(', ')} were already started; a start is atomic`)
    }
    const claim = { slotKeys, target: input.target ?? null, at: now, action }
    operation.claims = [...(operation.claims ?? []), claim].slice(-200)
    operation.updatedAt = now
    return { operation, action, message: `claimed ${slotKeys.join(', ')}` }
  }
  if (action === 'lesson') {
    const lesson = pushLesson(operation, input.text ?? input.lost, now, 'lesson')
    if (lesson === undefined) throw new SquadError('formation-gate', 'pass text to record a lesson')
    operation.updatedAt = now
    return { operation, action, message: 'lesson recorded', lesson }
  }
  if (action === 'report') {
    const reports = Array.isArray(input.reports) ? input.reports : []
    if (reports.length === 0) throw new SquadError('formation-gate', 'pass reports to record what a slot did')
    for (const report of reports) {
      if (typeof report?.slotKey !== 'string' || report.slotKey.trim() === '') throw new SquadError('formation-gate', 'every report needs a slotKey')
      if (typeof report?.summary !== 'string' || report.summary.trim() === '') throw new SquadError('formation-gate', 'every report needs a summary')
      if (typeof report?.ok !== 'boolean') throw new SquadError('formation-gate', 'every report needs ok: true or false')
    }
    const recorded = reports.map((report) => ({
      slotKey: report.slotKey.trim(),
      ok: report.ok === true,
      summary: report.summary.slice(0, 8000),
      lost: report.ok !== true,
      at: now,
    }))
    operation.reports = [...(operation.reports ?? []), ...recorded].slice(-200)
    if (input.lost !== undefined) pushLesson(operation, input.lost, now, 'lost')
    operation.updatedAt = now
    return { operation, action, message: `recorded ${recorded.length} report(s)` }
  }
  if (action === 'pause') {
    if (operation.phase === 'paused') throw new SquadError('formation-paused', `operation ${operation.id} is already paused`)
    operation.phase = 'paused'
    operation.paused = true
    if (typeof input.text === 'string' && input.text.trim() !== '') operation.pauseReason = input.text.trim()
    operation.updatedAt = now
    return { operation, action, message: 'operation paused' }
  }
  if (action === 'resume') {
    if (operation.phase !== 'paused') throw new SquadError('formation-gate', `operation ${operation.id} is not paused`)
    operation.phase = 'battle'
    operation.paused = false
    delete operation.pauseReason
    operation.updatedAt = now
    return { operation, action, message: 'operation resumed' }
  }
  operation.phase = 'ended'
  operation.endedAt = now
  operation.updatedAt = now
  if (typeof input.text === 'string' && input.text.trim() !== '') operation.endNote = input.text.trim()
  return { operation, action, message: 'operation ended' }
}

/** Answer the briefing from a human approval record: Go flips to battle, End closes the operation. */
export function answerBriefing(operation, approval, now = Date.now()) {
  if (approval === undefined || approval === null) {
    throw new SquadError('formation-gate', `operation ${operation.id} still waits for a human briefing answer; write the approval record for ${operation.askId ?? 'this ask'} before answering`)
  }
  const value = typeof approval.answer === 'string' ? approval.answer.trim().toLowerCase() : ''
  if (value !== 'go' && value !== 'end') throw new SquadError('ask-invalid-answer', 'the briefing answer must be go or end')
  if (operation.askId !== undefined && approval.askId !== undefined && approval.askId !== operation.askId) {
    throw new SquadError('ask-stale', `approval ${approval.askId} does not match ask ${operation.askId}`)
  }
  if (operation.phase !== 'briefing') throw new SquadError('ask-not-pending', `operation ${operation.id} is not waiting for a briefing answer`)
  if (value === 'end') {
    operation.phase = 'ended'
    operation.endedAt = now
    operation.updatedAt = now
    return { operation, answered: 'end', message: 'operation ended at briefing' }
  }
  operation.phase = 'battle'
  operation.briefingAnsweredAt = now
  operation.updatedAt = now
  return { operation, answered: 'go', message: 'briefing approved; engineers may start' }
}

/**
 * Run every objective for real; a win needs all of them at exit 0, or signoff when none are set.
 */
export function debriefOperation(operation, { signoff, timeoutMs } = {}, now = Date.now()) {
  const objectiveTimeout = Number.isFinite(timeoutMs) ? Math.min(Math.max(timeoutMs, 1000), OBJECTIVE_TIMEOUT_MAX) : OBJECTIVE_TIMEOUT_DEFAULT
  const objectives = Array.isArray(operation.objectives) ? operation.objectives : []
  const root = operation.workspaceRoot ?? operation.cwd
  const runs = []
  const lessonsAdded = []
  for (const objective of objectives) {
    const run = runObjective(root, objective, objectiveTimeout)
    runs.push(run)
    if (!run.passed) {
      const lesson = pushLesson(operation, `objective "${run.name}" exited ${run.exitCode}: ${(run.stderr || run.stdout).split('\n').filter(Boolean).slice(-2).join(' ')}`, now, 'objective')
      if (lesson !== undefined) lessonsAdded.push(lesson)
    }
  }
  const allPassed = runs.every((run) => run.passed)
  const won = objectives.length === 0 ? signoff === true : allPassed
  if (!won) {
    const lesson = pushLesson(operation, `debrief lost: ${runs.filter((run) => !run.passed).length} objective(s) failed out of ${runs.length}`, now, 'debrief')
    if (lesson !== undefined) lessonsAdded.push(lesson)
  } else {
    operation.phase = 'ended'
    operation.won = true
    operation.endedAt = now
  }
  operation.debriefs = [...(operation.debriefs ?? []), { at: now, won, signoff: signoff === true, runs: runs.map((run) => ({ name: run.name, exitCode: run.exitCode, passed: run.passed })) }].slice(-20)
  operation.updatedAt = now
  return {
    won,
    objectives: objectives.length,
    passed: runs.filter((run) => run.passed).length,
    runs,
    lessonsAdded,
    note: objectives.length === 0
      ? signoff === true
        ? 'No objectives were set; signoff: true closed the operation without a measured check.'
        : 'No objectives were set and no signoff was given, so the operation is not won.'
      : allPassed
        ? 'Every objective exited 0.'
        : 'At least one objective failed; signoff cannot override a failing or unrun objective.',
  }
}

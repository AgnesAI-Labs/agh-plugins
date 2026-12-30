// Formation operations on this Host: plan, gate-checked dispatch, step advancement and a
// real objective debrief. The phase/task model follows the squad formation play: slots carry a
// role, steps own tasks, a task is startable only in the current step, and a win is decided by
// objectives that actually ran.
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import {
  AgentSquadError, object, field, stringField, meta, ok, guard, text, findOperation, findSquad,
  loadFormations, loadSquads, saveFormations, preset, normalizeCandidates, candidatesFromSquad,
  FORMATIONS, BRIEF_MAX, PIN_MAX, ID_MAX,
} from './core.mjs'

const MAX_ENGINEERS = 8
const MAX_CANDIDATES = 64
const MAX_OBJECTIVES = 32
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
const SUMMARY_MAX = 600
const OUTPUT_TAIL_MAX = 8000

const TERMINAL = new Set(['won', 'lost', 'ended'])

function hasControlChars(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 32 || code === 127) return true
  }
  return false
}

function objectiveDirReason(dir) {
  if (dir === undefined) return undefined
  if (typeof dir !== 'string') return 'objective dir must be text'
  const trimmed = dir.trim()
  if (trimmed === '') return undefined
  if (trimmed.length > OBJECTIVE_DIR_MAX) return 'objective dir exceeds ' + OBJECTIVE_DIR_MAX + ' characters'
  if (hasControlChars(trimmed) || trimmed.includes('\r') || trimmed.includes('\n')) return 'objective dir must not contain control characters or newlines'
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/.test(trimmed)) return 'objective dir must be relative to the workspace root'
  if (trimmed.split(/[\\/]+/).some((segment) => segment === '..')) return 'objective dir must not contain .. segments'
  return undefined
}

export function gateObjectives(value) {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new AgentSquadError('invalid-request', 'objectives must be an array of { command, dir? }')
  if (value.length > MAX_OBJECTIVES) throw new AgentSquadError('invalid-request', 'objectives exceed the cap of ' + MAX_OBJECTIVES)
  return value.map((item, index) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new AgentSquadError('invalid-request', 'objective ' + (index + 1) + ' must be an object with command and optional dir')
    }
    for (const key of Object.keys(item)) {
      if (key !== 'command' && key !== 'dir') throw new AgentSquadError('invalid-request', 'objective carries unknown field ' + key)
    }
    const command = typeof item.command === 'string' ? item.command.trim() : ''
    if (command === '' || command.length > OBJECTIVE_COMMAND_MAX || command.includes('\u0000')) {
      throw new AgentSquadError('invalid-request', 'objective command must be non-blank text of at most ' + OBJECTIVE_COMMAND_MAX + ' characters')
    }
    const dirReason = objectiveDirReason(item.dir)
    if (dirReason !== undefined) throw new AgentSquadError('objective-outside-workspace', dirReason)
    const dir = typeof item.dir === 'string' && item.dir.trim() !== '' ? item.dir.trim().replace(/[\\/]+$/, '') : undefined
    return { command, ...(dir === undefined ? {} : { dir }) }
  })
}

export function cleanAreas(value) {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ENGINEERS * 2) {
    throw new AgentSquadError('invalid-request', 'areas must be a non-empty array of at most ' + MAX_ENGINEERS * 2 + ' entries')
  }
  const out = value.map((raw) => {
    if (typeof raw !== 'string' || raw.trim() === '' || raw.trim().length > AREA_MAX) {
      throw new AgentSquadError('invalid-request', 'each area must be non-blank text of at most ' + AREA_MAX + ' characters')
    }
    const area = raw.trim()
    if (area.includes('\u0000') || area.includes('\r') || area.includes('\n')) throw new AgentSquadError('invalid-request', 'an area must not contain NUL or newline characters')
    if (area.split(/[\\/]+/).some((segment) => segment === '..')) throw new AgentSquadError('invalid-request', 'an area must not contain .. segments')
    return area
  })
  if (new Set(out).size !== out.length) throw new AgentSquadError('invalid-request', 'pincer areas must be distinct so each partition has one owner')
  return out
}

export function boundedInteger(value, label, min, max, fallback) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new AgentSquadError('invalid-request', 'the ' + label + ' must be a whole number between ' + min + ' and ' + max)
  }
  return value
}

export function agentKindOf(candidate) {
  if (candidate.runtime === 'external-cli' || candidate.harness !== undefined) {
    return 'harness:' + (candidate.adapter ?? candidate.harness ?? candidate.target)
  }
  return 'session'
}

export function sameAgent(a, b) {
  if (agentKindOf(a) !== agentKindOf(b)) return false
  if (a.harness !== undefined || b.harness !== undefined) return true
  const keyOf = (candidate) => (candidate.model ?? '').trim() || (candidate.preset ?? '').trim() || 'session-default'
  return keyOf(a) === keyOf(b)
}

export function candidateOf(input) {
  const target = text(input.target, 'candidate target', 160, { required: true })
  const harness = input.harness === undefined ? undefined : text(input.harness, 'candidate harness', 48)
  const name = text(input.name, 'candidate name', 120) ?? target
  return {
    target,
    name,
    runtime: harness === undefined ? 'session' : 'external-cli',
    ...(harness === undefined ? {} : { harness }),
    ...(text(input.adapter, 'candidate adapter', 64) === undefined ? {} : { adapter: text(input.adapter, 'candidate adapter', 64) }),
    ...(text(input.preset, 'candidate preset', PIN_MAX) === undefined ? {} : { preset: text(input.preset, 'candidate preset', PIN_MAX) }),
    ...(text(input.model, 'candidate model', PIN_MAX) === undefined ? {} : { model: text(input.model, 'candidate model', PIN_MAX) }),
    ...(text(input.area, 'candidate area', AREA_MAX) === undefined ? {} : { area: text(input.area, 'candidate area', AREA_MAX) }),
    ...(text(input.brief, 'candidate brief', BRIEF_MAX) === undefined ? {} : { brief: text(input.brief, 'candidate brief', BRIEF_MAX) }),
  }
}

export function findCandidate(candidates, ref) {
  if (ref === undefined) return undefined
  const needle = String(ref).trim()
  if (needle === '') return undefined
  return candidates.find((candidate) => candidate.target === needle) ?? candidates.find((candidate) => candidate.name === needle)
}

export function slotFrom(key, role, candidate, name, area) {
  return {
    key,
    target: candidate.target,
    name,
    role,
    runtime: candidate.runtime,
    agentKind: agentKindOf(candidate),
    ...(candidate.harness === undefined ? {} : { harness: candidate.harness }),
    ...(candidate.preset === undefined ? {} : { preset: candidate.preset }),
    ...(candidate.model === undefined ? {} : { model: candidate.model }),
    ...(area === undefined ? {} : { area }),
    ...(candidate.brief === undefined ? {} : { brief: candidate.brief }),
  }
}

/** Build slots and steps exactly as the four presets describe them. */
export function buildPlan({ kind, candidates, task, engineerTargets, engineerCount, reviewerTarget, scoutTarget, areas, objectives }) {
  const scoutCandidate = findCandidate(candidates, scoutTarget)
  if (scoutTarget !== undefined && scoutCandidate === undefined) {
    throw new AgentSquadError('invalid-request', 'scout target does not match a candidate: ' + String(scoutTarget))
  }
  const explicitReviewer = findCandidate(candidates, reviewerTarget)
  if (reviewerTarget !== undefined && explicitReviewer === undefined) {
    throw new AgentSquadError('invalid-request', 'reviewer target does not match a candidate: ' + String(reviewerTarget))
  }
  let engineers = []
  if (engineerTargets !== undefined) {
    if (!Array.isArray(engineerTargets) || engineerTargets.length === 0 || engineerTargets.length > MAX_ENGINEERS) {
      throw new AgentSquadError('invalid-request', 'engineerTargets must hold between 1 and ' + MAX_ENGINEERS + ' targets')
    }
    engineers = engineerTargets.map((ref) => {
      const found = findCandidate(candidates, ref)
      if (found === undefined) throw new AgentSquadError('invalid-request', 'engineer target does not match a candidate: ' + String(ref))
      return found
    })
  } else {
    const excluded = new Set()
    if (explicitReviewer !== undefined) excluded.add(explicitReviewer.target)
    if (scoutCandidate !== undefined) excluded.add(scoutCandidate.target)
    const pool = candidates.filter((candidate) => !excluded.has(candidate.target))
    if (pool.length === 0) throw new AgentSquadError('invalid-request', 'no engineer candidate remains after excluding the designated reviewer and scout')
    const presetInfo = kind
    let count = boundedInteger(engineerCount, 'engineerCount', 1, MAX_ENGINEERS, undefined)
    if (count === undefined && presetInfo.preset === 'pincer' && areas !== undefined) count = Math.min(areas.length, pool.length)
    if (count === undefined) count = Math.min(presetInfo.defaultEngineerCount, pool.length)
    engineers = Array.from({ length: count }, (_, index) => pool[index % pool.length])
  }
  const firstEngineer = engineers[0]
  const usedTargets = new Set(engineers.map((candidate) => candidate.target))
  if (scoutCandidate !== undefined) usedTargets.add(scoutCandidate.target)
  const unusedPool = candidates.filter((candidate) => !usedTargets.has(candidate.target))
  let reviewer = explicitReviewer
  if (reviewer === undefined) {
    reviewer = unusedPool.find((candidate) => !sameAgent(candidate, firstEngineer))
      ?? candidates.find((candidate) => !sameAgent(candidate, firstEngineer))
      ?? unusedPool[0]
      ?? firstEngineer
  }
  let areaList = cleanAreas(areas)
  if (areaList === undefined && kind.preset === 'pincer' && objectives !== undefined) {
    const fromObjectives = [...new Set(objectives.map((item) => item.dir).filter((dir) => typeof dir === 'string' && dir.trim() !== ''))]
    if (fromObjectives.length > 0) areaList = fromObjectives
  }
  const slots = []
  if (scoutCandidate !== undefined) slots.push(slotFrom('scout', 'scout', scoutCandidate, scoutCandidate.name))
  const seen = new Map()
  const engineerSlots = engineers.map((candidate, index) => {
    const count = (seen.get(candidate.target) ?? 0) + 1
    seen.set(candidate.target, count)
    const label = count === 1 ? candidate.name : candidate.name + ' #' + count
    const area = kind.preset === 'pincer' ? (areaList?.[index] ?? candidate.area) : candidate.area
    const slot = slotFrom('engineer-' + (index + 1), 'engineer', candidate, label, area)
    slots.push(slot)
    return slot
  })
  const reviewerSlot = slotFrom('reviewer', 'reviewer', reviewer, reviewer.name)
  slots.push(reviewerSlot)

  const steps = []
  const pushStep = (stepKind, title, parallel, tasks) => {
    steps.push({ index: steps.length, kind: stepKind, title, parallel, tasks })
  }
  if (kind.preset === 'pincer') {
    pushStep('work', 'Pincer parallel areas', true, engineerSlots.map((slot) => ({ slotKey: slot.key, role: 'engineer', what: task, ...(slot.area === undefined ? {} : { area: slot.area }) })))
    pushStep('review', 'Pincer whole review', false, [{ slotKey: reviewerSlot.key, role: 'reviewer', what: 'Review the combined result of every area against the task and objectives.' }])
  } else if (kind.preset === 'race') {
    pushStep('work', 'Race independent attempts', true, engineerSlots.map((slot) => ({ slotKey: slot.key, role: 'engineer', what: task })))
    pushStep('review', 'Race comparison and winner selection', false, [{ slotKey: reviewerSlot.key, role: 'reviewer', what: 'Compare the attempts in their isolated worktrees, run the objectives on the contender, and pick the best branch for the Lead to land.' }])
  } else {
    for (const [index, slot] of engineerSlots.entries()) {
      const label = kind.preset === 'relay' ? 'Relay handoff ' : 'Cover step '
      pushStep('work', label + (index + 1) + ': ' + slot.name, false, [{ slotKey: slot.key, role: 'engineer', what: task }])
      pushStep('review', 'Checked before next step after ' + slot.name, false, [{ slotKey: reviewerSlot.key, role: 'reviewer', what: 'Check the work from "' + slot.name + '" before the next engineer or step starts; report what passed and what must be reworked.' }])
    }
  }
  return {
    slots,
    steps,
    reviewerHeterogeneous: !sameAgent(reviewer, firstEngineer),
    reviewerSeparateMember: reviewer.target !== firstEngineer.target,
  }
}

// ---------------------------------------------------------------- machine

export function statusOf(tasks, key) {
  return tasks[key]?.status ?? 'pending'
}

export function stepKey(stepIndex, slotKey) {
  return String(stepIndex) + ':' + slotKey
}

export function briefingKey(slotKey) {
  return 'briefing:' + slotKey
}

export function computeCurrentStepIndex(operation, from) {
  let index = from
  while (index < operation.steps.length) {
    const step = operation.steps[index]
    if (!step.tasks.every((task) => statusOf(operation.tasks, stepKey(index, task.slotKey)) === 'done')) break
    index += 1
  }
  return index
}

export function dispatchable(operation) {
  if (operation.paused || TERMINAL.has(operation.phase)) return []
  const out = []
  if (operation.phase === 'briefing') {
    for (const slot of operation.slots) {
      if (slot.role !== 'scout') continue
      const key = briefingKey(slot.key)
      const status = statusOf(operation.tasks, key)
      if (status !== 'pending' && status !== 'failed') continue
      out.push({
        key,
        slotKey: slot.key,
        target: slot.target,
        name: slot.name,
        role: 'scout',
        stepIndex: -1,
        what: 'Scout the codebase for the formation briefing and report findings without modifying files: ' + operation.task,
        status,
        reworks: operation.reworks[slot.key] ?? 0,
        parallel: true,
      })
    }
    return out
  }
  const step = operation.steps[operation.currentStepIndex]
  if (step === undefined) return []
  for (const spec of step.tasks) {
    const slot = operation.slots.find((candidate) => candidate.key === spec.slotKey)
    if (slot === undefined) continue
    const key = stepKey(step.index, spec.slotKey)
    const status = statusOf(operation.tasks, key)
    const reworks = operation.reworks[slot.key] ?? 0
    if (!(status === 'pending' || (status === 'failed' && reworks <= operation.maxRework))) continue
    out.push({
      key,
      slotKey: slot.key,
      target: slot.target,
      name: slot.name,
      role: slot.role,
      stepIndex: step.index,
      what: spec.what,
      ...(spec.area === undefined ? {} : { area: spec.area }),
      status,
      reworks,
      parallel: step.parallel,
      ...(operation.worktrees && slot.role === 'engineer' ? { worktree: 'formation/' + operation.id + '/' + slot.key } : {}),
    })
  }
  return out
}

export function startTasks(operation, slotKeys) {
  if (!Array.isArray(slotKeys) || slotKeys.length === 0) {
    throw new AgentSquadError('formation-gate', 'name at least one slotKey to dispatch')
  }
  if (new Set(slotKeys).size !== slotKeys.length) {
    throw new AgentSquadError('formation-gate', 'slotKeys must not repeat within one dispatch claim')
  }
  if (operation.paused) {
    throw new AgentSquadError('formation-paused', 'the formation operation is paused (' + (operation.pauseReason ?? 'budget') + '); wait for the user decision or resume it')
  }
  if (TERMINAL.has(operation.phase)) {
    throw new AgentSquadError('formation-gate', 'the formation operation is already ' + operation.phase + ' and cannot dispatch more work')
  }
  const allowed = new Map(dispatchable(operation).map((item) => [item.slotKey, item]))
  const claimed = []
  for (const slotKey of slotKeys) {
    const hit = allowed.get(slotKey)
    if (hit === undefined) {
      const reason = operation.phase === 'briefing'
        ? 'briefing awaits human confirmation: only scout slots may start before the briefing is answered (slot ' + String(slotKey) + ')'
        : 'slot ' + String(slotKey) + ' is not dispatchable in step ' + String(operation.currentStepIndex) + ' (finish and check the current step first, or check its rework budget)'
      throw new AgentSquadError('formation-gate', reason)
    }
    claimed.push(hit)
  }
  for (const item of claimed) operation.tasks[item.key] = { status: 'started' }
  operation.currentStepIndex = computeCurrentStepIndex(operation, operation.currentStepIndex)
  return claimed
}

export function resolveReportKey(operation, slot, report) {
  if (report.stepIndex !== undefined && report.stepIndex !== null) {
    const index = report.stepIndex
    const key = index < 0 ? briefingKey(slot.key) : stepKey(index, slot.key)
    if (statusOf(operation.tasks, key) !== 'started') {
      return { reason: 'task for slot ' + slot.key + ' at the named step is not currently started' }
    }
    return { key }
  }
  const suffix = ':' + slot.key
  const started = Object.keys(operation.tasks).filter((key) => (key === briefingKey(slot.key) || key.endsWith(suffix)) && operation.tasks[key]?.status === 'started')
  if (started.length === 1) return { key: started[0] }
  if (started.length === 0) return { reason: 'slot ' + slot.key + ' has no started task to report; start it first' }
  return { reason: 'slot ' + slot.key + ' has several started tasks; pass stepIndex to name the one you are reporting' }
}

export function reportTasks(operation, reports) {
  if (!Array.isArray(reports) || reports.length === 0) {
    throw new AgentSquadError('formation-gate', 'reports must list at least one finished task')
  }
  if (TERMINAL.has(operation.phase)) {
    throw new AgentSquadError('formation-gate', 'the formation operation is already ' + operation.phase)
  }
  const failures = []
  for (const report of reports) {
    const slot = operation.slots.find((candidate) => candidate.key === report.slotKey)
    if (slot === undefined) throw new AgentSquadError('formation-gate', 'unknown slotKey ' + String(report.slotKey))
    if (typeof report.ok !== 'boolean') throw new AgentSquadError('invalid-request', 'each report needs ok: true or false')
    const resolved = resolveReportKey(operation, slot, report)
    if (resolved.key === undefined) throw new AgentSquadError('formation-gate', resolved.reason)
    const summary = typeof report.summary === 'string' && report.summary.trim() !== '' ? report.summary.trim().slice(0, SUMMARY_MAX) : undefined
    operation.tasks[resolved.key] = report.ok
      ? { status: 'done', ...(summary === undefined ? {} : { summary }) }
      : { status: 'failed', ...(summary === undefined ? {} : { summary }) }
    operation.reports.push({
      slotKey: slot.key,
      stepIndex: resolved.key.startsWith('briefing:') ? -1 : Number(resolved.key.split(':')[0]),
      ok: report.ok,
      ...(summary === undefined ? {} : { summary }),
      at: Date.now(),
    })
    if (!report.ok) {
      operation.reworks[slot.key] = (operation.reworks[slot.key] ?? 0) + 1
      failures.push({ slotKey: slot.key, ok: false, ...(summary === undefined ? {} : { summary }) })
    }
  }
  if (operation.phase === 'battle') operation.currentStepIndex = computeCurrentStepIndex(operation, operation.currentStepIndex)
  const exhausted = operation.phase !== 'battle'
    ? []
    : (operation.steps[operation.currentStepIndex]?.tasks ?? [])
        .filter((spec) => statusOf(operation.tasks, stepKey(operation.currentStepIndex, spec.slotKey)) === 'failed' && (operation.reworks[spec.slotKey] ?? 0) > operation.maxRework)
        .map((spec) => spec.slotKey)
  return {
    failures,
    allStepsDone: operation.phase === 'battle' && operation.currentStepIndex >= operation.steps.length,
    needsUser: exhausted.length > 0,
    exhaustedSlots: exhausted,
  }
}

export function operationView(operation) {
  return {
    ...operation,
    reports: operation.reports.slice(-20),
    lessons: operation.lessons.slice(-10),
    debriefs: operation.debriefs.slice(-5),
    slots: operation.slots,
    steps: operation.steps,
  }
}

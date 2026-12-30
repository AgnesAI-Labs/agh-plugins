/** Formation step machine: briefing gate, slot claims, reports, rework accounting and phase transitions. */

export function briefingTaskKey(slotKey) {
  return `briefing:${slotKey}`
}

export function stepTaskKey(stepIndex, slotKey) {
  return `step:${stepIndex}:${slotKey}`
}

export function createSnapshot(initialPhase = 'briefing') {
  return {
    phase: initialPhase === 'battle' ? 'battle' : 'briefing',
    paused: false,
    pauseReason: null,
    currentStepIndex: 0,
    tasks: {},
    reworks: {},
    lessons: [],
    debriefs: [],
  }
}

export function isTerminal(phase) {
  return phase === 'won' || phase === 'lost' || phase === 'ended'
}

function taskStatus(state, key) {
  return state.tasks[key]?.status
}

/** Recent lessons land on the slot text so a retried task carries what the last attempt learned. */
export function lessonHint(lessons, limit = 2) {
  const recent = Array.isArray(lessons) ? lessons.slice(-limit) : []
  if (recent.length === 0) return ''
  return '\nRecent lessons: ' + recent.map((entry) => entry.text).join(' | ')
}

/** The tasks that may start right now, with everything a launcher needs. */
export function dispatchableTasks(state, plan, lessons = []) {
  if (state.paused || isTerminal(state.phase)) return []
  if (state.phase === 'briefing') {
    return plan.slots
      .filter((slot) => slot.role === 'scout')
      .filter((slot) => taskStatus(state, briefingTaskKey(slot.key)) !== 'started')
      .map((slot) => ({
        slotKey: slot.key,
        role: 'scout',
        key: briefingTaskKey(slot.key),
        target: slot.target,
        name: slot.name,
        what: (`Scout the codebase for the formation briefing and report findings without modifying files: ${plan.task ?? ''}`.trim() + lessonHint(lessons)).trim(),
      }))
  }
  const step = plan.steps[state.currentStepIndex]
  if (step === undefined) return []
  return step.tasks
    .filter((task) => taskStatus(state, stepTaskKey(step.index, task.slotKey)) !== 'started')
    .map((task) => {
      const slot = plan.slots.find((entry) => entry.key === task.slotKey)
      return {
        slotKey: task.slotKey,
        role: task.role,
        key: stepTaskKey(step.index, task.slotKey),
        stepIndex: step.index,
        target: task.target ?? slot?.target,
        name: slot?.name,
        ...(task.area === undefined ? {} : { area: task.area }),
        ...(slot?.harness === undefined ? {} : { harness: slot.harness }),
        what: (task.what + lessonHint(lessons)).trim(),
      }
    })
}

/** Atomically claim the slots a caller is about to launch. */
export function claimDispatch(state, plan, slotKeys) {
  if (!Array.isArray(slotKeys) || slotKeys.length === 0) return { error: 'formation-gate', reason: 'name at least one slotKey to dispatch' }
  if (new Set(slotKeys).size !== slotKeys.length) return { error: 'formation-gate', reason: 'slotKeys must not repeat within one dispatch claim' }
  if (isTerminal(state.phase)) return { error: 'formation-gate', reason: `the formation operation is already ${state.phase} and cannot dispatch more work` }
  if (state.paused) return { error: 'formation-paused', reason: `the operation is paused (${state.pauseReason ?? 'paused'}); resume it before dispatching` }
  const allowed = dispatchableTasks(state, plan)
  const tasks = { ...state.tasks }
  const claimed = []
  for (const slotKey of slotKeys) {
    const task = allowed.find((entry) => entry.slotKey === slotKey)
    if (task === undefined) {
      const reason = state.phase === 'briefing'
        ? `briefing awaits confirmation: only scout slots may start before the briefing is confirmed (slot ${slotKey})`
        : `slot ${slotKey} is not dispatchable in the current step`
      return { error: 'formation-gate', reason }
    }
    tasks[task.key] = { slotKey: task.slotKey, role: task.role, stepIndex: task.stepIndex ?? -1, status: 'started', startedAt: Date.now() }
    claimed.push({ slotKey: task.slotKey, key: task.key, target: task.target, name: task.name, role: task.role, what: task.what, ...(task.area === undefined ? {} : { area: task.area }), ...(task.harness === undefined ? {} : { harness: task.harness }) })
  }
  return { state: { ...state, tasks }, claimed }
}

/** Record finished slots; advance the step only when every task in it finished ok. */
export function reportTasks(state, plan, reports, maxRework = 3) {
  if (!Array.isArray(reports) || reports.length === 0) return { error: 'formation-gate', reason: 'reports must list at least one finished task' }
  if (isTerminal(state.phase)) return { error: 'formation-gate', reason: `the formation operation is already ${state.phase}` }
  const tasks = { ...state.tasks }
  const reworks = { ...state.reworks }
  const lessons = [...state.lessons]
  for (const report of reports) {
    const slotKey = String(report?.slotKey ?? '')
    const slot = plan.slots.find((entry) => entry.key === slotKey)
    if (slot === undefined) return { error: 'formation-gate', reason: `unknown slotKey ${slotKey}` }
    const explicitStep = Number.isInteger(report?.stepIndex) ? report.stepIndex : -1
    const startedWithSlot = Object.entries(tasks).find(([, entry]) => entry.slotKey === slotKey && entry.status === 'started')
    const key = explicitStep >= 0
      ? stepTaskKey(explicitStep, slotKey)
      : startedWithSlot !== undefined
        ? startedWithSlot[0]
        : briefingTaskKey(slotKey)
    const entry = tasks[key]
    if (entry === undefined || entry.status !== 'started') return { error: 'formation-gate', reason: `no started task matches slot ${slotKey}` }
    const ok = report?.ok === true
    tasks[key] = { ...entry, status: ok ? 'done' : 'failed', finishedAt: Date.now(), summary: typeof report?.summary === 'string' ? report.summary.slice(0, 4000) : '' }
    if (!ok) {
      reworks[slotKey] = (reworks[slotKey] ?? 0) + 1
      if (reworks[slotKey] > maxRework) {
        return { error: 'formation-gate', reason: `slot ${slotKey} exhausted its ${maxRework} reworks; the Lead must ask the user before handing it another attempt` }
      }
      if (typeof report?.summary === 'string' && report.summary.trim() !== '') lessons.push({ at: Date.now(), slotKey, text: report.summary.trim().slice(0, 1000) })
    }
  }
  let currentStepIndex = state.currentStepIndex
  if (state.phase === 'battle') {
    const step = plan.steps[currentStepIndex]
    if (step !== undefined) {
      const done = step.tasks.every((task) => tasks[stepTaskKey(step.index, task.slotKey)]?.status === 'done')
      if (done) currentStepIndex += 1
    }
  }
  return {
    state: { ...state, tasks, reworks, lessons, currentStepIndex },
    allStepsDone: state.phase === 'battle' && currentStepIndex >= plan.steps.length,
  }
}

export function applyBriefingGo(state) {
  if (state.phase !== 'briefing') return state
  return { ...state, phase: 'battle' }
}

export function applyPause(state, paused, reason = 'user') {
  if (isTerminal(state.phase)) return state
  return { ...state, paused, pauseReason: paused ? reason : null }
}

export function applyFinish(state, phase) {
  return { ...state, phase, paused: false, pauseReason: null }
}

/** A win needs every objective to exit 0; signoff alone only counts when no objective is set. */
export function evaluateObjectives(results, signoff) {
  if (!Array.isArray(results) || results.length === 0) return { won: signoff === true, reason: signoff === true ? 'signed off with no objectives' : 'no objectives were run' }
  const failed = results.filter((entry) => entry.exitCode !== 0)
  if (failed.length > 0) return { won: false, reason: `${failed.length} of ${results.length} objectives failed` }
  return { won: true, reason: `all ${results.length} objectives exited 0` }
}

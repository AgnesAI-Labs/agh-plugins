/** Formation presets, plan builder and step machine carried over from the upstream orchestrator. */
export const FORMATIONS = Object.freeze([
  { id: 'relay', label: 'Relay', defaultEngineerCount: 3, play: 'One engineer at a time; the reviewer checks before the next starts.' },
  { id: 'pincer', label: 'Pincer', defaultEngineerCount: 3, play: 'Partition by disjoint areas in parallel, with one whole review at the end.' },
  { id: 'race', label: 'Race', defaultEngineerCount: 3, play: 'The same task to parallel attempts, each in its own worktree; the reviewer picks the best.' },
  { id: 'cover', label: 'Cover', defaultEngineerCount: 1, play: 'One engineer step then one reviewer check; two steps are never unchecked.' },
])

export const FORMATION_IDS = FORMATIONS.map((entry) => entry.id)
export const FORMATION_MAX_CANDIDATES = 12
export const FORMATION_MAX_ENGINEERS = 8
export const FORMATION_GOAL_MAX_LENGTH = 4000
export const AREA_MAX_LENGTH = 200
export const DEFAULT_MAX_REWORK = 3
export const FORMATION_MAX_REWORK_LIMIT = 10
export const DEFAULT_TIMEOUT_MS = 120_000
export const MAX_TIMEOUT_MS = 600_000

export function formationPreset(id) {
  return FORMATIONS.find((entry) => entry.id === id)
}

function sameAgent(left, right) {
  if (left === undefined || right === undefined) return false
  if ((left.runtime ?? 'host') !== (right.runtime ?? 'host')) return false
  if (left.runtime === 'harness' || right.runtime === 'harness') return left.harness === right.harness
  if ((left.preset ?? '') !== (right.preset ?? '')) return false
  return (left.model ?? '') === (right.model ?? '')
}

function findCandidate(candidates, reference) {
  if (typeof reference !== 'string' || reference.trim() === '') return undefined
  const ref = reference.trim()
  const byTarget = candidates.find((candidate) => candidate.target === ref)
  if (byTarget !== undefined) return byTarget
  const byName = candidates.filter((candidate) => candidate.name === ref)
  return byName.length === 1 ? byName[0] : undefined
}

/** Areas must be distinct, free of `..` and of control characters, exactly like the source contract. */
export function cleanAreas(value) {
  if (value === undefined) return { value: undefined }
  if (!Array.isArray(value)) return { reason: 'areas must be an array of strings' }
  const out = []
  for (const raw of value) {
    if (typeof raw !== 'string' || raw.trim() === '' || raw.trim().length > AREA_MAX_LENGTH) {
      return { reason: `each area must be non-blank text of at most ${AREA_MAX_LENGTH} characters` }
    }
    const area = raw.trim()
    if (area.includes('\u0000') || area.includes('\r') || area.includes('\n')) return { reason: 'an area must not contain NUL or newline characters' }
    if (area.split(/[\\/]+/).some((segment) => segment === '..')) return { reason: 'an area must not contain .. segments' }
    out.push(area)
  }
  if (new Set(out).size !== out.length) return { reason: 'pincer areas must be distinct so each partition has one owner' }
  return { value: out }
}

export function cleanObjectives(value) {
  if (value === undefined) return { value: [] }
  if (!Array.isArray(value)) return { reason: 'objectives must be an array of command strings or { command, dir } objects' }
  if (value.length > 20) return { reason: 'a formation holds at most 20 objectives' }
  const out = []
  for (const raw of value) {
    if (typeof raw === 'string' && raw.trim() !== '') {
      out.push({ command: raw.trim() })
      continue
    }
    if (raw !== null && typeof raw === 'object' && typeof raw.command === 'string' && raw.command.trim() !== '') {
      if (raw.command.length > 4000) return { reason: 'an objective command must be at most 4000 characters' }
      const dir = typeof raw.dir === 'string' && raw.dir.trim() !== '' ? raw.dir.trim() : undefined
      out.push({ command: raw.command.trim(), ...(dir === undefined ? {} : { dir }) })
      continue
    }
    return { reason: 'every objective needs a non-blank command string' }
  }
  return { value: out }
}

function slotFromCandidate(key, role, candidate, label, area) {
  return {
    key,
    role,
    target: candidate.target,
    name: label ?? candidate.name,
    runtime: candidate.runtime ?? 'host',
    ...(candidate.harness === undefined ? {} : { harness: candidate.harness }),
    ...(candidate.preset === undefined ? {} : { preset: candidate.preset }),
    ...(candidate.model === undefined ? {} : { model: candidate.model }),
    ...(area === undefined ? {} : { area }),
  }
}

/** Build the slot table and the step list; every refusal returns `value.reason` instead of a half-plan. */
export function planFormation(input) {
  const preset = formationPreset(input.formation)
  if (preset === undefined) return { reason: `formation must be one of ${FORMATION_IDS.join(', ')}` }
  const task = typeof input.task === 'string' ? input.task.trim() : ''
  if (task === '' || task.length > FORMATION_GOAL_MAX_LENGTH) {
    return { reason: `formation task must be non-blank text of at most ${FORMATION_GOAL_MAX_LENGTH} characters` }
  }
  const candidates = Array.isArray(input.candidates) ? input.candidates : []
  if (candidates.length === 0 || candidates.length > FORMATION_MAX_CANDIDATES) {
    return { reason: `a formation needs between 1 and ${FORMATION_MAX_CANDIDATES} member or harness candidates` }
  }
  for (const candidate of candidates) {
    if (typeof candidate.target !== 'string' || candidate.target.trim() === '') return { reason: 'every candidate needs a non-blank target' }
  }

  const scoutCandidate = findCandidate(candidates, input.scoutTarget)
  if (input.scoutTarget !== undefined && scoutCandidate === undefined) return { reason: `scout target does not match a candidate: ${String(input.scoutTarget)}` }
  const explicitReviewer = findCandidate(candidates, input.reviewerTarget)
  if (input.reviewerTarget !== undefined && explicitReviewer === undefined) return { reason: `reviewer target does not match a candidate: ${String(input.reviewerTarget)}` }

  let chosenEngineers = []
  if (input.engineerTargets !== undefined) {
    if (!Array.isArray(input.engineerTargets) || input.engineerTargets.length === 0 || input.engineerTargets.length > FORMATION_MAX_ENGINEERS) {
      return { reason: `engineerTargets must hold between 1 and ${FORMATION_MAX_ENGINEERS} targets` }
    }
    for (const reference of input.engineerTargets) {
      const found = findCandidate(candidates, reference)
      if (found === undefined) return { reason: `engineer target does not match a candidate: ${String(reference)}` }
      chosenEngineers.push(found)
    }
  } else {
    const excluded = new Set()
    if (explicitReviewer !== undefined) excluded.add(explicitReviewer.target)
    if (scoutCandidate !== undefined) excluded.add(scoutCandidate.target)
    const pool = candidates.filter((candidate) => !excluded.has(candidate.target))
    if (pool.length === 0) return { reason: 'no engineer candidate remains after excluding the designated reviewer and scout' }
    let count
    if (input.engineerCount !== undefined) {
      if (!Number.isInteger(input.engineerCount) || input.engineerCount < 1 || input.engineerCount > FORMATION_MAX_ENGINEERS) {
        return { reason: `engineerCount must be a whole number between 1 and ${FORMATION_MAX_ENGINEERS}` }
      }
      count = input.engineerCount
    } else if (input.formation === 'pincer' && Array.isArray(input.areas)) {
      count = Math.min(input.areas.length, pool.length)
    } else {
      count = Math.min(preset.defaultEngineerCount, pool.length)
    }
    chosenEngineers = Array.from({ length: count }, (_, index) => pool[index % pool.length])
  }

  const firstEngineer = chosenEngineers[0]
  const usedTargets = new Set(chosenEngineers.map((candidate) => candidate.target))
  if (scoutCandidate !== undefined) usedTargets.add(scoutCandidate.target)
  const unusedPool = candidates.filter((candidate) => !usedTargets.has(candidate.target))

  let reviewerCandidate
  if (explicitReviewer !== undefined) reviewerCandidate = explicitReviewer
  else {
    const heteroUnused = unusedPool.find((candidate) => !sameAgent(candidate, firstEngineer))
    const heteroAny = candidates.find((candidate) => !sameAgent(candidate, firstEngineer))
    reviewerCandidate = heteroUnused ?? heteroAny ?? unusedPool[0] ?? firstEngineer
  }

  const areaList = cleanAreas(input.areas)
  if (areaList.reason !== undefined) return { reason: areaList.reason }
  let areas = areaList.value
  const objectives = cleanObjectives(input.objectives)
  if (objectives.reason !== undefined) return { reason: objectives.reason }
  if (areas === undefined && input.formation === 'pincer' && objectives.value.length > 0) {
    const fromObjectives = [...new Set(objectives.value.map((item) => item.dir).filter((dir) => typeof dir === 'string' && dir.trim() !== ''))]
    if (fromObjectives.length > 0) areas = fromObjectives
  }

  const slots = []
  if (scoutCandidate !== undefined) slots.push(slotFromCandidate('scout', 'scout', scoutCandidate))
  const nameCounts = new Map()
  const engineerSlots = chosenEngineers.map((candidate, index) => {
    const seen = (nameCounts.get(candidate.target) ?? 0) + 1
    nameCounts.set(candidate.target, seen)
    const label = seen === 1 ? candidate.name : `${candidate.name} #${seen}`
    const area = input.formation === 'pincer' ? (areas?.[index] ?? candidate.area) : candidate.area
    const slot = slotFromCandidate(`engineer-${index + 1}`, 'engineer', candidate, label, area)
    slots.push(slot)
    return slot
  })
  const reviewerSlot = slotFromCandidate('reviewer', 'reviewer', reviewerCandidate)
  slots.push(reviewerSlot)

  const steps = []
  const pushStep = (kind, title, parallel, tasks) => {
    steps.push({ index: steps.length, kind, title, parallel, tasks })
  }
  if (input.formation === 'pincer') {
    pushStep('work', 'Pincer parallel areas', true, engineerSlots.map((slot) => ({ slotKey: slot.key, role: 'engineer', what: task, ...(slot.area === undefined ? {} : { area: slot.area }) })))
    pushStep('review', 'Pincer whole review', false, [{ slotKey: reviewerSlot.key, role: 'reviewer', what: 'Review the combined result of every area against the task and objectives.' }])
  } else if (input.formation === 'race') {
    pushStep('work', 'Race independent attempts', true, engineerSlots.map((slot) => ({ slotKey: slot.key, role: 'engineer', what: task })))
    pushStep('review', 'Race comparison and winner selection', false, [{ slotKey: reviewerSlot.key, role: 'reviewer', what: 'Compare the attempts, run the objectives on the contender and pick the branch to land.' }])
  } else {
    for (const [index, slot] of engineerSlots.entries()) {
      const label = input.formation === 'relay' ? 'Relay handoff ' : 'Cover step '
      pushStep('work', `${label}${index + 1}: ${slot.name}`, false, [{ slotKey: slot.key, role: 'engineer', what: task }])
      pushStep('review', `Checked before next step after ${slot.name}`, false, [{ slotKey: reviewerSlot.key, role: 'reviewer', what: `Check the work from "${slot.name}" before the next engineer or step starts; report what passed and what must be reworked.` }])
    }
  }

  return {
    value: {
      formation: input.formation,
      play: preset.play,
      slots,
      steps,
      objectives: objectives.value,
      reviewerHeterogeneous: !sameAgent(reviewerCandidate, firstEngineer),
      reviewerSeparateMember: reviewerCandidate.target !== firstEngineer.target,
      scoutTarget: scoutCandidate?.target ?? null,
    },
  }
}

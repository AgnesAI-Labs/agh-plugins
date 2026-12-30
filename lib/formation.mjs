/** Formation presets carried over from the upstream squad orchestrator. */
export const FORMATIONS = Object.freeze([
  {
    id: 'relay',
    label: 'Relay',
    summary: 'one engineer at a time, with a reviewer check after every handoff',
  },
  {
    id: 'pincer',
    label: 'Pincer',
    summary: 'every engineer takes a distinct area in one parallel step, then one final review',
  },
  {
    id: 'race',
    label: 'Race',
    summary: 'every attempt runs the same task in parallel on its own branch, and the reviewer picks the winner',
  },
  {
    id: 'cover',
    label: 'Cover',
    summary: 'one engineer step and one reviewer check alternate, so two steps are never unchecked',
  },
])

export const FORMATION_IDS = FORMATIONS.map((entry) => entry.id)

function signature(candidate) {
  return [candidate.runtime ?? 'host', candidate.adapter ?? candidate.harness ?? '', candidate.preset ?? '', candidate.model ?? ''].join('|')
}

function differs(left, right) {
  if (left === undefined || right === undefined) return false
  const a = left
  const b = right
  if ((a.runtime ?? 'host') !== (b.runtime ?? 'host')) return true
  if (a.adapter !== undefined || b.adapter !== undefined) {
    if ((a.adapter ?? '') !== (b.adapter ?? '')) return true
  }
  if (a.runtime === 'harness' || b.runtime === 'harness') {
    if ((a.harness ?? '') !== (b.harness ?? '')) return true
  }
  if ((a.preset ?? '') !== (b.preset ?? '')) return true
  return (a.model ?? '') !== (b.model ?? '')
}

function sameMember(left, right) {
  return left !== undefined && right !== undefined && left.target === right.target
}

/**
 * Pick a reviewer whose agent differs from the first engineer, and say so honestly when it does not.
 * A sole read-only member is the reviewer by role: a member that may not write cannot engineer.
 */
export function chooseReviewer(candidates, reviewerTarget) {
  const explicitRef = typeof reviewerTarget === 'string' ? reviewerTarget.trim() : ''
  const explicit = explicitRef === ''
    ? undefined
    : candidates.find((candidate) => candidate.target === explicitRef || candidate.name === explicitRef)
  if (explicitRef !== '' && explicit === undefined) return { missing: explicitRef }
  const pick = (reviewer) => {
    const first = candidates.find((candidate) => !sameMember(candidate, reviewer))
    return { reviewer, heterogeneous: differs(reviewer, first), separate: first !== undefined }
  }
  if (explicit !== undefined) return pick(explicit)
  const readOnly = candidates.filter((candidate) => (candidate.permission ?? '') === 'read-only')
  if (readOnly.length === 1 && candidates.length > 1) return pick(readOnly[0])
  const first = candidates[0]
  const distinct = candidates.find((candidate) => !sameMember(candidate, first) && differs(candidate, first))
  if (distinct !== undefined) return pick(distinct)
  const separate = candidates.find((candidate) => !sameMember(candidate, first))
  if (separate !== undefined) return pick(separate)
  return { reviewer: first, heterogeneous: false, separate: false }
}

function slotOf(candidate, index, extra = {}) {
  return {
    slotKey: `e${index + 1}`,
    target: candidate.target,
    name: candidate.name,
    runtime: candidate.runtime ?? 'host',
    ...(candidate.harness === undefined ? {} : { harness: candidate.harness }),
    ...(candidate.preset === undefined ? {} : { preset: candidate.preset }),
    ...(candidate.model === undefined ? {} : { model: candidate.model }),
    ...extra,
  }
}

function areasFor(engineers, areas) {
  if (Array.isArray(areas) && areas.length >= engineers.length) return areas.slice(0, engineers.length)
  const dirs = []
  for (const engineer of engineers) {
    const match = /(?:^|\s)(?:dir|area)=([^\s]+)/i.exec(engineer.brief ?? '')
    dirs.push(match === null ? undefined : match[1])
  }
  if (dirs.every((dir) => dir !== undefined) && new Set(dirs).size === dirs.length) return dirs
  return undefined
}

/**
 * Build a deterministic step plan. Nothing is launched here: the plan is the contract a Lead
 * follows, and every step names the exact member it starts.
 */
export function planFormation({ id, formation, task, candidates, reviewerTarget, engineerTargets, engineerCount, scoutTarget, areas, maxRework, timeoutMs, operationId }) {
  const preset = FORMATIONS.find((entry) => entry.id === formation)
  if (preset === undefined) {
    throw new Error(`unknown formation "${formation}"; use one of ${FORMATION_IDS.join(', ')}`)
  }
  if (candidates.length === 0) throw new Error('a formation needs at least one candidate member')
  const picked = chooseReviewer(candidates, reviewerTarget)
  if (picked.missing !== undefined) {
    throw new Error(`reviewerTarget "${picked.missing}" matches no candidate or enabled harness profile`)
  }
  const reviewer = picked.reviewer
  const engineers = candidates.filter((candidate) => !sameMember(candidate, reviewer))
  let pool = engineers.length === 0 ? [reviewer] : engineers
  if (Array.isArray(engineerTargets) && engineerTargets.length > 0) {
    const pickedEngineers = engineerTargets.map((reference) => candidates.find((candidate) => candidate.target === reference || candidate.name === reference))
    const missing = engineerTargets.filter((_, index) => pickedEngineers[index] === undefined)
    if (missing.length > 0) throw new Error(`engineerTargets ${missing.join(', ')} match no candidate`)
    pool = pickedEngineers
  }
  if (Number.isInteger(engineerCount) && engineerCount > 0) pool = pool.slice(0, engineerCount)
  if (pool.length === 0) throw new Error('engineerCount/engineerTargets leave no engineer')
  const steps = []
  if (typeof scoutTarget === 'string' && scoutTarget.trim() !== '') {
    const scout = candidates.find((candidate) => candidate.target === scoutTarget.trim() || candidate.name === scoutTarget.trim())
    if (scout === undefined) throw new Error(`scoutTarget "${scoutTarget}" matches no candidate`)
    steps.push({
      step: 1,
      action: 'scout',
      gate: 'scout',
      slots: [{ slotKey: 'scout', target: scout.target, name: scout.name, runtime: scout.runtime ?? 'host' }],
      instruction: 'Scout the ground and report before any engineer starts; only scout slots may be claimed during briefing.',
    })
  }
  const pushReview = (afterStep, extra = {}) => {
    steps.push({
      step: steps.length + 1,
      action: 'review',
      gate: 'review',
      slots: [{
        slotKey: 'review',
        target: reviewer.target,
        name: reviewer.name,
        runtime: reviewer.runtime ?? 'host',
        ...(reviewer.harness === undefined ? {} : { harness: reviewer.harness }),
      }],
      instruction: `Review the work of step ${afterStep} against the task and say plainly what passed and what did not.`,
      ...extra,
    })
  }

  if (preset.id === 'relay') {
    pool.forEach((engineer, index) => {
      steps.push({
        step: steps.length + 1,
        action: 'engineer',
        gate: 'start',
        slots: [slotOf(engineer, index)],
        instruction: `Hand the task to ${engineer.name}, then collect the result before the next handoff.`,
      })
      pushReview(steps.length)
    })
  } else if (preset.id === 'race') {
    steps.push({
      step: 1,
      action: 'engineer',
      gate: 'start',
      parallel: true,
      slots: pool.map((engineer, index) => slotOf(engineer, index, {
        branch: `formation/${operationId ?? 'op'}/e${index + 1}`,
        instruction: 'Work the same task on your own branch; do not merge it yourself.',
      })),
      instruction: 'Every attempt works the same task on its own branch, so the reviewer can compare results.',
    })
    pushReview(1, { compareBranches: true })
  } else if (preset.id === 'pincer') {
    const assignedAreas = areasFor(pool, Array.isArray(areas) ? areas : undefined)
    if (assignedAreas === undefined && pool.length > 1) {
      throw new Error('pincer needs one distinct area per engineer: pass areas, or dir=/area= in each brief')
    }
    steps.push({
      step: 1,
      action: 'engineer',
      gate: 'start',
      parallel: true,
      slots: pool.map((engineer, index) => slotOf(engineer, index, assignedAreas === undefined ? {} : { area: assignedAreas[index] })),
      instruction: 'Each engineer works only its own area in this one parallel step.',
    })
    pushReview(1)
  } else {
    let index = 0
    while (index < pool.length || steps.length === 0) {
      const engineer = pool[index % pool.length]
      steps.push({
        step: steps.length + 1,
        action: 'engineer',
        gate: 'start',
        slots: [slotOf(engineer, index % pool.length)],
        instruction: `Hand one increment to ${engineer.name}, then let the reviewer check it before the next increment.`,
      })
      pushReview(steps.length)
      index += 1
    }
  }

  return {
    operationId: operationId ?? null,
    formation: preset.id,
    formationLabel: preset.label,
    task,
    steps,
    engineerCount: pool.length,
    reviewer: { target: reviewer.target, name: reviewer.name, runtime: reviewer.runtime ?? 'host' },
    reviewerHeterogeneous: picked.heterogeneous,
    maxRework: Number.isInteger(maxRework) && maxRework >= 0 ? maxRework : 2,
    timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 120000,
    reviewerSeparateMember: picked.separate,
    notes: [
      'This plan launches nothing by itself: start each slot with the harness subagent tool and pass the member brief verbatim as the opening of its prompt.',
      ...(picked.heterogeneous
        ? []
        : ['No reviewer with a different agent was available, so the same agent reviews its own work.']),
      ...(picked.separate ? [] : ['The reviewer is the only candidate, so it reviews its own work.']),
    ],
    candidateSignatures: candidates.map((candidate) => ({ target: candidate.target, signature: signature(candidate) })),
  }
}

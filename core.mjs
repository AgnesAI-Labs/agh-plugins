// Squad definitions and formation planning for agent teams.
//
// Everything here is plain in-process logic: squads and formation operations live in the
// plugin's private state directory, so no Host session gateway, subagent runtime or HTTP
// route is required. The two prompt composers turn a stored definition into the exact
// text a lead or teammate needs, which keeps the member-brief contract usable on a Host
// that only offers tools.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const Kind = Symbol.for('TypeBox.Kind')

/** TypeBox-tagged JSON Schema, written by hand so the package needs no dependency. */
export function field(type, extra = {}) {
  return { [Kind]: type[0].toUpperCase() + type.slice(1), type, ...extra }
}

export function object(properties, required = []) {
  return { [Kind]: 'Object', type: 'object', properties, required, additionalProperties: false }
}

export const stringField = (extra = {}) => field('string', extra)
export const PERMISSIONS = ['read-only', 'workspace-write', 'danger-full-access']
export const RUNTIMES = ['session', 'external-cli']
export const NAME_MAX = 120
export const DESCRIPTION_MAX = 2000
export const BRIEF_MAX = 4000
export const PIN_MAX = 200
export const ID_MAX = 128
export const GOAL_MAX = 4000
export const SQUAD_FILE = 'squads.json'
export const FORMATION_FILE = 'formations.json'
export const LEDGER_LIMIT = 200

export class AgentSquadError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

export function now() {
  return Date.now()
}

export function newId(prefix) {
  return prefix + '_' + crypto.randomBytes(8).toString('hex')
}

/** Plugin-private directory; absent on a Host without the self facet or during a bare probe. */
export function stateRoot(ctx) {
  const dir = ctx?.self?.info?.stateDir
  return typeof dir === 'string' && dir.length > 0 ? dir : null
}

export const memoryState = new Map()

export function readJson(file, fallback) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch (error) {
    if (error && error.code === 'ENOENT') return fallback
    if (error instanceof AgentSquadError) throw error
    throw new AgentSquadError('ledger-corrupt', 'the squad ledger could not be read as JSON')
  }
}

export function writeJson(file, value) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = file + '.' + crypto.randomBytes(4).toString('hex') + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

/** One ledger read/write pair, backed by the private directory or by process memory. */
export function store(ctx, name) {
  const root = stateRoot(ctx)
  if (root === null) {
    const key = name
    return {
      read() {
        const value = memoryState.get(key)
        return value === undefined ? {} : JSON.parse(JSON.stringify(value))
      },
      write(value) {
        memoryState.set(key, JSON.parse(JSON.stringify(value)))
      },
    }
  }
  const file = path.join(root, name)
  return {
    read() {
      return readJson(file, {})
    },
    write(value) {
      try {
        writeJson(file, value)
      } catch (error) {
        if (error instanceof AgentSquadError) throw error
        throw new AgentSquadError('ledger-write-failed', 'the squad ledger could not be written: ' + String(error?.code || 'unknown error'))
      }
    },
  }
}

export function loadSquads(ctx) {
  const ledger = store(ctx, SQUAD_FILE).read()
  return {
    schemaVersion: 1,
    squads: Array.isArray(ledger.squads) ? ledger.squads : [],
    runs: Array.isArray(ledger.runs) ? ledger.runs.slice(0, LEDGER_LIMIT) : [],
  }
}

export function saveSquads(ctx, ledger) {
  store(ctx, SQUAD_FILE).write({
    schemaVersion: 1,
    squads: ledger.squads,
    runs: ledger.runs.slice(0, LEDGER_LIMIT),
  })
}

export function loadFormations(ctx) {
  const ledger = store(ctx, FORMATION_FILE).read()
  return { schemaVersion: 1, operations: Array.isArray(ledger.operations) ? ledger.operations : [] }
}

export function saveFormations(ctx, ledger) {
  store(ctx, FORMATION_FILE).write({ schemaVersion: 1, operations: ledger.operations.slice(-LEDGER_LIMIT) })
}

export function text(value, label, max, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new AgentSquadError('invalid-request', 'the ' + label + ' is required')
    return undefined
  }
  if (typeof value !== 'string') throw new AgentSquadError('invalid-request', 'the ' + label + ' must be text')
  const trimmed = value.trim()
  if (trimmed === '') {
    if (required) throw new AgentSquadError('invalid-request', 'the ' + label + ' must not be blank')
    return undefined
  }
  if (trimmed.length > max) {
    throw new AgentSquadError('invalid-request', 'the ' + label + ' is ' + trimmed.length + ' characters and the cap is ' + max)
  }
  return trimmed
}

export function permission(value, label = 'permission') {
  const trimmed = text(value, label, PIN_MAX)
  if (trimmed === undefined) return undefined
  if (!PERMISSIONS.includes(trimmed)) {
    throw new AgentSquadError('invalid-request', 'the ' + label + ' must be one of ' + PERMISSIONS.join(', '))
  }
  return trimmed
}

export function harnessId(value) {
  const trimmed = text(value, 'harness', 48)
  if (trimmed === undefined) return undefined
  if (!/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(trimmed)) {
    throw new AgentSquadError('invalid-request', 'the harness must be a lowercase profile id of at most 48 characters')
  }
  return trimmed
}

export function findSquad(ledger, ref) {
  if (typeof ref !== 'string' || ref.trim() === '') {
    throw new AgentSquadError('invalid-request', 'the squadId is required')
  }
  const needle = ref.trim()
  const squad = ledger.squads.find((candidate) => candidate.id === needle || candidate.name === needle)
  if (squad === undefined) throw new AgentSquadError('team-not-found', 'no squad matches "' + needle + '"')
  return squad
}

export function findMember(squad, ref) {
  if (typeof ref !== 'string' || ref.trim() === '') {
    throw new AgentSquadError('invalid-request', 'the memberId is required')
  }
  const needle = ref.trim()
  const member = squad.members.find((candidate) => candidate.id === needle || candidate.name === needle)
  if (member === undefined) throw new AgentSquadError('member-not-found', 'no member matches "' + needle + '" in squad "' + squad.name + '"')
  return member
}

export function duplicateName(squad, name, exceptId) {
  return squad.members.some((member) => member.id !== exceptId && member.name.toLowerCase() === name.toLowerCase())
}

/** A partial merge: an omitted field keeps the stored value, an empty string clears it. */
function mergedText(value, current, label, max) {
  if (value === undefined) return current
  return text(value, label, max)
}

function mergedHarness(value, current) {
  if (value === undefined) return current
  return harnessId(value)
}

/** A harness member runs a CLI instead of a session, so it binds no preset and no permission. */
export function memberDraft(input, existing) {
  const name = input.name === undefined && existing !== undefined ? existing.name : text(input.name, 'name', NAME_MAX, { required: existing === undefined })
  if (name === undefined || name === '') throw new AgentSquadError('invalid-request', 'the name must not be blank')
  const harness = mergedHarness(input.harness, existing === undefined ? undefined : existing.harness)
  const preset = mergedText(input.preset, existing === undefined ? undefined : existing.preset, 'preset', PIN_MAX)
  const perm = input.permission === undefined
    ? (existing === undefined ? undefined : existing.permission)
    : permission(input.permission)
  if (harness !== undefined && (preset !== undefined || perm !== undefined)) {
    throw new AgentSquadError('invalid-request', 'a harness member binds no session preset or permission; clear preset and permission with empty strings before binding a harness, and clear harness before pinning them')
  }
  return {
    name,
    ...(harness === undefined ? {} : { harness }),
    ...(preset === undefined ? {} : { preset }),
    ...(perm === undefined ? {} : { permission: perm }),
  }
}

export function applyOptional(target, input, mapping) {
  for (const [key, build] of Object.entries(mapping)) {
    if (input[key] === undefined) continue
    const value = build(input[key])
    if (value === undefined) delete target[key]
    else target[key] = value
  }
}

export function summarize(squad) {
  return {
    id: squad.id,
    name: squad.name,
    description: squad.description,
    lead: squad.leadPreset === undefined ? (squad.leadHarness === undefined ? 'deployment default' : 'harness:' + squad.leadHarness) : squad.leadPreset,
    members: squad.members.map((member) => ({
      id: member.id,
      name: member.name,
      runtime: member.harness === undefined ? 'session' : 'external-cli',
      ...(member.harness === undefined ? { preset: member.preset, permission: member.permission, model: member.model } : { harness: member.harness, model: member.model }),
    })),
    updatedAt: squad.updatedAt,
  }
}

export function stamp(squad) {
  squad.order = squad.members.length
  squad.updatedAt = now()
  return squad
}

// ---------------------------------------------------------------- prompt text

export function rosterLine(member, index) {
  const runtime = member.harness === undefined ? 'session' : 'external CLI ' + member.harness
  const pins = member.harness === undefined
    ? ['preset ' + (member.preset ?? 'deployment default'), 'permission ' + (member.permission ?? 'inherited from the lead'), 'model ' + (member.model ?? 'deployment default')]
    : ['model ' + (member.model ?? 'harness default')]
  const effort = member.reasoningEffort === undefined ? '' : ' | effort ' + member.reasoningEffort
  return (index + 1) + '. ' + member.name + ' | ' + runtime + ' | ' + pins.join(' | ') + effort + '\n   brief: ' + (member.brief ?? '(none)')
}

export function leadBrief(squad, goal, teamMode) {
  const lead = squad.leadHarness === undefined
    ? 'lead preset ' + (squad.leadPreset ?? 'deployment default')
    : 'external CLI lead ' + squad.leadHarness
  const lines = [
    'Squad: ' + squad.name + (squad.description === undefined ? '' : ' — ' + squad.description),
    'Lead: ' + lead,
    'Goal: ' + (goal ?? '(none stated; keep the squad on the shared task board)'),
    'Members and full briefs:',
    ...squad.members.map(rosterLine),
    'Delegation contract: one shared task per work item, blockedBy for dependencies, each teammate claims and finishes its own task.',
    'Start a member with its brief verbatim, then the concrete task, so the preset and pins apply to that teammate.',
    'A member brief stays in that teammate prompt on follow-up turns; edits reach the next turn.',
    teamMode
      ? 'Team mode is on: the shared board is reachable from the first turn.'
      : 'Team mode is reported off by this Host: coordinate with messages instead of the board.',
  ]
  if (squad.members.length === 0) lines.splice(4, 0, '(this squad has no members yet)')
  return lines.join('\n')
}

export function memberPrompt(squad, member, task) {
  const section = [
    'You are ' + member.name + ', a member of the squad "' + squad.name + '".',
    member.brief === undefined ? '' : 'Brief: ' + member.brief,
    member.harness === undefined
      ? 'Preset: ' + (member.preset ?? 'deployment default') + ' | permission: ' + (member.permission ?? 'inherited') + ' | model: ' + (member.model ?? 'deployment default')
      : 'External CLI: ' + member.harness + ' | model: ' + (member.model ?? 'harness default'),
    'Report what you ran, what it showed, and what you did not verify.',
  ].filter((line) => line !== '')
  const opening = [member.brief ?? '', task ?? 'Take the next unchecked task from the shared board.'].filter((part) => part.trim() !== '')
  return { section: section.join('\n'), opening: opening.join('\n\n') }
}

// ---------------------------------------------------------------- formations

export const FORMATIONS = [
  { preset: 'relay', label: 'Relay', rhythm: 'one engineer at a time', gate: 'a reviewer checks each handoff before the next engineer starts', play: 'Relay: one engineer at a time. Each starts when the one before has finished and been checked; hand the next one what the last one left.', parallel: false, worktrees: false, stepReview: true, defaultEngineerCount: 3 },
  { preset: 'pincer', label: 'Pincer', rhythm: 'engineers work distinct areas in one parallel step', gate: 'one final review covers every area', play: 'Pincer: split the task by area and start every engineer at once, each on its own area. When they are all done, the reviewer checks the whole.', parallel: true, worktrees: false, stepReview: true, defaultEngineerCount: 3 },
  { preset: 'race', label: 'Race', rhythm: 'the same task is attempted in parallel branches', gate: 'the reviewer compares attempts and picks one winner', play: 'Race: give every engineer the same task at once, each in its own worktree. When they are done, the reviewer compares the attempts and you keep the best one.', parallel: true, worktrees: true, stepReview: true, defaultEngineerCount: 3 },
  { preset: 'cover', label: 'Cover', rhythm: 'engineer and reviewer alternate', gate: 'two steps never pass unchecked', play: 'Cover: the engineer does one step, the reviewer checks it, then the next step. Never two steps unchecked.', parallel: false, worktrees: false, stepReview: true, defaultEngineerCount: 1 },
]

export function preset(name) {
  const found = FORMATIONS.find((entry) => entry.preset === name)
  if (found === undefined) throw new AgentSquadError('invalid-request', 'the formation must be one of ' + FORMATIONS.map((entry) => entry.preset).join(', '))
  return found
}

export function candidatesFromSquad(squad) {
  return squad.members.map((member) => ({
    target: member.harness === undefined ? member.name : 'harness:' + member.harness,
    name: member.name,
    runtime: member.harness === undefined ? 'session' : 'external-cli',
    ...(member.harness === undefined ? { preset: member.preset } : { harness: member.harness }),
    ...(member.model === undefined ? {} : { model: member.model }),
    ...(member.brief === undefined ? {} : { brief: member.brief }),
  }))
}

export function normalizeCandidates(input) {
  if (input === undefined) return []
  if (!Array.isArray(input) || input.length === 0) throw new AgentSquadError('invalid-request', 'candidates must be a non-empty array')
  if (input.length > 16) throw new AgentSquadError('invalid-request', 'a formation takes at most 16 candidates')
  return input.map((raw, index) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new AgentSquadError('invalid-request', 'candidate ' + (index + 1) + ' must be an object')
    }
    const name = text(raw.name, 'candidate name', NAME_MAX, { required: true })
    const harness = harnessId(raw.harness)
    return {
      target: text(raw.target, 'candidate target', 160) ?? (harness === undefined ? name : 'harness:' + harness),
      name,
      runtime: harness === undefined ? 'session' : 'external-cli',
      ...(harness === undefined ? { preset: text(raw.preset, 'candidate preset', PIN_MAX) } : { harness }),
      ...(text(raw.model, 'candidate model', PIN_MAX) === undefined ? {} : { model: text(raw.model, 'candidate model', PIN_MAX) }),
      ...(text(raw.brief, 'candidate brief', BRIEF_MAX) === undefined ? {} : { brief: text(raw.brief, 'candidate brief', BRIEF_MAX) }),
    }
  })
}

export function agentKind(candidate) {
  if (candidate.harness !== undefined) return 'harness:' + candidate.harness
  return 'session:' + (candidate.preset ?? '-') + '/' + (candidate.model ?? '-')
}

export function pickReviewer(candidates, explicit) {
  if (explicit !== undefined) {
    const target = text(explicit, 'reviewerTarget', 160, { required: true })
    const match = candidates.find((candidate) => candidate.target === target || candidate.name === target)
    if (match === undefined) throw new AgentSquadError('invalid-request', 'reviewerTarget "' + target + '" is not one of the candidates')
    return { reviewer: match, heterogeneous: candidates.some((candidate) => agentKind(candidate) !== agentKind(match)) }
  }
  const firstKind = agentKind(candidates[0])
  const distinct = candidates.find((candidate) => agentKind(candidate) !== firstKind)
  if (distinct !== undefined) return { reviewer: distinct, heterogeneous: true }
  return { reviewer: candidates[0], heterogeneous: candidates.length > 1 ? false : false }
}

export function slot(candidate, extra = {}) {
  return {
    slotKey: candidate.name,
    target: candidate.target,
    runtime: candidate.runtime,
    ...(candidate.harness === undefined ? { preset: candidate.preset } : { harness: candidate.harness }),
    state: 'open',
    ...extra,
  }
}

export function planSteps(kind, operationsRunId, candidates, reviewer) {
  const engineers = candidates.filter((candidate) => candidate !== reviewer || candidates.length === 1)
  const reviewStep = (index) => ({
    kind: 'review',
    step: index,
    target: reviewer.target,
    reviewOf: index - 1,
    state: 'pending',
  })
  const steps = []
  if (kind === 'relay') {
    for (const candidate of engineers) {
      steps.push({ kind: 'engineer', step: steps.length + 1, slots: [slot(candidate)], state: 'pending' })
      steps.push(reviewStep(steps.length + 1))
    }
    return steps
  }
  if (kind === 'pincer') {
    steps.push({ kind: 'engineer', step: 1, parallel: true, slots: engineers.map((candidate) => slot(candidate, { area: candidate.name })), state: 'pending' })
    steps.push(reviewStep(2))
    return steps
  }
  if (kind === 'race') {
    steps.push({
      kind: 'engineer',
      step: 1,
      parallel: true,
      slots: engineers.map((candidate) => slot(candidate, { branch: 'formation/' + operationsRunId + '/' + candidate.name })),
      state: 'pending',
    })
    steps.push(reviewStep(2))
    return steps
  }
  let index = 1
  for (const candidate of engineers) {
    steps.push({ kind: 'engineer', step: index++, slots: [slot(candidate)], state: 'pending' })
    steps.push(reviewStep(index++))
  }
  return steps
}

export function findOperation(ledger, ref) {
  const needle = text(ref, 'operationId', ID_MAX, { required: true })
  const operation = ledger.operations.find((candidate) => candidate.id === needle)
  if (operation === undefined) throw new AgentSquadError('formation-not-found', 'no formation operation matches "' + needle + '"')
  return operation
}

// ---------------------------------------------------------------- result helpers

export function meta({ reads = true, destructive = false, openWorld = false, approval = 'never' } = {}) {
  return {
    isReadOnly: reads,
    isDestructive: destructive,
    isConcurrencySafe: reads,
    isOpenWorld: openWorld,
    replay: reads ? 'safe' : 'never',
    requiresApproval: approval,
    deferLoading: false,
  }
}

export function ok(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structured: value }
}

export function fail(code, message) {
  const value = { ok: false, code, error: message }
  return { content: [{ type: 'text', text: JSON.stringify(value) }], isError: true }
}

/** Every tool answers with text: a named refusal for a rejected request, never a throw. */
export function guard(run) {
  return async (args, ctx) => {
    try {
      return await run(args ?? {}, ctx)
    } catch (error) {
      if (error instanceof AgentSquadError) return fail(error.code, error.message)
      if (typeof error?.code === 'string' && typeof error?.message === 'string') return fail(error.code, error.message)
      return fail('internal-error', 'the request could not be completed: ' + String(error?.message ?? error))
    }
  }
}

/** Register one owned tool per definition through the declared tools port. */
export function registerTools(ctx, tools) {
  for (const tool of tools) ctx.tools.register(tool)
}

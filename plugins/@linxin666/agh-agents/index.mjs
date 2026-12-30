/* Agent squads for Agnes Harness.
 *
 * Upstream this package was a host-side orchestrator for a browser GUI: it owned a squad
 * ledger, HTTP routes, a Lead roster system-prompt context, a member-brief seam, a React
 * panel, external CLI harness adapters and four formation gates.
 *
 * An AGH plugin has tools, skills and a bundled directory only. This conversion keeps the
 * part that is protocol rather than chrome:
 *
 *   - the squad ledger (squads, members, briefs, pins) written atomically under the harness home;
 *   - the definition tools: catalog, list, read, create, update, delete and the three member edits;
 *   - roster composition, so a Lead receives one row per member with the brief in full;
 *   - member startup text, so a delegated teammate opens with its brief verbatim;
 *   - the four formation presets as deterministic plans, including the heterogeneous reviewer rule.
 *
 * A harness profile is executed for real, one-shot, by lib/exec.mjs. A host session cannot be
 * started by this plugin API, so a host member, host Lead or host delegation records its launch
 * contract and is settled with `squads_settle_run` once the caller reports the outcome.
 */

import fs from 'node:fs'
import { ledgerPath, ledgerStatus, nextId, readLedger, writeLedger } from './lib/ledger.mjs'
import {
  LIMITS,
  PERMISSION_HINTS,
  SquadError,
  applyMemberEdit,
  applySquadEdit,
  createMember,
  createSquad,
  findMember,
  findSquad,
  memberBriefPrompt,
  memberHandle,
  requireName,
  optionalText,
  rosterText,
  runtimeOf,
  sortSquads,
  squadSummary,
} from './lib/squads.mjs'
import {
  DEFAULT_MAX_REWORK,
  DEFAULT_TIMEOUT_MS,
  FORMATIONS,
  FORMATION_IDS,
  FORMATION_MAX_REWORK_LIMIT,
  MAX_TIMEOUT_MS,
  planFormation,
} from './lib/formation.mjs'
import {
  applyBriefingGo,
  applyFinish,
  applyPause,
  claimDispatch,
  createSnapshot,
  dispatchableTasks,
  evaluateObjectives,
  isTerminal,
  reportTasks,
} from './lib/machine.mjs'
import { runObjectives } from './lib/objectives.mjs'
import { runHarnessProfile } from './lib/exec.mjs'
import {
  HARNESS_ADAPTERS,
  HARNESS_PERMISSIONS,
  HarnessError,
  MAX_PROFILES,
  normalizeProfile,
  requireEnabledHarness,
  resolveProfile,
} from './lib/harness.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const str = (description, extra = {}) => ({ [Kind]: 'String', type: 'string', description, ...extra })
const optStr = (description, extra = {}) => ({ ...str(description, extra), [Optional]: 'Optional' })
const nullableStr = (description) => ({ ...str(`${description} Pass null to clear it.`), [Optional]: 'Optional', anyOf: [{ [Kind]: 'String', type: 'string' }, { [Kind]: 'Literal', type: 'null', const: null }] })
const bool = (description) => ({ [Kind]: 'Boolean', type: 'boolean', description })
const optBool = (description) => ({ ...bool(description), [Optional]: 'Optional' })
const enumeration = (values, description) => ({
  [Kind]: 'Union',
  description,
  anyOf: values.map((value) => ({ [Kind]: 'Literal', type: 'string', const: value })),
})
const object = (properties) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required: Object.keys(properties).filter((key) => properties[key][Optional] === undefined),
  additionalProperties: false,
})
const array = (items, description) => ({ [Kind]: 'Array', type: 'array', description, items })

const READ_META = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }
const WRITE_META = { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false }
const DESTRUCTIVE_META = { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: false }

const text = (value) => ({ content: [{ type: 'text', text: String(value) }] })
const json = (value) => text(JSON.stringify(value, null, 2))
const fail = (value) => ({ content: [{ type: 'text', text: String(value) }], isError: true })

function describeError(error) {
  if (error instanceof SquadError) return `${error.code}: ${error.message}`
  return error instanceof Error ? error.message : String(error)
}

/** Every tool funnels through here, so no failure escapes as an uncaught throw. */
function guarded(label, inner) {
  return async (args, ctx) => {
    try {
      return await inner(args ?? {}, ctx)
    } catch (error) {
      return fail(`${label} refused: ${describeError(error)}`)
    }
  }
}

const EMPTY = object({})

function currentState() {
  const ledger = readLedger()
  return { ledger, squads: sortSquads(ledger.squads) }
}

function persist(ledger) {
  const file = writeLedger(ledger)
  return file
}

function pickText(source, key, limit) {
  return optionalText(source[key], key, limit)
}

function memberDraft(input) {
  return {
    name: input.name,
    runtime: input.runtime,
    harness: input.harness,
    preset: input.preset,
    permission: input.permission,
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    brief: input.brief,
  }
}

const catalogTool = {
  name: 'squads_catalog',
  description:
    'Read the squad catalog this deployment offers: the ledger location, the permission names worth pinning, the four formation presets and the size limits. Read-only and offline.',
  parameters: EMPTY,
  meta: READ_META,
  execute: guarded('squads_catalog', async () => {
    const status = ledgerStatus()
    let counts = { squads: 0, members: 0, operations: 0 }
    let harnessCount = 0
    let readable = true
    try {
      const ledger = readLedger()
      counts = {
        squads: ledger.squads.length,
        members: ledger.squads.reduce((total, squad) => total + (Array.isArray(squad.members) ? squad.members.length : 0), 0),
        operations: ledger.operations.length,
      }
      harnessCount = harnessProfilesOf(ledger).length
    } catch {
      readable = false
    }
    return json({
      ledger: { ...status, readable, ...counts, harnessProfiles: harnessCount },
      permissions: PERMISSION_HINTS,
      harnessPermissions: HARNESS_PERMISSIONS,
      adapters: HARNESS_ADAPTERS,
      formations: FORMATIONS.map((entry) => ({
        id: entry.id,
        label: entry.label,
        defaultEngineerCount: entry.defaultEngineerCount,
        play: entry.play,
      })),
      harnessProfiles: harnessProfilesOf(ledgerSnapshot()).map((profile) => ({
        id: profile.id,
        name: profile.name,
        adapter: profile.adapter,
        transport: profile.transport,
        enabled: profile.enabled,
      })),
      limits: LIMITS,
      runtime: {
        sessionLauncher: false,
        note: 'This plugin API serves tools and skills only. It records squads and composes delegation text; the harness subagent tools start the members.',
      },
    })
  }),
}

const listTool = {
  name: 'squads_list',
  description:
    'List every squad with its member count and a compact roster: one row per member with the delegation target, runtime, preset or harness, permission, model and brief length. Read-only.',
  parameters: EMPTY,
  meta: READ_META,
  execute: guarded('squads_list', async () => {
    const { squads } = currentState()
    return json({
      count: squads.length,
      squads: squads.map((squad) => squadSummary(squad, squads)),
    })
  }),
}

const readTool = {
  name: 'squads_read',
  description: 'Read one complete squad definition, member briefs and timestamps included. Accepts a squad id or a unique squad name. Read-only.',
  parameters: object({ squadId: str('Squad id, or a name no other squad uses.') }),
  meta: READ_META,
  execute: guarded('squads_read', async (args) => {
    const { squads } = currentState()
    const squad = findSquad(squads, args.squadId)
    return json({
      squad: {
        ...squadSummary(squad, squads),
        createdAt: squad.createdAt,
        members: squad.members.map((member) => ({
          id: member.id,
          name: member.name,
          target: memberHandle(squad, member, squads),
          runtime: runtimeOf(member),
          preset: member.preset ?? null,
          harness: member.harness ?? null,
          permission: member.permission ?? null,
          model: member.model ?? null,
          reasoningEffort: member.reasoningEffort ?? null,
          brief: member.brief ?? '',
          createdAt: member.createdAt,
          updatedAt: member.updatedAt,
        })),
      },
    })
  }),
}

const createTool = {
  name: 'squads_create',
  description:
    'Create a squad: a name, an optional description, an optional pinned workspace, an optional Lead runtime (preset or harness, mutually exclusive) and an initial member list. Members are reusable definitions: display name, optional preset or harness, permission, model pin, reasoning effort and a short brief.',
  parameters: object({
    name: str('Squad name, at most 80 characters.'),
    description: optStr('What the squad is for, at most 500 characters.'),
    workspace: optStr('Workspace directory this squad is pinned to.'),
    leadPreset: optStr('Preset id the Lead session runs with. Mutually exclusive with leadHarness.'),
    leadHarness: optStr('External harness profile id the Lead runs on. Mutually exclusive with leadPreset.'),
    members: {
      ...array(
        object({
          name: str('Member display name.'),
          runtime: { ...enumeration(['host', 'harness'], 'Where the member runs.'), [Optional]: 'Optional' },
          harness: optStr('Harness profile id, required when runtime is harness.'),
          preset: optStr('Preset id resolved when the member session starts.'),
          permission: optStr(`Permission to pin, for example ${PERMISSION_HINTS.map((entry) => entry.value).join(', ')}.`),
          model: optStr('Model pin.'),
          reasoningEffort: optStr('Reasoning effort pin.'),
          brief: optStr(`The member brief, at most ${LIMITS.briefCharacters} characters.`),
        }),
        'Initial members.',
      ),
      [Optional]: 'Optional',
    },
  }),
  meta: WRITE_META,
  execute: guarded('squads_create', async (args) => {
    const now = Date.now()
    const ledger = readLedger()
    if (ledger.squads.length >= LIMITS.squads) {
      throw new SquadError('ledger-full', `the ledger already holds ${LIMITS.squads} squads`)
    }
    const draft = {
      name: args.name,
      description: pickText(args, 'description', LIMITS.descriptionCharacters),
      workspace: pickText(args, 'workspace', 4096),
      leadPreset: pickText(args, 'leadPreset', 200),
      leadHarness: pickText(args, 'leadHarness', 200),
    }
    if (draft.leadHarness !== undefined) validateHarnessRef(ledger, draft.leadHarness, 'leadHarness')
    const squad = createSquad(draft, now, nextId('sq', now))
    const members = Array.isArray(args.members) ? args.members : []
    for (const entry of members) {
      if (squad.members.length >= LIMITS.membersPerSquad) {
        throw new SquadError('too-many-members', `a squad holds at most ${LIMITS.membersPerSquad} members`)
      }
      if (entry?.harness !== undefined && entry.harness !== null) validateHarnessRef(ledger, entry.harness, `member ${String(entry?.name ?? '')}`)
      squad.members.push(createMember(memberDraft(entry ?? {}), squad.id, now, nextId('mb', now)))
    }
    ledger.squads.push(squad)
    persist(ledger)
    return json({ ok: true, squad: squadSummary(squad, sortSquads(ledger.squads)) })
  }),
}

const updateTool = {
  name: 'squads_update',
  description:
    'Edit a squad: name, description, pinned workspace or Lead runtime. A field you pass replaces it, null clears it, an omitted field is kept. Member definitions are edited with the member tools.',
  parameters: object({
    squadId: str('Squad id or unique squad name.'),
    name: optStr('New squad name.'),
    description: nullableStr('New description.'),
    workspace: nullableStr('New pinned workspace directory.'),
    leadPreset: nullableStr('Lead preset id.'),
    leadHarness: nullableStr('Lead harness profile id.'),
  }),
  meta: WRITE_META,
  execute: guarded('squads_update', async (args) => {
    const ledger = readLedger()
    const squads = sortSquads(ledger.squads)
    const squad = findSquad(squads, args.squadId)
    const patch = {}
    for (const key of ['name', 'description', 'workspace', 'leadPreset', 'leadHarness']) {
      if (args[key] !== undefined) patch[key] = args[key]
    }
    if (Object.keys(patch).length === 0) throw new SquadError('empty-patch', 'pass at least one field to change')
    if (typeof patch.leadHarness === 'string') validateHarnessRef(ledger, patch.leadHarness, 'leadHarness')
    const next = applySquadEdit(squad, patch, Date.now())
    ledger.squads = ledger.squads.map((entry) => (entry.id === squad.id ? next : entry))
    persist(ledger)
    return json({ ok: true, squad: squadSummary(next, sortSquads(ledger.squads)) })
  }),
}

const deleteTool = {
  name: 'squads_delete',
  description: 'Delete one squad and every member definition in it. Requires confirm: true and names what it removed.',
  parameters: object({
    squadId: str('Squad id or unique squad name.'),
    confirm: bool('Must be true; a deletion is never implicit.'),
  }),
  meta: DESTRUCTIVE_META,
  execute: guarded('squads_delete', async (args) => {
    if (args.confirm !== true) throw new SquadError('confirm-required', 'pass confirm: true to delete a squad')
    const ledger = readLedger()
    const squad = findSquad(sortSquads(ledger.squads), args.squadId)
    ledger.squads = ledger.squads.filter((entry) => entry.id !== squad.id)
    persist(ledger)
    return json({ ok: true, deleted: { id: squad.id, name: squad.name, members: squad.members.length } })
  }),
}

const memberAddTool = {
  name: 'squad_member_add',
  description:
    'Add one member to a squad: display name, runtime (host session or external harness), optional preset, permission, model and reasoning effort pins, and a short brief that opens every task that member receives.',
  parameters: object({
    squadId: str('Squad id or unique squad name.'),
    name: str('Member display name.'),
    runtime: { ...enumeration(['host', 'harness'], 'Where the member runs. Defaults to host, or harness when a harness profile is given.'), [Optional]: 'Optional' },
    harness: optStr('Harness profile id, required when runtime is harness.'),
    preset: optStr('Preset id resolved when the member session starts.'),
    permission: optStr('Permission to pin.'),
    model: optStr('Model pin.'),
    reasoningEffort: optStr('Reasoning effort pin.'),
    brief: optStr(`The member brief, at most ${LIMITS.briefCharacters} characters.`),
  }),
  meta: WRITE_META,
  execute: guarded('squad_member_add', async (args) => {
    const now = Date.now()
    const ledger = readLedger()
    const squads = sortSquads(ledger.squads)
    const squad = findSquad(squads, args.squadId)
    if (squad.members.length >= LIMITS.membersPerSquad) {
      throw new SquadError('too-many-members', `a squad holds at most ${LIMITS.membersPerSquad} members`)
    }
    if (args.harness !== undefined) validateHarnessRef(ledger, args.harness, 'member harness')
    const member = createMember(memberDraft(args), squad.id, now, nextId('mb', now))
    const next = { ...squad, members: [...squad.members, member], updatedAt: now }
    ledger.squads = ledger.squads.map((entry) => (entry.id === squad.id ? next : entry))
    persist(ledger)
    return json({ ok: true, member, squad: squadSummary(next, sortSquads(ledger.squads)) })
  }),
}

const memberUpdateTool = {
  name: 'squad_member_update',
  description:
    'Edit one member definition: name, runtime, harness, preset, permission, model, reasoning effort or brief. A field you pass replaces it, null clears it, an omitted field is kept. A member cannot be moved to another squad.',
  parameters: object({
    squadId: str('Squad id or unique squad name.'),
    memberId: str('Member id, or a member name unique inside that squad.'),
    name: optStr('New member display name.'),
    runtime: { ...enumeration(['host', 'harness'], 'New runtime.'), [Optional]: 'Optional' },
    harness: nullableStr('Harness profile id.'),
    preset: nullableStr('Preset id.'),
    permission: nullableStr('Permission to pin.'),
    model: nullableStr('Model pin.'),
    reasoningEffort: nullableStr('Reasoning effort pin.'),
    brief: nullableStr(`The member brief, at most ${LIMITS.briefCharacters} characters.`),
  }),
  meta: WRITE_META,
  execute: guarded('squad_member_update', async (args) => {
    const ledger = readLedger()
    const squads = sortSquads(ledger.squads)
    const squad = findSquad(squads, args.squadId)
    const member = findMember(squad, args.memberId)
    const patch = {}
    for (const key of ['name', 'runtime', 'harness', 'preset', 'permission', 'model', 'reasoningEffort', 'brief']) {
      if (args[key] !== undefined) patch[key] = args[key]
    }
    if (Object.keys(patch).length === 0) throw new SquadError('empty-patch', 'pass at least one field to change')
    const now = Date.now()
    if (typeof patch.harness === 'string') validateHarnessRef(ledger, patch.harness, 'member harness')
    const nextMember = applyMemberEdit(member, patch, now)
    const nextSquad = {
      ...squad,
      updatedAt: now,
      members: squad.members.map((entry) => (entry.id === member.id ? nextMember : entry)),
    }
    ledger.squads = ledger.squads.map((entry) => (entry.id === squad.id ? nextSquad : entry))
    persist(ledger)
    return json({ ok: true, member: nextMember, squad: squadSummary(nextSquad, sortSquads(ledger.squads)) })
  }),
}

const memberRemoveTool = {
  name: 'squad_member_remove',
  description: 'Remove one member definition from a squad. Requires confirm: true and names the member it removed.',
  parameters: object({
    squadId: str('Squad id or unique squad name.'),
    memberId: str('Member id, or a member name unique inside that squad.'),
    confirm: bool('Must be true; a removal is never implicit.'),
  }),
  meta: DESTRUCTIVE_META,
  execute: guarded('squad_member_remove', async (args) => {
    if (args.confirm !== true) throw new SquadError('confirm-required', 'pass confirm: true to remove a member')
    const ledger = readLedger()
    const squads = sortSquads(ledger.squads)
    const squad = findSquad(squads, args.squadId)
    const member = findMember(squad, args.memberId)
    const nextSquad = {
      ...squad,
      updatedAt: Date.now(),
      members: squad.members.filter((entry) => entry.id !== member.id),
    }
    ledger.squads = ledger.squads.map((entry) => (entry.id === squad.id ? nextSquad : entry))
    persist(ledger)
    return json({ ok: true, deleted: { id: member.id, name: member.name, squadId: squad.id } })
  }),
}

const rosterTool = {
  name: 'squads_roster',
  description:
    'Compose the roster a Lead reads for one squad: name, goal, one row per member carrying runtime, pins, delegation target and the full brief, followed by the delegation contract. This is the squad-context text, not a launch. Read-only.',
  parameters: object({
    squadId: str('Squad id or unique squad name.'),
    goal: optStr('The goal this run serves, written into the roster.'),
  }),
  meta: READ_META,
  execute: guarded('squads_roster', async (args) => {
    const { squads } = currentState()
    const squad = findSquad(squads, args.squadId)
    const goal = optionalText(args.goal, 'goal', LIMITS.taskCharacters)
    return text(rosterText(squad, squads, goal === undefined ? {} : { goal }))
  }),
}

const delegationTool = {
  name: 'squads_delegation_plan',
  description:
    'Compose the startup text for one squad member and the exact subagent call to make: description is the member name, prompt opens with the brief verbatim and carries the task. This runtime starts nothing itself; the harness subagent tool performs the launch.',
  parameters: object({
    squadId: str('Squad id or unique squad name.'),
    memberId: str('Member id, or a member name unique inside that squad.'),
    task: str('The concrete task the member receives after its brief.'),
    name: optStr('Optional teammate name to request when the subagent is started.'),
  }),
  meta: READ_META,
  execute: guarded('squads_delegation_plan', async (args) => {
    const { squads } = currentState()
    const squad = findSquad(squads, args.squadId)
    const member = findMember(squad, args.memberId)
    const task = requireName(args.task, 'task')
    if (task.length > LIMITS.taskCharacters) {
      throw new SquadError('too-long', `task is ${task.length} characters, over the ${LIMITS.taskCharacters}-character cap`)
    }
    const prompt = `${memberBriefPrompt(squad, member)}\n\nTask: ${task}`
    const suggestedName = optionalText(args.name, 'name', LIMITS.nameCharacters)
    return json({
      squad: { id: squad.id, name: squad.name },
      member: {
        id: member.id,
        name: member.name,
        target: memberHandle(squad, member, squads),
        runtime: runtimeOf(member),
        ...(member.harness === undefined ? {} : { harness: member.harness }),
        ...(member.preset === undefined ? {} : { preset: member.preset }),
        ...(member.permission === undefined ? {} : { permission: member.permission }),
        ...(member.model === undefined ? {} : { model: member.model }),
        ...(member.reasoningEffort === undefined ? {} : { reasoningEffort: member.reasoningEffort }),
      },
      launch: {
        mode: runtimeOf(member) === 'harness' ? 'harness-command' : 'caller-subagent',
        description: member.name,
        prompt,
        ...(suggestedName === undefined ? {} : { name: suggestedName }),
        note:
          runtimeOf(member) === 'harness'
            ? 'Start this with the harness profile command on the caller side, opening with the prompt verbatim. This package registers no launcher and names no tool the host does not provide.'
            : 'Start this with whatever subagent capability the calling session actually has, passing description and prompt verbatim. This package registers no launcher. The teammate inherits the caller permission; the member permission is a statement, not a grant.',
      },
    })
  }),
}


function candidateOf(squad, member, squads) {
  return {
    target: memberHandle(squad, member, squads),
    name: member.name,
    runtime: runtimeOf(member),
    ...(member.permission === undefined ? {} : { permission: member.permission }),
    ...(member.harness === undefined ? {} : { harness: member.harness }),
    ...(member.preset === undefined ? {} : { preset: member.preset }),
    ...(member.model === undefined ? {} : { model: member.model }),
    ...(member.brief === undefined ? {} : { brief: member.brief }),
  }
}

function harnessProfilesOf(ledger) {
  return Array.isArray(ledger?.harnessProfiles) ? ledger.harnessProfiles : []
}

function ledgerSnapshot() {
  try {
    return readLedger()
  } catch {
    return { version: 2, squads: [], operations: [], runs: [], harnessProfiles: [] }
  }
}

/** A stored harness reference must resolve to an enabled profile, never to a dead id. */
function validateHarnessRef(ledger, reference, who) {
  try {
    return requireEnabledHarness(harnessProfilesOf(ledger), reference, who)
  } catch (error) {
    if (error instanceof HarnessError) throw new SquadError(error.code, error.message)
    throw error
  }
}

function extraCandidate(reference) {
  const raw = String(reference ?? '').trim()
  if (raw === '') return undefined
  const harnessId = raw.startsWith('harness:') ? raw.slice('harness:'.length).trim() : ''
  if (harnessId === '') return undefined
  const profile = harnessProfilesOf(ledgerSnapshot()).find((entry) => entry.id === harnessId || entry.name === harnessId)
  if (profile === undefined) throw new SquadError('harness-missing', 'candidate "' + raw + '" names no harness profile')
  if (profile.enabled !== true) throw new SquadError('harness-disabled', 'candidate "' + raw + '" names a disabled harness profile')
  return {
    target: 'harness:' + profile.id,
    name: profile.name,
    runtime: 'harness',
    harness: profile.id,
    ...(profile.model === undefined ? {} : { model: profile.model }),
    ...(profile.description === undefined ? {} : { brief: profile.description }),
  }
}

const MAX_OPERATIONS = 200
const MAX_RUNS = 200

const objectivesSchema = {
  ...array(
    {
      [Kind]: 'Union',
      description: 'A shell command string, or { command, dir } inside the workspace root.',
      anyOf: [
        { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 4000 },
        object({ command: str('Command line to run.'), dir: optStr('Directory inside the workspace root.') }),
      ],
    },
    'Test objectives that decide the win; strings or { command, dir }.',
  ),
  [Optional]: 'Optional',
}

const planProperties = {
  formation: enumeration(FORMATION_IDS, 'Formation preset.'),
  task: str('Concrete task for this formation operation, at most 4000 characters.'),
  squadId: optStr('Squad whose members are the candidate roster.'),
  candidates: { ...array(str('Candidate target: a squad member id/name or harness:<profileId>.'), 'Explicit candidate pool instead of the squad roster.'), [Optional]: 'Optional' },
  engineerTargets: { ...array(str('Candidate target to use as an engineer, in order.'), 'Engineers to assign, in order; repeats allowed for race attempts.'), [Optional]: 'Optional' },
  engineerCount: { ...({ [Kind]: 'Integer', type: 'integer', minimum: 1, maximum: 8, description: 'Engineer slots when engineerTargets is omitted.' }), [Optional]: 'Optional' },
  reviewerTarget: optStr('Explicit reviewer target; omit to pick a heterogeneous reviewer.'),
  scoutTarget: optStr('Read-only scout allowed to start during the briefing.'),
  areas: { ...array(str('One distinct area per engineer.'), 'Pincer areas; defaults to distinct objective dirs.'), [Optional]: 'Optional' },
  objectives: objectivesSchema,
  cwd: optStr('Workspace root for the objectives; defaults to the squad workspace.'),
  confirmBriefing: optBool('Default true: only scout slots start until the briefing is confirmed with squad_formation_step action start-briefing.'),
  maxRework: { ...({ [Kind]: 'Integer', type: 'integer', minimum: 0, maximum: FORMATION_MAX_REWORK_LIMIT, description: 'Max reworks per slot (default 3).' }), [Optional]: 'Optional' },
  timeoutMs: { ...({ [Kind]: 'Integer', type: 'integer', minimum: 1000, maximum: MAX_TIMEOUT_MS, description: 'Per-objective timeout (default 120000).' }), [Optional]: 'Optional' },
}

function resolveCandidates(args) {
  const ledger = readLedger()
  const squads = sortSquads(ledger.squads)
  const squadRef = optionalText(args.squadId, 'squadId', 200)
  const squad = squadRef === undefined ? undefined : findSquad(squads, squadRef)
  const explicit = Array.isArray(args.candidates) ? args.candidates.filter((entry) => typeof entry === 'string' && entry.trim() !== '') : []
  if (explicit.length > 0) {
    const list = []
    for (const reference of explicit) {
      const harness = extraCandidate(reference)
      if (harness !== undefined) {
        list.push(harness)
        continue
      }
      if (squad === undefined) {
        throw new SquadError('candidate-missing', 'candidate "' + reference + '" is not a harness reference and no squad was given')
      }
      list.push(candidateOf(squad, findMember(squad, reference), squads))
    }
    return { candidates: list, squad, squads, ledger }
  }
  if (squad === undefined) throw new SquadError('no-candidates', 'pass squadId, or candidates with member ids or harness:<profileId> references')
  return { candidates: squad.members.map((member) => candidateOf(squad, member, squads)), squad, squads, ledger }
}

function operationSnapshot(operation) {
  return {
    id: operation.id,
    formation: operation.formation,
    phase: operation.state.phase,
    paused: operation.state.paused,
    pauseReason: operation.state.pauseReason,
    currentStepIndex: operation.state.currentStepIndex,
    stepCount: operation.steps.length,
    steps: operation.steps,
    slots: operation.slots,
    tasks: operation.state.tasks,
    reworks: operation.state.reworks,
    lessons: operation.state.lessons,
    debriefs: operation.state.debriefs,
    reviewer: operation.reviewer,
    reviewerHeterogeneous: operation.reviewerHeterogeneous,
    reviewerSeparateMember: operation.reviewerSeparateMember,
    scoutTarget: operation.scoutTarget,
    objectives: operation.objectives,
    maxRework: operation.maxRework,
    task: operation.task,
    squadName: operation.squadName ?? null,
    createdAt: operation.createdAt,
    updatedAt: operation.updatedAt,
  }
}

function saveOperation(operation) {
  const ledger = readLedger()
  const operations = ledger.operations.filter((entry) => entry.id !== operation.id)
  operations.push(operation)
  persist({ ...ledger, operations: operations.slice(-MAX_OPERATIONS) })
}

function loadOperation(reference) {
  const ref = optionalText(reference, 'operationId', 200)
  if (ref === undefined) throw new SquadError('operation-missing', 'operationId is required')
  const operation = readLedger().operations.find((entry) => entry.id === ref)
  if (operation === undefined) throw new SquadError('operation-missing', 'no formation operation matches "' + ref + '"')
  return operation
}

const formationPlanTool = {
  name: 'squad_formation_plan',
  description:
    'Create a squad formation operation with one of four presets. relay: one engineer at a time, checked before the next starts. pincer: disjoint areas in parallel with one whole review. race: the same task to parallel attempts, the reviewer picks the best. cover: engineer step then reviewer check, never two unchecked steps. The reviewer uses a different agent from the first engineer when another agent is available. confirmBriefing defaults to true: only scout slots may start until the briefing is confirmed, and only squad_formation_debrief runs the objectives that decide a win.',
  parameters: object(planProperties),
  meta: WRITE_META,
  execute: guarded('squad_formation_plan', async (args) => {
    const task = requireName(args.task, 'task')
    if (task.length > 4000) throw new SquadError('too-long', 'task is ' + task.length + ' characters, over the 4000-character cap')
    const resolved = resolveCandidates(args)
    const planned = planFormation({
      formation: args.formation,
      task,
      candidates: resolved.candidates,
      engineerTargets: Array.isArray(args.engineerTargets) ? args.engineerTargets : undefined,
      engineerCount: Number.isInteger(args.engineerCount) ? args.engineerCount : undefined,
      reviewerTarget: optionalText(args.reviewerTarget, 'reviewerTarget', 200),
      scoutTarget: optionalText(args.scoutTarget, 'scoutTarget', 200),
      areas: Array.isArray(args.areas) ? args.areas : undefined,
      objectives: Array.isArray(args.objectives) ? args.objectives : undefined,
    })
    if (planned.reason !== undefined) throw new SquadError('formation-refused', planned.reason)
    const plan = planned.value
    const now = Date.now()
    const confirmBriefing = args.confirmBriefing !== false
    const cwd = optionalText(args.cwd, 'cwd', 4096)
    const workspaceRoot = cwd ?? resolved.squad?.workspace
    const operation = {
      id: nextId('op', now),
      formation: plan.formation,
      state: createSnapshot(confirmBriefing ? 'briefing' : 'battle'),
      task,
      slots: plan.slots,
      steps: plan.steps,
      objectives: plan.objectives,
      reviewer: plan.slots.find((slot) => slot.role === 'reviewer'),
      reviewerHeterogeneous: plan.reviewerHeterogeneous,
      reviewerSeparateMember: plan.reviewerSeparateMember,
      scoutTarget: plan.scoutTarget,
      maxRework: Number.isInteger(args.maxRework) ? args.maxRework : DEFAULT_MAX_REWORK,
      timeoutMs: Number.isInteger(args.timeoutMs) ? args.timeoutMs : DEFAULT_TIMEOUT_MS,
      ...(resolved.squad === undefined ? {} : { squadId: resolved.squad.id, squadName: resolved.squad.name }),
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      createdAt: now,
      updatedAt: now,
    }
    saveOperation(operation)
    const priorLessons = readLedger().operations
      .filter((entry) => entry.id !== operation.id && (resolved.squad === undefined ? entry.squadName === operation.squadName : entry.squadId === resolved.squad.id))
      .flatMap((entry) => (Array.isArray(entry.state?.lessons) ? entry.state.lessons : []))
      .slice(-5)
    const briefing = rosterText(resolved.squad ?? { id: operation.id, name: operation.squadName ?? 'adhoc', members: [] }, resolved.squads, { goal: task })
    return json({
      ok: true,
      operation: operationSnapshot(operation),
      briefing: priorLessons.length === 0
        ? briefing
        : briefing + '\n\nRecent lessons from earlier formations:\n' + priorLessons.map((entry) => '- ' + entry.text).join('\n'),
      allowed: dispatchableTasks(operation.state, operation),
      next: confirmBriefing
        ? 'The operation is in briefing: start only scout slots, then confirm with squad_formation_step action start-briefing.'
        : 'Claim a step with squad_formation_step action start, launch the returned slots with agents_delegate, then report them.',
    })
  }),
}

const formationStatusTool = {
  name: 'squad_formation_status',
  description:
    'Read formation state: phase (briefing, battle, won, lost, ended), pause, current step, every task with its status, reworks, lessons, debrief history, the currently allowed slots and the objectives. Omit operationId to list the four presets and the recent operations.',
  parameters: object({ operationId: optStr('Operation id from squad_formation_plan.') }),
  meta: READ_META,
  execute: guarded('squad_formation_status', async (args) => {
    const ref = optionalText(args.operationId, 'operationId', 200)
    if (ref !== undefined) {
      const operation = loadOperation(ref)
      return json({ operation: operationSnapshot(operation), allowed: dispatchableTasks(operation.state, operation, operation.state.lessons) })
    }
    const ledger = readLedger()
    return json({
      presets: FORMATIONS,
      count: ledger.operations.length,
      operations: [...ledger.operations].reverse().slice(0, 50).map((entry) => ({
        id: entry.id,
        formation: entry.formation,
        phase: entry.state?.phase ?? 'planned',
        task: entry.task,
        squadName: entry.squadName ?? null,
        stepCount: Array.isArray(entry.steps) ? entry.steps.length : 0,
        reviewerHeterogeneous: entry.reviewerHeterogeneous === true,
        createdAt: entry.createdAt,
      })),
    })
  }),
}

function launchOf(operation, task) {
  return {
    mode: 'caller-subagent',
    target: task.target,
    description: task.name,
    prompt: task.what ?? operation.task,
    note: 'Launch this slot with the calling session own subagent capability, or record it with agents_delegate to keep the run in the ledger. No session runtime is wired into this plugin, so the caller performs the launch.',
  }
}

const formationStepTool = {
  name: 'squad_formation_step',
  description:
    'Gate and advance one operation. action next lists the slots allowed now. action start atomically claims slotKeys allowed by the plan, the briefing gate and the pause state, and returns the exact work to launch. action report records finished slots with reports [{ slotKey, ok, summary }], advances the step only when every task in it is done and stops retry loops after maxRework. action start-briefing confirms the briefing and moves the operation to battle. action lesson records a lesson carried into later briefings. pause, resume and end are operator controls.',
  parameters: object({
    operationId: str('Operation id.'),
    action: { ...enumeration(['next', 'start', 'report', 'start-briefing', 'lesson', 'pause', 'resume', 'end'], 'Action to perform.'), [Optional]: 'Optional' },
    slotKeys: { ...array(str('Slot keys to claim, for example engineer-1.'), 'Slots to claim for action start.'), [Optional]: 'Optional' },
    reports: { ...array(object({ slotKey: str('Slot key of the finished task.'), stepIndex: { ...({ [Kind]: 'Integer', type: 'integer' }), [Optional]: 'Optional' }, ok: bool('Whether the work passed.'), summary: optStr('What happened, at most 4000 characters.') }), 'Finished task reports for action report.'), [Optional]: 'Optional' },
    text: optStr('Lesson text for action lesson.'),
    target: optStr('Slot key the lesson applies to.'),
  }),
  meta: WRITE_META,
  execute: guarded('squad_formation_step', async (args) => {
    const operation = loadOperation(args.operationId)
    const action = args.action === undefined ? 'next' : String(args.action)
    const state = operation.state
    if (action === 'next') {
      return json({ operationId: operation.id, phase: state.phase, paused: state.paused, currentStepIndex: state.currentStepIndex, allowed: dispatchableTasks(state, operation, state.lessons) })
    }
    if (action === 'start-briefing') {
      if (state.phase !== 'briefing') throw new SquadError('formation-gate', 'the operation is already ' + state.phase + '; the briefing can only be confirmed once')
      operation.state = applyBriefingGo(state)
      operation.updatedAt = Date.now()
      saveOperation(operation)
      return json({ ok: true, operationId: operation.id, phase: operation.state.phase, allowed: dispatchableTasks(operation.state, operation, operation.state.lessons), message: 'Briefing confirmed; engineers may start.' })
    }
    if (action === 'start') {
      const result = claimDispatch(state, operation, args.slotKeys)
      if (result.error !== undefined) throw new SquadError(result.error, result.reason)
      operation.state = result.state
      operation.updatedAt = Date.now()
      saveOperation(operation)
      return json({
        ok: true,
        operationId: operation.id,
        claimed: result.claimed.map((task) => ({ ...task, launch: launchOf(operation, task) })),
        currentStepIndex: operation.state.currentStepIndex,
      })
    }
    if (action === 'report') {
      const result = reportTasks(state, operation, args.reports, operation.maxRework ?? DEFAULT_MAX_REWORK)
      if (result.error !== undefined) throw new SquadError(result.error, result.reason)
      operation.state = result.state
      operation.updatedAt = Date.now()
      saveOperation(operation)
      return json({
        ok: true,
        operationId: operation.id,
        phase: operation.state.phase,
        currentStepIndex: operation.state.currentStepIndex,
        allStepsDone: result.allStepsDone === true,
        reworks: operation.state.reworks,
        lessons: operation.state.lessons,
        allowed: dispatchableTasks(operation.state, operation, operation.state.lessons),
        next: result.allStepsDone === true ? 'Every step is done; call squad_formation_debrief to run the objectives and settle the operation.' : 'Claim the next step with action start.',
      })
    }
    if (action === 'lesson') {
      const text = requireName(args.text, 'lesson text')
      operation.state = {
        ...state,
        lessons: [...state.lessons, { at: Date.now(), slotKey: optionalText(args.target, 'target', 200) ?? null, text: text.slice(0, 1000) }].slice(-50),
      }
      operation.updatedAt = Date.now()
      saveOperation(operation)
      return json({ ok: true, operationId: operation.id, lessons: operation.state.lessons })
    }
    if (action === 'pause' || action === 'resume') {
      operation.state = applyPause(state, action === 'pause')
      operation.updatedAt = Date.now()
      saveOperation(operation)
      return json({ ok: true, operationId: operation.id, paused: operation.state.paused, phase: operation.state.phase })
    }
    if (action === 'end') {
      operation.state = applyFinish(state, 'ended')
      operation.updatedAt = Date.now()
      saveOperation(operation)
      return json({ ok: true, operationId: operation.id, phase: operation.state.phase })
    }
    throw new SquadError('invalid-action', 'action must be one of next, start, report, start-briefing, lesson, pause, resume, end')
  }),
}

const formationDebriefTool = {
  name: 'squad_formation_debrief',
  description:
    'Settle one operation for real: run every test objective through a shell inside the workspace root, refuse any dir that is absolute, contains .. or escapes the root through a symlink, keep the last 8 KiB of each output, and mark the operation won only when every objective exits 0. With no objective set, signoff: true is the only way to win. A failure keeps the operation in battle, records the failing tails and adds the failure lessons.',
  parameters: object({
    operationId: str('Operation id.'),
    signoff: optBool('Operator signoff; it never overrides a failing or unrun objective.'),
    cwd: optStr('Workspace root override for the objectives.'),
    timeoutMs: { ...({ [Kind]: 'Integer', type: 'integer', minimum: 1000, maximum: MAX_TIMEOUT_MS, description: 'Per-objective timeout.' }), [Optional]: 'Optional' },
  }),
  meta: WRITE_META,
  execute: guarded('squad_formation_debrief', async (args) => {
    const operation = loadOperation(args.operationId)
    if (isTerminal(operation.state.phase)) throw new SquadError('formation-gate', 'the operation is already ' + operation.state.phase)
    if (operation.state.phase === 'briefing') {
      throw new SquadError('formation-gate', 'the briefing must be confirmed with squad_formation_step action start-briefing before a debrief')
    }
    if (operation.state.phase === 'battle' && operation.state.currentStepIndex < operation.steps.length) {
      throw new SquadError('formation-gate', 'steps remain (' + operation.state.currentStepIndex + ' of ' + operation.steps.length + ' done); report them before the debrief')
    }
    const root = optionalText(args.cwd, 'cwd', 4096) ?? operation.workspaceRoot
    if (root === undefined) throw new SquadError('objective-outside-workspace', 'a debrief needs a workspace root: pass cwd or pin a workspace on the squad')
    let results
    try {
      results = runObjectives({
        objectives: operation.objectives ?? [],
        workspaceRoot: root,
        timeoutMs: Number.isInteger(args.timeoutMs) ? args.timeoutMs : (operation.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      })
    } catch (error) {
      throw new SquadError('objective-failed', error.message)
    }
    const verdict = evaluateObjectives(results, args.signoff === true)
    const now = Date.now()
    const debrief = {
      at: now,
      won: verdict.won,
      reason: verdict.reason,
      signoff: args.signoff === true,
      results: results.map((entry) => ({
        command: entry.command,
        dir: entry.dir,
        ok: entry.ok === true,
        exitCode: entry.exitCode,
        timedOut: entry.timedOut === true,
        durationMs: entry.durationMs ?? 0,
        ...(entry.error === undefined ? {} : { error: entry.error }),
        stdoutTail: entry.stdoutTail ?? '',
        stderrTail: entry.stderrTail ?? '',
      })),
    }
    const priorLessons = operation.state.lessons.length
    const lessons = [...operation.state.lessons]
    if (results.length > 0 && !verdict.won) {
      for (const entry of results.filter((item) => item.ok !== true)) {
        lessons.push({ at: now, slotKey: null, text: ('objective failed: ' + entry.command).slice(0, 1000) })
      }
    }
    operation.state = { ...operation.state, debriefs: [...operation.state.debriefs, debrief].slice(-20), lessons }
    if (verdict.won) operation.state = applyFinish(operation.state, 'won')
    operation.updatedAt = now
    saveOperation(operation)
    return json({
      ok: true,
      operationId: operation.id,
      won: verdict.won,
      reason: verdict.reason,
      phase: operation.state.phase,
      runs: results.length,
      lessonsAdded: Math.max(0, lessons.length - priorLessons),
      debrief,
    })
  }),
}

function saveRun(run) {
  const ledger = readLedger()
  const runs = [...ledger.runs.filter((entry) => entry.id !== run.id), run].slice(-MAX_RUNS)
  persist({ ...ledger, runs })
  return run
}

function resolveTarget(target, squads) {
  const ref = String(target ?? '').trim()
  if (ref === '') throw new SquadError('invalid-target', 'target is required')
  const harnessId = ref.startsWith('harness:') ? ref.slice('harness:'.length).trim() : ''
  if (harnessId !== '') {
    const profile = harnessProfilesOf(readLedger()).find((entry) => entry.id === harnessId || entry.name === harnessId)
    if (profile === undefined) throw new SquadError('harness-missing', 'no harness profile matches "' + ref + '"')
    if (profile.enabled !== true) throw new SquadError('harness-disabled', 'harness profile "' + profile.name + '" is disabled')
    return {
      runtime: 'harness',
      harness: profile,
      name: profile.name,
      brief: profile.description ?? '',
    }
  }
  const matches = []
  for (const squad of squads) {
    for (const member of squad.members) {
      if (member.id === ref || memberHandle(squad, member, squads) === ref || member.name === ref) {
        matches.push({ squad, member })
      }
    }
  }
  if (matches.length === 0) throw new SquadError('target-unknown', 'no squad member or harness profile matches "' + ref + '"')
  const unique = matches.filter((entry, index) => matches.findIndex((other) => other.member.id === entry.member.id) === index)
  if (unique.length > 1) {
    throw new SquadError('target-ambiguous', unique.length + ' members match "' + ref + '"; use the "<squad> / <member>" handle or the member id')
  }
  const { squad, member } = unique[0]
  if (member.harness !== undefined) {
    const profile = harnessProfilesOf(readLedger()).find((entry) => entry.id === member.harness || entry.name === member.harness)
    if (profile === undefined) throw new SquadError('harness-missing', 'member "' + member.name + '" references a harness profile that no longer exists')
    if (profile.enabled !== true) throw new SquadError('harness-disabled', 'member "' + member.name + '" references a disabled harness profile')
    return { runtime: 'harness', harness: profile, squad, member, name: member.name, brief: member.brief ?? '' }
  }
  return { runtime: 'host', squad, member, name: member.name, brief: member.brief ?? '' }
}

function activationOf(task, prompt, name) {
  return {
    kind: 'activation',
    name,
    phase: 'awaiting-launch',
    launch: {
      member: name,
      ...(task.harness === undefined ? {} : { harness: { id: task.harness.id, adapter: task.harness.adapter, transport: task.harness.transport, permissions: task.harness.permissions } }),
      ...(task.member?.preset === undefined ? {} : { preset: task.member.preset }),
      ...(task.member?.model === undefined ? {} : { model: task.member.model }),
      ...(task.member?.reasoningEffort === undefined ? {} : { reasoningEffort: task.member.reasoningEffort }),
      ...(task.member?.permission === undefined ? {} : { permission: task.member.permission }),
      prompt,
    },
    note: 'This plugin records the activation and returns the launch contract; no session or CLI runtime is wired into the plugin API, so the caller starts it.',
  }
}

const runMemberTool = {
  name: 'squads_run_member',
  description:
    'Run one squad member. A harness member executes its enabled CLI profile for real, one-shot, with the prompt (brief verbatim, then firstMessage) on stdin and the profile timeout, and records the run as settled or failed with exit code and bounded output tails. A host member cannot be started by this plugin API, which serves no session runtime, so its run stays in phase awaiting-launch with the launch contract the caller performs.',
  parameters: object({
    squadId: str('Squad id or unique squad name.'),
    memberId: str('Member id or a member name unique inside that squad.'),
    firstMessage: optStr('The task the member receives after its brief.'),
  }),
  meta: WRITE_META,
  execute: guarded('squads_run_member', async (args) => {
    const ledger = readLedger()
    const squads = sortSquads(ledger.squads)
    const squad = findSquad(squads, args.squadId)
    const member = findMember(squad, args.memberId)
    const task = optionalText(args.firstMessage, 'firstMessage', 20000)
    const prompt = task === undefined ? memberBriefPrompt(squad, member) : memberBriefPrompt(squad, member) + '\n\nTask: ' + task
    const resolved = resolveTarget(memberHandle(squad, member, squads), squads)
    const now = Date.now()
    if (resolved.runtime === 'harness') {
      const execution = runHarnessProfile(resolved.harness, prompt, {
        cwd: squad.workspace ?? resolved.harness.cwd,
        timeoutMs: resolved.harness.timeoutMs,
      })
      const harnessRun = saveRun({
        id: nextId('run', now),
        kind: 'member',
        phase: execution.ok ? 'settled' : 'failed',
        squadId: squad.id,
        squadName: squad.name,
        memberId: member.id,
        memberName: member.name,
        runtime: 'harness',
        harness: resolved.harness.id,
        prompt,
        execution,
        createdAt: now,
        updatedAt: now,
      })
      return json({
        ok: true,
        run: harnessRun,
        harness: { id: resolved.harness.id, name: resolved.harness.name, adapter: resolved.harness.adapter },
        output: execution.stdoutTail,
        ...(execution.ok ? {} : { stderr: execution.stderrTail ?? '', error: execution.error ?? 'exit ' + String(execution.exitCode) }),
      })
    }
    const run = saveRun({
      id: nextId('run', now),
      kind: 'member',
      phase: 'awaiting-launch',
      squadId: squad.id,
      squadName: squad.name,
      memberId: member.id,
      memberName: member.name,
      runtime: runtimeOf(member),
      ...(member.harness === undefined ? {} : { harness: member.harness }),
      prompt,
      createdAt: now,
      updatedAt: now,
    })
    return json({ ok: true, run, activation: activationOf(resolved, prompt, member.name) })
  }),
}

const runSquadTool = {
  name: 'squads_run_squad',
  description:
    'Run a whole squad: validate the Lead runtime, pin the goal, write the run record before anything starts and return the Lead roster. A squad with a harness Lead executes that enabled CLI profile for real with the roster as its prompt and records settled or failed; a host Lead returns the roster and launch contract the caller performs, since this plugin API serves no session runtime.',
  parameters: object({
    squadId: str('Squad id or unique squad name.'),
    goal: optStr('The goal this run serves.'),
  }),
  meta: WRITE_META,
  execute: guarded('squads_run_squad', async (args) => {
    const ledger = readLedger()
    const squads = sortSquads(ledger.squads)
    const squad = findSquad(squads, args.squadId)
    const goal = optionalText(args.goal, 'goal', 20000)
    if (squad.members.length === 0) throw new SquadError('squad-empty', 'squad "' + squad.name + '" has no members to run')
    if (squad.leadHarness !== undefined) validateHarnessRef(ledger, squad.leadHarness, 'Lead')
    const roster = rosterText(squad, squads, goal === undefined ? {} : { goal })
    const now = Date.now()
    if (squad.leadHarness !== undefined) {
      const profile = validateHarnessRef(ledger, squad.leadHarness, 'Lead')
      const leadPrompt = roster + '\n\nThis external CLI has no built-in subagent or task-board tools; finish the goal with your own tools.'
      const execution = runHarnessProfile(profile, leadPrompt, { cwd: squad.workspace ?? profile.cwd, timeoutMs: profile.timeoutMs })
      const leadRun = saveRun({
        id: nextId('run', now),
        kind: 'squad',
        phase: execution.ok ? 'settled' : 'failed',
        squadId: squad.id,
        squadName: squad.name,
        lead: { kind: 'harness', harness: profile.id },
        ...(goal === undefined ? {} : { goal }),
        memberCount: squad.members.length,
        prompt: leadPrompt,
        execution,
        createdAt: now,
        updatedAt: now,
      })
      return json({
        ok: true,
        run: leadRun,
        roster,
        harness: { id: profile.id, name: profile.name, adapter: profile.adapter },
        output: execution.stdoutTail,
        ...(execution.ok ? {} : { stderr: execution.stderrTail ?? '', error: execution.error ?? 'exit ' + String(execution.exitCode) }),
      })
    }
    const run = saveRun({
      id: nextId('run', now),
      kind: 'squad',
      phase: 'awaiting-launch',
      squadId: squad.id,
      squadName: squad.name,
      lead: squad.leadHarness !== undefined ? { kind: 'harness', harness: squad.leadHarness } : squad.leadPreset !== undefined ? { kind: 'preset', preset: squad.leadPreset } : { kind: 'caller' },
      ...(goal === undefined ? {} : { goal }),
      memberCount: squad.members.length,
      createdAt: now,
      updatedAt: now,
    })
    return json({
      ok: true,
      run,
      roster,
      launch: {
        mode: squad.leadHarness !== undefined ? 'harness-lead' : 'host-lead',
        ...(squad.leadHarness === undefined ? {} : { harness: squad.leadHarness }),
        prompt: roster,
        note: squad.leadHarness !== undefined
          ? 'The external CLI has no built-in subagent or task-board tools and must finish the goal with its own.'
          : 'Start the Lead with the roster as its first message; the Lead delegates members with agents_delegate.',
      },
    })
  }),
}

const delegateTool = {
  name: 'agents_delegate',
  description:
    'Delegate to a squad member or a harness profile: resolve the target uniquely (member name, "<squad> / <member>" handle, member id or harness:<profileId>) and open the prompt with the member brief verbatim. A harness target runs its CLI profile for real and returns { kind: "activation", name } with the settled output; a host member returns the activation plus the launch contract the caller performs, because this plugin API serves no subagent runtime. An unknown, ambiguous or disabled target refuses and records nothing.',
  parameters: object({
    target: str('Member handle, member id, member name or harness:<profileId>.'),
    prompt: str('The concrete task for the member.'),
    name: optStr('Teammate name to request; defaults to the member name.'),
    description: optStr('Teammate label; defaults to the member name.'),
  }),
  meta: WRITE_META,
  execute: guarded('agents_delegate', async (args) => {
    const prompt = requireName(args.prompt, 'prompt')
    const ledger = readLedger()
    const squads = sortSquads(ledger.squads)
    const resolved = resolveTarget(args.target, squads)
    const teammate = optionalText(args.name, 'name', 80) ?? resolved.name
    const label = optionalText(args.description, 'description', 200) ?? resolved.name
    const brief = resolved.brief === '' ? '' : resolved.brief + '\n\n'
    const full = brief + 'Task: ' + prompt
    const now = Date.now()
    if (resolved.runtime === 'harness') {
      const execution = runHarnessProfile(resolved.harness, full, { timeoutMs: resolved.harness.timeoutMs })
      const harnessRun = saveRun({
        id: nextId('run', now),
        kind: 'harness-delegation',
        phase: execution.ok ? 'settled' : 'failed',
        target: args.target,
        teammate,
        label,
        runtime: 'harness',
        harness: resolved.harness.id,
        prompt: full,
        execution,
        createdAt: now,
        updatedAt: now,
      })
      return json({
        kind: 'activation',
        name: teammate,
        runId: harnessRun.id,
        phase: harnessRun.phase,
        harness: { id: resolved.harness.id, adapter: resolved.harness.adapter },
        output: execution.stdoutTail,
        ...(execution.ok ? {} : { stderr: execution.stderrTail ?? '', error: execution.error ?? 'exit ' + String(execution.exitCode) }),
      })
    }
    const run = saveRun({
      id: nextId('run', now),
      kind: 'delegation',
      phase: 'awaiting-launch',
      target: args.target,
      teammate,
      label,
      runtime: resolved.runtime,
      ...(resolved.squad === undefined ? {} : { squadId: resolved.squad.id, squadName: resolved.squad.name }),
      ...(resolved.member === undefined ? {} : { memberId: resolved.member.id, memberName: resolved.member.name }),
      ...(resolved.harness === undefined ? {} : { harness: resolved.harness.id }),
      prompt: full,
      createdAt: now,
      updatedAt: now,
    })
    return json({ kind: 'activation', name: teammate, runId: run.id, ...activationOf(resolved, full, teammate) })
  }),
}

const harnessListTool = {
  name: 'harness_profiles',
  description: 'List the harness profiles a squad member or a Lead can reference, plus the four adapter kinds, the auto/manual permission modes and the profile limits. Read-only.',
  parameters: EMPTY,
  meta: READ_META,
  execute: guarded('harness_profiles', async () => {
    const profiles = harnessProfilesOf(readLedger())
    return json({
      adapters: HARNESS_ADAPTERS,
      permissions: HARNESS_PERMISSIONS,
      maxProfiles: MAX_PROFILES,
      count: profiles.length,
      profiles: profiles.map((profile) => ({
        id: profile.id,
        name: profile.name,
        adapter: profile.adapter,
        transport: profile.transport,
        permissions: profile.permissions,
        enabled: profile.enabled,
        ...(profile.model === undefined ? {} : { model: profile.model }),
        ...(profile.command === undefined ? {} : { command: profile.command }),
        ...(profile.description === undefined ? {} : { description: profile.description }),
      })),
    })
  }),
}

const harnessAddTool = {
  name: 'harness_profile_add',
  description: 'Add a harness profile: adapter (claude-code, codex, kimi-code or antigravity), transport, permission mode, optional command, model, arguments, cwd and non-secret environment. A secret-looking environment variable is refused; credentials stay in the host environment.',
  parameters: object({
    name: str('Profile name, unique across profiles.'),
    adapter: enumeration(HARNESS_ADAPTERS.map((entry) => entry.id), 'Adapter kind.'),
    transport: { ...enumeration(['local', 'ssh'], 'Transport; ssh needs sshHost.'), [Optional]: 'Optional' },
    sshHost: optStr('SSH host for transport ssh.'),
    permissions: { ...enumeration(HARNESS_PERMISSIONS, 'auto or manual.'), [Optional]: 'Optional' },
    command: optStr('Executable to run instead of the adapter default.'),
    model: optStr('Model id passed to the CLI.'),
    args: { ...array(str('Extra argument.'), 'Extra CLI arguments.'), [Optional]: 'Optional' },
    env: optStr('JSON object of non-secret environment variables; a key that looks like a credential is refused.'),
    cwd: optStr('Working directory for the CLI.'),
    description: optStr('Short description carried as the harness brief.'),
    timeoutMs: { ...({ [Kind]: 'Integer', type: 'integer', minimum: 1000, maximum: 3600000 }), [Optional]: 'Optional' },
  }),
  meta: WRITE_META,
  execute: guarded('harness_profile_add', async (args) => {
    const ledger = readLedger()
    const profiles = harnessProfilesOf(ledger)
    if (profiles.length >= MAX_PROFILES) throw new SquadError('too-many-profiles', 'at most ' + MAX_PROFILES + ' harness profiles')
    if (profiles.some((entry) => entry.name === String(args.name ?? '').trim())) throw new SquadError('duplicate-profile', 'a harness profile named "' + String(args.name).trim() + '" already exists')
    let env = {}
    if (typeof args.env === 'string' && args.env.trim() !== '') {
      try {
        const parsed = JSON.parse(args.env)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
        env = parsed
      } catch (error) {
        throw new SquadError('invalid-env', 'env must be a JSON object of string values: ' + error.message)
      }
    }
    let profile
    try {
      profile = normalizeProfile({ ...args, env }, Date.now(), nextId('hp', Date.now()))
    } catch (error) {
      if (error instanceof HarnessError) throw new SquadError(error.code, error.message)
      throw error
    }
    persist({ ...ledger, harnessProfiles: [...profiles, profile] })
    return json({ ok: true, profile })
  }),
}

const harnessUpdateTool = {
  name: 'harness_profile_update',
  description: 'Update one harness profile: name, adapter, transport, permission mode, command, model, arguments, cwd, description, timeout or enabled. Fields you pass replace, null clears an optional field.',
  parameters: object({
    profileId: str('Profile id or unique profile name.'),
    name: optStr('New profile name.'),
    adapter: { ...enumeration(HARNESS_ADAPTERS.map((entry) => entry.id), 'Adapter kind.'), [Optional]: 'Optional' },
    transport: { ...enumeration(['local', 'ssh'], 'Transport.'), [Optional]: 'Optional' },
    sshHost: optStr('SSH host.'),
    permissions: { ...enumeration(HARNESS_PERMISSIONS, 'auto or manual.'), [Optional]: 'Optional' },
    command: optStr('Executable.'),
    model: optStr('Model id.'),
    args: { ...array(str('Extra argument.'), 'Extra CLI arguments.'), [Optional]: 'Optional' },
    cwd: optStr('Working directory.'),
    description: optStr('Short description.'),
    timeoutMs: { ...({ [Kind]: 'Integer', type: 'integer', minimum: 1000, maximum: 3600000 }), [Optional]: 'Optional' },
    enabled: optBool('Whether the profile may be referenced.'),
  }),
  meta: WRITE_META,
  execute: guarded('harness_profile_update', async (args) => {
    const ledger = readLedger()
    const profiles = harnessProfilesOf(ledger)
    let current
    try {
      current = resolveProfile(profiles, args.profileId)
    } catch (error) {
      if (error instanceof HarnessError) throw new SquadError(error.code, error.message)
      throw error
    }
    const merged = { ...current }
    for (const key of ['name', 'adapter', 'transport', 'sshHost', 'permissions', 'command', 'model', 'args', 'cwd', 'description', 'timeoutMs']) {
      if (args[key] === undefined) continue
      if (args[key] === null) delete merged[key]
      else merged[key] = args[key]
    }
    if (args.enabled !== undefined) merged.enabled = args.enabled === true
    let next
    try {
      next = normalizeProfile({ ...merged, createdAt: current.createdAt, env: merged.env ?? {} }, Date.now(), current.id)
    } catch (error) {
      if (error instanceof HarnessError) throw new SquadError(error.code, error.message)
      throw error
    }
    if (next.name !== current.name && profiles.some((entry) => entry.id !== current.id && entry.name === next.name)) {
      throw new SquadError('duplicate-profile', 'a harness profile named "' + next.name + '" already exists')
    }
    persist({ ...ledger, harnessProfiles: profiles.map((entry) => (entry.id === current.id ? next : entry)) })
    return json({ ok: true, profile: next })
  }),
}

const harnessRemoveTool = {
  name: 'harness_profile_remove',
  description: 'Remove one harness profile. Requires confirm: true, and refuses while a squad member or a squad Lead still references it, naming every reference.',
  parameters: object({
    profileId: str('Profile id or unique profile name.'),
    confirm: bool('Must be true.'),
  }),
  meta: DESTRUCTIVE_META,
  execute: guarded('harness_profile_remove', async (args) => {
    if (args.confirm !== true) throw new SquadError('confirm-required', 'pass confirm: true to remove a harness profile')
    const ledger = readLedger()
    const profiles = harnessProfilesOf(ledger)
    let current
    try {
      current = resolveProfile(profiles, args.profileId)
    } catch (error) {
      if (error instanceof HarnessError) throw new SquadError(error.code, error.message)
      throw error
    }
    const references = []
    for (const squad of ledger.squads) {
      if (squad.leadHarness === current.id || squad.leadHarness === current.name) references.push(squad.name + ' / Lead')
      for (const member of squad.members ?? []) {
        if (member.harness === current.id || member.harness === current.name) references.push(squad.name + ' / ' + member.name)
      }
    }
    if (references.length > 0) {
      throw new SquadError('harness-in-use', 'still referenced by ' + references.join(', ') + '; clear those references first')
    }
    persist({ ...ledger, harnessProfiles: profiles.filter((entry) => entry.id !== current.id) })
    return json({ ok: true, deleted: { id: current.id, name: current.name, adapter: current.adapter } })
  }),
}


const runsTool = {
  name: 'squads_runs',
  description:
    'Read the recorded run history: member runs, whole-squad runs and delegations, newest first, with kind, phase, target, harness, exit code, duration and bounded output tails. Filter by squad, kind or phase. Read-only, and it is the way an awaiting-launch run is found again.',
  parameters: object({
    squadId: optStr('Only runs of this squad id or name.'),
    kind: { ...enumeration(['member', 'squad', 'delegation', 'harness-delegation'], 'Only runs of this kind.'), [Optional]: 'Optional' },
    phase: { ...enumeration(['awaiting-launch', 'settled', 'failed'], 'Only runs in this phase.'), [Optional]: 'Optional' },
    limit: { ...({ [Kind]: 'Integer', type: 'integer', minimum: 1, maximum: 100, description: 'How many runs to return (default 20).' }), [Optional]: 'Optional' },
  }),
  meta: READ_META,
  execute: guarded('squads_runs', async (args) => {
    const ledger = readLedger()
    const squads = sortSquads(ledger.squads)
    const squadRef = optionalText(args.squadId, 'squadId', 200)
    const squad = squadRef === undefined ? undefined : findSquad(squads, squadRef)
    const limit = Number.isInteger(args.limit) ? Math.min(100, Math.max(1, args.limit)) : 20
    const runs = ledger.runs
      .filter((run) => squad === undefined || run.squadId === squad.id || run.squadName === squad.name || run.squadName === squadRef)
      .filter((run) => args.kind === undefined || run.kind === args.kind)
      .filter((run) => args.phase === undefined || run.phase === args.phase)
      .sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0))
    return json({
      count: runs.length,
      pending: ledger.runs.filter((run) => run.phase === 'awaiting-launch').length,
      runs: runs.slice(0, limit).map((run) => ({
        id: run.id,
        kind: run.kind,
        phase: run.phase,
        ...(run.squadName === undefined ? {} : { squadName: run.squadName }),
        ...(run.memberName === undefined ? {} : { memberName: run.memberName }),
        ...(run.teammate === undefined ? {} : { teammate: run.teammate }),
        ...(run.harness === undefined ? {} : { harness: run.harness }),
        ...(run.goal === undefined ? {} : { goal: run.goal }),
        ...(typeof run.execution?.exitCode === 'number' ? { exitCode: run.execution.exitCode } : {}),
        ...(typeof run.execution?.durationMs === 'number' ? { durationMs: run.execution.durationMs } : {}),
        ...(run.settlement === undefined ? {} : { settlement: run.settlement }),
        createdAt: run.createdAt,
      })),
    })
  }),
}

const settleRunTool = {
  name: 'squads_settle_run',
  description:
    'Settle a run this plugin could not start itself: a host member, host Lead or host delegation stays in phase awaiting-launch, and this records the outcome the caller observed, so the run history is complete and the pending count clears. A harness run that already executed is refused as already settled.',
  parameters: object({
    runId: str('Run id from squads_run_member, squads_run_squad, agents_delegate or squads_runs.'),
    outcome: enumeration(['succeeded', 'failed'], 'What the caller observed.'),
    summary: optStr('What happened, at most 4000 characters.'),
  }),
  meta: WRITE_META,
  execute: guarded('squads_settle_run', async (args) => {
    const runId = requireName(args.runId, 'runId')
    const ledger = readLedger()
    const run = ledger.runs.find((entry) => entry.id === runId)
    if (run === undefined) throw new SquadError('run-missing', 'no run matches "' + runId + '"')
    if (run.phase !== 'awaiting-launch') throw new SquadError('run-settled', 'run ' + runId + ' is already ' + run.phase)
    const now = Date.now()
    const settled = {
      ...run,
      phase: args.outcome === 'succeeded' ? 'settled' : 'failed',
      settlement: { at: now, outcome: args.outcome, summary: (optionalText(args.summary, 'summary', 4000) ?? '').slice(0, 4000), by: 'caller' },
      updatedAt: now,
    }
    persist({ ...ledger, runs: ledger.runs.map((entry) => (entry.id === runId ? settled : entry)) })
    return json({ ok: true, run: { id: settled.id, kind: settled.kind, phase: settled.phase, settlement: settled.settlement } })
  }),
}


/** The read-only snapshot the client panel queries; never writes and never runs anything. */
function panelView() {
  let ledger
  try {
    ledger = readLedger()
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error), squads: [], operations: [], runs: [], counts: { squads: 0, operations: 0, pendingRuns: 0 } }
  }
  const squads = sortSquads(ledger.squads)
  return {
    ok: true,
    squads: squads.map((squad) => ({
      id: squad.id,
      name: squad.name,
      ...(squad.workspace === undefined ? {} : { workspace: squad.workspace }),
      lead: squad.leadHarness !== undefined ? 'harness:' + squad.leadHarness : squad.leadPreset ?? 'caller',
      members: squad.members.map((member) => ({
        name: member.name,
        runtime: runtimeOf(member),
        ...(member.harness === undefined ? {} : { harness: member.harness }),
        ...(member.preset === undefined ? {} : { preset: member.preset }),
        ...(member.permission === undefined ? {} : { permission: member.permission }),
        ...(member.model === undefined ? {} : { model: member.model }),
      })),
    })),
    operations: [...ledger.operations].reverse().slice(0, 10).map((entry) => ({
      id: entry.id,
      formation: entry.formation,
      phase: entry.state?.phase ?? 'planned',
      task: entry.task,
      step: (entry.state?.currentStepIndex ?? 0) + '/' + (Array.isArray(entry.steps) ? entry.steps.length : 0),
      reviewer: entry.reviewer?.name ?? null,
      lessons: Array.isArray(entry.state?.lessons) ? entry.state.lessons.length : 0,
    })),
    runs: [...ledger.runs].sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0)).slice(0, 10).map((run) => ({
      id: run.id,
      kind: run.kind,
      phase: run.phase,
      target: run.memberName ?? run.teammate ?? run.squadName ?? run.harness ?? '',
      ...(typeof run.execution?.exitCode === 'number' ? { exitCode: run.execution.exitCode } : {}),
      at: run.createdAt,
    })),
    counts: {
      squads: ledger.squads.length,
      operations: ledger.operations.length,
      pendingRuns: ledger.runs.filter((run) => run.phase === 'awaiting-launch').length,
    },
    tools: SQUAD_TOOL_NAMES,
    presets: FORMATIONS.map((entry) => ({ id: entry.id, play: entry.play, defaultEngineerCount: entry.defaultEngineerCount })),
    permissions: PERMISSION_HINTS,
  }
}

const PANEL_QUERY = {
  name: 'agents.squads',
  kind: 'query',
  scope: 'profile',
  timeoutMs: 2000,
  maxResultBytes: 65536,
  inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  outputSchema: { type: 'object', additionalProperties: true },
  handler: () => panelView(),
}

export const SQUAD_TOOL_NAMES = [
  'squads_catalog',
  'squads_list',
  'squads_read',
  'squads_create',
  'squads_update',
  'squads_delete',
  'squad_member_add',
  'squad_member_update',
  'squad_member_remove',
  'squads_roster',
  'squads_delegation_plan',
  'squads_run_member',
  'squads_run_squad',
  'agents_delegate',
  'squad_formation_plan',
  'squad_formation_status',
  'squad_formation_step',
  'squad_formation_debrief',
  'squads_runs',
  'squads_settle_run',
  'harness_profiles',
  'harness_profile_add',
  'harness_profile_update',
  'harness_profile_remove',
]

export const SQUAD_TOOLS = [
  catalogTool,
  listTool,
  readTool,
  createTool,
  updateTool,
  deleteTool,
  memberAddTool,
  memberUpdateTool,
  memberRemoveTool,
  rosterTool,
  delegationTool,
  runMemberTool,
  runSquadTool,
  delegateTool,
  formationPlanTool,
  formationStatusTool,
  formationStepTool,
  formationDebriefTool,
  runsTool,
  settleRunTool,
  harnessListTool,
  harnessAddTool,
  harnessUpdateTool,
  harnessRemoveTool,
]

const SKILL_PATH = new URL('./skills/agent-squads/SKILL.md', import.meta.url)

/** The four formation playbooks the Lead reads while it drives one preset. */
export const FORMATION_SKILLS = [
  { name: 'formation-relay', description: 'Drive a relay formation: one engineer at a time, checked after every handoff.', path: new URL('./skills/formation-relay/SKILL.md', import.meta.url) },
  { name: 'formation-pincer', description: 'Drive a pincer formation: disjoint areas in parallel, then one whole review.', path: new URL('./skills/formation-pincer/SKILL.md', import.meta.url) },
  { name: 'formation-race', description: 'Drive a race formation: the same task to parallel attempts, then one comparison.', path: new URL('./skills/formation-race/SKILL.md', import.meta.url) },
  { name: 'formation-cover', description: 'Drive a cover formation: engineer step then reviewer check, never two unchecked steps.', path: new URL('./skills/formation-cover/SKILL.md', import.meta.url) },
]

const SKILL_DESCRIPTION =
  'Design a squad of reusable agent members with briefs and pins, run it by delegating each member with its brief verbatim, and drive a relay, pincer, race or cover formation through its gates.'

function registerSkill(ctx) {
  let body
  try {
    body = fs.readFileSync(SKILL_PATH, 'utf8')
  } catch {
    return false
  }
  ctx.skills.register({ name: 'agent-squads', description: SKILL_DESCRIPTION, body })
  return true
}

/** A one-line status surface: squads, open operations and runs that still await a launch. */
function statusLine() {
  try {
    const ledger = readLedger()
    const open = ledger.operations.filter((entry) => entry.state !== undefined && !isTerminal(entry.state.phase)).length
    const pending = ledger.runs.filter((entry) => entry.phase === 'awaiting-launch').length
    return { text: '小队 ' + ledger.squads.length + ' 支 · 编队进行中 ' + open + ' · 待启动 ' + pending, level: 'info' }
  } catch {
    return { text: '小队状态不可读', level: 'warn' }
  }
}

export function apply(ctx) {
  for (const tool of SQUAD_TOOLS) ctx.tools.register(tool)
  if (typeof ctx.services?.register !== 'function') {
    /* Declared in inject, so this only happens on a host that does not serve query services. */
    ctx.logger?.warn?.('[agh-agents] this host serves no query service surface; the Agent squads panel will report it as unavailable')
  } else {
    try {
      ctx.services.register(PANEL_QUERY)
    } catch (error) {
      /* The tools stay usable; the panel states that its query is unavailable instead of an empty view. */
      ctx.logger?.warn?.('[agh-agents] could not register the agents.squads query: ' + (error?.message ?? String(error)))
    }
  }
  registerSkill(ctx)
  for (const playbook of FORMATION_SKILLS) {
    try {
      ctx.skills.register({ name: playbook.name, description: playbook.description, body: fs.readFileSync(playbook.path, 'utf8') })
    } catch {
      /* A package without one playbook keeps the others. */
    }
  }
  try {
    ctx.slots?.register?.('status.line', () => statusLine())
  } catch {
    /* A host without the status slot keeps every tool. */
  }
}

export const agentSquads = {
  name: 'agh-agents',
  inject: ['tools', 'skills', 'slots', 'services'],
  apply,
}

export { ledgerPath }

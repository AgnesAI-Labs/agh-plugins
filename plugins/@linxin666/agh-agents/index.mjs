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
 * Launching a session or a CLI harness needs a host session runtime this plugin API does not
 * expose, so `squads_delegation_plan` emits the exact delegation instead of pretending to run it.
 */

import fs from 'node:fs'
import { ledgerDir, ledgerPath, ledgerStatus, nextId, readLedger, writeLedger } from './lib/ledger.mjs'
import path from 'node:path'
import os from 'node:os'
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
import { FORMATIONS, FORMATION_IDS, planFormation } from './lib/formation.mjs'
import { HARNESS_ADAPTERS, checkHarnessReference, harnessCatalog, readHarnesses, resolveHarness } from './lib/harness.mjs'
import { runHarnessTurn, startHarnessTurn } from './lib/harness-run.mjs'
import { answerBriefing, createOperation, debriefOperation, stepOperation } from './lib/formation-machine.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const str = (description, extra = {}) => ({ [Kind]: 'String', type: 'string', description, ...extra })
const optStr = (description, extra = {}) => ({ ...str(description, extra), [Optional]: 'Optional' })
const nullableStr = (description) => ({ ...str(`${description} Pass null to clear it.`), [Optional]: 'Optional', anyOf: [{ [Kind]: 'String', type: 'string' }, { [Kind]: 'Literal', type: 'null', const: null }] })
const bool = (description) => ({ [Kind]: 'Boolean', type: 'boolean', description })
const number = (description) => ({ [Kind]: 'Number', type: 'number', description })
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
  if (error && typeof error === 'object' && typeof error.code === 'string' && error.code.includes('-')) {
    return `${error.code}: ${error.message ?? String(error)}`
  }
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

/** A harness reference is only accepted when the optional harness ledger really serves it. */
/** Deployment catalog: an optional local override, then the profile AGH itself publishes. */
function readCatalog() {
  const file = path.join(ledgerDir(), 'catalog.json')
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return undefined
    return {
      path: file,
      presets: Array.isArray(parsed.presets) ? parsed.presets.filter((entry) => typeof entry === 'string') : [],
      models: Array.isArray(parsed.models)
        ? parsed.models.filter((entry) => entry && typeof entry.model === 'string').map((entry) => ({
            provider: typeof entry.provider === 'string' ? entry.provider : 'host',
            model: entry.model,
            ...(Array.isArray(entry.efforts) ? { efforts: entry.efforts.filter((effort) => typeof effort === 'string') } : {}),
          }))
        : [],
      workspaces: Array.isArray(parsed.workspaces)
        ? parsed.workspaces.filter((entry) => entry && typeof entry.id === 'string').map((entry) => ({ id: entry.id, ...(typeof entry.path === 'string' ? { path: entry.path } : {}) }))
        : [],
    }
  } catch {
    return undefined
  }
}

/** A pin is checked only against a catalog that actually publishes that list. */
function assertPresetPin(reference, label) {
  if (reference === undefined || reference === null || reference === '') return
  const catalog = readCatalog()
  if (catalog === undefined || catalog.presets.length === 0) return
  if (!catalog.presets.includes(reference)) throw new SquadError('preset-unknown', `${label} "${reference}" is not offered; offered presets: ${catalog.presets.join(', ')}`)
}

function assertModelPin(reference, label) {
  if (reference === undefined || reference === null || reference === '') return
  const catalog = readCatalog()
  if (catalog === undefined || catalog.models.length === 0) return
  const ids = catalog.models.map((entry) => entry.model)
  if (!ids.includes(reference) && !ids.includes(reference.split('/').pop())) {
    throw new SquadError('model-unknown', `${label} "${reference}" is not offered; offered models: ${ids.join(', ')}`)
  }
}

function assertWorkspacePin(reference) {
  const catalog = readCatalog()
  if (catalog === undefined || catalog.workspaces.length === 0) return
  if (!catalog.workspaces.some((entry) => entry.id === reference || entry.path === reference)) {
    throw new SquadError('workspace-unknown', `workspace "${reference}" is not offered; offered: ${catalog.workspaces.map((entry) => entry.id).join(', ')}`)
  }
}

function assertHarness(reference, label) {
  if (reference === undefined || reference === null) return
  const problem = checkHarnessReference(readHarnesses(), reference, label)
  if (problem !== undefined) throw new SquadError('harness-invalid', problem)
}

function assertMemberHarness(member) {
  if (member.harness !== undefined || runtimeOf(member) === 'harness') assertHarness(member.harness, 'harness')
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
    let readable = true
    try {
      const ledger = readLedger()
      counts = {
        squads: ledger.squads.length,
        members: ledger.squads.reduce((total, squad) => total + (Array.isArray(squad.members) ? squad.members.length : 0), 0),
        operations: ledger.operations.length,
      }
    } catch {
      readable = false
    }
    return json({
      ledger: { ...status, readable, ...counts },
      permissions: PERMISSION_HINTS,
      formations: FORMATIONS,
      limits: LIMITS,
      harness: harnessCatalog(),
      catalog: (() => {
        const catalog = readCatalog()
        if (catalog === undefined) return { available: false, note: 'no host catalog published; presets, model routes and workspaces are omitted and pins are not verified' }
        return catalog
      })(),
      runtime: {
        sessionLauncher: false,
        harnessLauncher: false,
        note: 'This plugin API serves tools and skills only. It records squads, validates harness profiles and composes the exact delegation; the harness subagent tools start the work.',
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
    assertPresetPin(draft.leadPreset, 'leadPreset')
    if (draft.workspace !== undefined) assertWorkspacePin(draft.workspace)
    const squad = createSquad(draft, now, nextId('sq', now))
    if (squad.leadHarness !== undefined) assertHarness(squad.leadHarness, 'leadHarness')
    const members = Array.isArray(args.members) ? args.members : []
    for (const entry of members) {
      if (squad.members.length >= LIMITS.membersPerSquad) {
        throw new SquadError('too-many-members', `a squad holds at most ${LIMITS.membersPerSquad} members`)
      }
      const member = createMember(memberDraft(entry ?? {}), squad.id, now, nextId('mb', now))
      assertMemberHarness(member)
      assertPresetPin(member.preset, 'preset')
      assertModelPin(member.model, 'model')
      squad.members.push(member)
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
    const member = createMember(memberDraft(args), squad.id, now, nextId('mb', now))
    assertMemberHarness(member)
    assertPresetPin(member.preset, 'preset')
    assertModelPin(member.model, 'model')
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
    const nextMember = applyMemberEdit(member, patch, now)
    assertMemberHarness(nextMember)
    assertPresetPin(nextMember.preset, 'preset')
    assertModelPin(nextMember.model, 'model')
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
        tool: 'subagent_spawn',
        arguments: {
          description: member.name,
          prompt,
          ...(suggestedName === undefined ? {} : { name: suggestedName }),
        },
        note:
          runtimeOf(member) === 'harness'
            ? 'A harness member runs outside the built-in subagent surface; start it with that profile command instead, opening the prompt with the brief.'
            : 'The teammate inherits the caller permission; the member permission is a statement, not a grant.',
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

function extraCandidate(reference) {
  const raw = String(reference ?? '').trim()
  if (raw === '') return undefined
  const harnessId = raw.startsWith('harness:') ? raw.slice('harness:'.length).trim() : ''
  if (harnessId === '') return undefined
  return { target: `harness:${harnessId}`, name: harnessId, runtime: 'harness', harness: harnessId }
}

const MAX_OPERATIONS = 200

/** Materialize caller-supplied playbook skills into the private formation root only. */
function materializePrivateSkills(specs) {
  if (!Array.isArray(specs) || specs.length === 0) return []
  const root = path.join(ledgerDir(), 'private-skills')
  const written = []
  for (const spec of specs) {
    const name = typeof spec?.name === 'string' ? spec.name.trim() : ''
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) {
      throw new SquadError('invalid-skill', `skill name "${name}" must be lowercase kebab-case, 1-64 characters`)
    }
    if (typeof spec.content !== 'string' || spec.content.trim() === '') {
      throw new SquadError('invalid-skill', `skill "${name}" needs non-empty SKILL.md content`)
    }
    if (Buffer.byteLength(spec.content, 'utf8') > 200_000) {
      throw new SquadError('invalid-skill', `skill "${name}" content exceeds the 200000-byte cap`)
    }
    const dir = path.join(root, name)
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'SKILL.md')
    fs.writeFileSync(file, spec.content, 'utf8')
    written.push({ name, path: file })
  }
  return written
}

const formationPlanTool = {
  name: 'squads_formation_plan',
  description:
    'Plan a formation for one task: relay, pincer, race or cover. Records the operation and returns its numbered steps, each naming the exact member to start. The reviewer is chosen so its agent differs from the first engineer when one is available, and the plan says so when it cannot be.',
  parameters: object({
    formation: enumeration(FORMATION_IDS, 'Formation preset.'),
    task: str('The task every step serves.'),
    squadId: optStr('Squad whose members are the candidates.'),
    candidates: { ...array(str('Extra candidate, either a squad member id or harness:<profileId>.'), 'Candidate pool instead of the squad roster.'), [Optional]: 'Optional' },
    reviewerTarget: optStr('Reviewer target or member name. Omit to let the planner choose a heterogeneous reviewer.'),
    areas: { ...array(str('One distinct area per engineer, in candidate order.'), 'Pincer areas.'), [Optional]: 'Optional' },
    objectives: { ...array(object({
      name: optStr('Objective label.'),
      dir: optStr('Directory relative to the workspace root; absolute paths and ".." are refused.'),
      command: str('Shell command that exits 0 when the objective holds.'),
      timeoutMs: { ...number('Timeout in milliseconds, 1000 to 600000.'), [Optional]: 'Optional' },
    }), 'Test objectives the debrief runs for real.'), [Optional]: 'Optional' },
    confirmBriefing: optBool('Open in briefing and wait for a human Go. Defaults to true; false waives the confirmation.'),
    budgetCny: { ...number('Optional CNY cap; spend is unmeasurable here and reported as such.'), [Optional]: 'Optional' },
    budgetTokens: { ...number('Optional token cap; spend is unmeasurable here and reported as such.'), [Optional]: 'Optional' },
    cwd: optStr('Workspace root the objectives run inside.'),
    engineerTargets: { ...array(str('Engineer target or name.'), 'Engineers to use, in order.'), [Optional]: 'Optional' },
    engineerCount: { ...number('How many engineers to use.'), [Optional]: 'Optional' },
    scoutTarget: optStr('Target that scouts the ground before any engineer starts.'),
    maxRework: { ...number('How many rework rounds a reviewer may ask for.'), [Optional]: 'Optional' },
    timeoutMs: { ...number('Default objective timeout in milliseconds.'), [Optional]: 'Optional' },
    skills: { ...array(object({ name: str('Skill name, lowercase kebab-case.'), content: str('SKILL.md body.') }), 'Private playbook skills materialized for this operation.'), [Optional]: 'Optional' },
  }),
  meta: WRITE_META,
  execute: guarded('squads_formation_plan', async (args) => {
    const task = requireName(args.task, 'task')
    if (task.length > LIMITS.taskCharacters) {
      throw new SquadError('too-long', `task is ${task.length} characters, over the ${LIMITS.taskCharacters}-character cap`)
    }
    const objectives = []
    if (Array.isArray(args.objectives)) {
      for (const entry of args.objectives) {
        if (entry === null || typeof entry !== 'object' || typeof entry.command !== 'string' || entry.command.trim() === '') {
          throw new SquadError('invalid-objective', 'every objective needs a command')
        }
        objectives.push({
          command: entry.command.trim(),
          ...(typeof entry.name === 'string' && entry.name.trim() !== '' ? { name: entry.name.trim() } : {}),
          ...(typeof entry.dir === 'string' && entry.dir.trim() !== '' ? { dir: entry.dir.trim() } : {}),
          ...(typeof entry.timeoutMs === 'number' ? { timeoutMs: entry.timeoutMs } : {}),
        })
      }
    }
    const privateSkills = materializePrivateSkills(args.skills)
    const ledger = readLedger()
    const squads = sortSquads(ledger.squads)
    let candidates = []
    const squadRef = optionalText(args.squadId, 'squadId', 200)
    const squad = squadRef === undefined ? undefined : findSquad(squads, squadRef)
    const extra = Array.isArray(args.candidates) ? args.candidates : []
    if (extra.length > 0) {
      for (const reference of extra) {
        if (reference !== null && typeof reference === 'object') {
          const entry = reference
          const name = optionalText(entry.name, 'name', LIMITS.nameCharacters)
          const target = optionalText(entry.target, 'target', 200) ?? name
          if (target === undefined) throw new SquadError('candidate-missing', 'a candidate object needs a target or a name')
          candidates.push({
            target,
            name: name ?? target,
            runtime: entry.runtime === 'harness' ? 'harness' : 'host',
            ...(typeof entry.harness === 'string' ? { harness: entry.harness } : {}),
            ...(typeof entry.adapter === 'string' ? { adapter: entry.adapter } : {}),
            ...(typeof entry.preset === 'string' ? { preset: entry.preset } : {}),
            ...(typeof entry.model === 'string' ? { model: entry.model } : {}),
            ...(typeof entry.area === 'string' ? { area: entry.area } : {}),
            ...(typeof entry.brief === 'string' ? { brief: entry.brief } : {}),
          })
          continue
        }
        const harness = extraCandidate(reference)
        if (harness !== undefined) {
          candidates.push(harness)
          continue
        }
        if (squad === undefined) {
          throw new SquadError('candidate-missing', `candidate "${reference}" is not an enabled harness reference and no squad was given`)
        }
        candidates.push(candidateOf(squad, findMember(squad, reference), squads))
      }
    } else if (squad !== undefined) {
      candidates = squad.members.map((member) => candidateOf(squad, member, squads))
    }
    if (candidates.length === 0) {
      throw new SquadError('no-candidates', 'a formation needs at least one candidate: pass squadId, or candidates with harness:<profileId> references')
    }
    const now = Date.now()
    const operationId = nextId('op', now)
    const plan = planFormation({
      id: operationId,
      formation: args.formation,
      task,
      candidates,
      reviewerTarget: optionalText(args.reviewerTarget, 'reviewerTarget', 200),
      engineerTargets: Array.isArray(args.engineerTargets) ? args.engineerTargets.filter((entry) => typeof entry === 'string') : undefined,
      engineerCount: Number.isInteger(args.engineerCount) ? args.engineerCount : undefined,
      scoutTarget: optionalText(args.scoutTarget, 'scoutTarget', 200),
      areas: Array.isArray(args.areas) ? args.areas.filter((entry) => typeof entry === 'string') : undefined,
      maxRework: Number.isInteger(args.maxRework) ? args.maxRework : undefined,
      timeoutMs: Number.isFinite(args.timeoutMs) ? args.timeoutMs : undefined,
      operationId,
    })
    const operation = createOperation({
      plan,
      task,
      squadId: squad?.id,
      squadName: squad?.name,
      candidates,
      confirmBriefing: args.confirmBriefing,
      objectives,
      budgetCny: typeof args.budgetCny === 'number' ? args.budgetCny : undefined,
      budgetTokens: typeof args.budgetTokens === 'number' ? args.budgetTokens : undefined,
      cwd: optionalText(args.cwd, 'cwd', 4096),
      workspaceRoot: optionalText(args.cwd, 'cwd', 4096) ?? squad?.workspace,
      askId: args.confirmBriefing === false ? undefined : `ask_${operationId}`,
      skills: privateSkills,
      now,
    })
    const operations = [...ledger.operations, operation].slice(-MAX_OPERATIONS)
    persist({ ...ledger, operations })
    return json({ ok: true, operation, privateSkills, briefing: rosterText(squad ?? { name: operation.squadName ?? 'adhoc', members: [], id: operationId }, squads, { goal: task }), plan })
  }),
}

const formationStatusTool = {
  name: 'squads_formation_status',
  description: 'Read one recorded formation operation by id, or list the recent ones with their phase, formation, step count and reviewer. Read-only.',
  parameters: object({ operationId: optStr('Operation id. Omit to list the recorded operations.') }),
  meta: READ_META,
  execute: guarded('squads_formation_status', async (args) => {
    const ledger = readLedger()
    const ref = optionalText(args.operationId, 'operationId', 200)
    if (ref !== undefined) {
      const operation = ledger.operations.find((entry) => entry.id === ref)
      if (operation === undefined) throw new SquadError('operation-missing', `no formation operation matches "${ref}"`)
      return json({ operation })
    }
    return json({
      count: ledger.operations.length,
      formations: FORMATIONS.map((entry) => ({ id: entry.id, label: entry.label, summary: entry.summary })),
      operations: [...ledger.operations].reverse().slice(0, 20).map((entry) => ({
        id: entry.id,
        formation: entry.formation,
        phase: entry.phase,
        task: entry.task,
        squadName: entry.squadName ?? null,
        stepCount: Array.isArray(entry.steps) ? entry.steps.length : 0,
        reviewer: entry.reviewer ?? null,
        reviewerHeterogeneous: entry.reviewerHeterogeneous === true,
        createdAt: entry.createdAt,
      })),
    })
  }),
}

function findRunTarget(squads, reference) {
  const raw = String(reference ?? '').trim()
  if (raw === '') throw new SquadError('target-missing', 'target is required')
  const profiles = readHarnesses()
  if (raw.startsWith('harness:')) {
    const { profile, adapter } = resolveHarness(profiles, raw.slice('harness:'.length))
    return { kind: 'harness', target: `harness:${profile.id}`, name: profile.name, profile, adapter }
  }
  const byHarness = profiles.filter((profile) => profile.id === raw || profile.name === raw)
  if (byHarness.length === 1) {
    const { profile, adapter } = resolveHarness(profiles, raw)
    return { kind: 'harness', target: `harness:${profile.id}`, name: profile.name, profile, adapter }
  }
  const qualified = raw.includes(' / ') ? raw.split(' / ') : undefined
  if (qualified !== undefined && qualified.length === 2) {
    const squad = findSquad(squads, qualified[0])
    const member = findMember(squad, qualified[1])
    return { kind: 'member', squad, member, target: memberHandle(squad, member, squads) }
  }
  const memberMatches = []
  for (const squad of squads) {
    for (const member of squad.members) {
      if (member.id === raw) return { kind: 'member', squad, member, target: memberHandle(squad, member, squads) }
      if (member.name === raw) memberMatches.push({ squad, member })
    }
  }
  if (memberMatches.length === 1) {
    const { squad, member } = memberMatches[0]
    return { kind: 'member', squad, member, target: memberHandle(squad, member, squads) }
  }
  if (memberMatches.length > 1) throw new SquadError('target-ambiguous', `"${raw}" names ${memberMatches.length} members; qualify it as "<squad> / <member>"`)
  throw new SquadError('target-missing', `no squad member or harness profile matches "${raw}"`)
}

function activationFor(resolved, prompt) {
  if (resolved.kind === 'harness') {
    return {
      tool: `subagent_${resolved.profile.id.replace(/-/g, '_')}`,
      arguments: { description: resolved.member?.name ?? resolved.profile.name, prompt },
      note: 'The harness profile runs outside the built-in session runtime; start it with this profile tool, whose prompt opens with the member brief.',
    }
  }
  const member = resolved.member
  return {
    tool: 'subagent_spawn',
    arguments: {
      description: member.name,
      prompt,
      ...(member.model === undefined ? {} : { model: member.model }),
      ...(member.reasoningEffort === undefined ? {} : { reasoning_effort: member.reasoningEffort }),
    },
    note: 'The teammate inherits the caller permission; the member permission is a statement, not a grant the plugin can apply.',
  }
}

const delegateTool = {
  name: 'agents_delegate',
  description:
    'Start one squad member or enabled harness profile as a teammate of the calling session. Validates the target and its harness adapter, opens the prompt with the member brief verbatim, appends the task, and returns the exact subagent call this runtime makes.',
  parameters: object({
    target: str('Member id, unique member name, "<squad> / <member>" handle, or "harness:<profileId>".'),
    prompt: str('The concrete task; the member brief is prepended verbatim.'),
    name: optStr('Optional teammate name to request.'),
    description: optStr('Optional teammate label; defaults to the member name.'),
  }),
  meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
  execute: guarded('agents_delegate', async (args) => {
    const ledger = readLedger()
    const squads = sortSquads(ledger.squads)
    const task = requireName(args.prompt, 'prompt')
    if (task.length > LIMITS.taskCharacters) throw new SquadError('too-long', `prompt is ${task.length} characters, over the ${LIMITS.taskCharacters}-character cap`)
    const resolved = findRunTarget(squads, args.target)
    const now = Date.now()
    if (resolved.kind === 'harness') {
      const { profile } = resolveHarness(readHarnesses(), resolved.profile.id)
      const runId = nextId('run', now)
      const name = optionalText(args.name, 'name', LIMITS.nameCharacters) ?? profile.name
      const run = {
        id: runId,
        kind: 'activation',
        status: 'running',
        harness: profile.id,
        name,
        target: `harness:${profile.id}`,
        prompt: task,
        ...(args.description === undefined ? {} : { description: optionalText(args.description, 'description', LIMITS.descriptionCharacters) }),
        createdAt: now,
      }
      pushRun(ledger, run)
      startHarnessTurn(profile, task, { cwd: profile.cwd }, (outcome) => settleRun(runId, outcome))
      return json({ kind: 'activation', name, runId, target: `harness:${profile.id}`, harness: profile.id })
    }
    const member = resolved.member
    const prompt = `${memberBriefPrompt(resolved.squad, member)}\n\nTask: ${task}`
    const name = optionalText(args.name, 'name', LIMITS.nameCharacters) ?? member.name
    const runId = nextId('run', now)
    const run = {
      id: runId,
      kind: 'activation',
      status: 'awaiting-session',
      unsupported: 'session-runtime',
      memberId: member.id,
      squadId: resolved.squad.id,
      name,
      target: resolved.target,
      createdAt: now,
    }
    pushRun(ledger, run)
    const launch = activationFor(resolved, prompt)
    const label = optionalText(args.description, 'description', LIMITS.descriptionCharacters)
    if (label !== undefined) launch.arguments.description = label
    return json({
      kind: 'activation',
      ok: false,
      name,
      runId,
      target: resolved.target,
      prompt,
      launch,
      reason: 'session-runtime-unavailable: no session runtime is exposed to this plugin, so the teammate session must be opened by the host subagent surface with this launch object.',
    })
  }),
}

/** Settle a background activation run without losing concurrent ledger changes. */
function settleRun(runId, outcome) {
  try {
    const ledger = readLedger()
    const runs = Array.isArray(ledger.runs) ? ledger.runs : []
    const next = runs.map((run) => (run.id === runId
      ? {
          ...run,
          status: outcome.exitCode === 0 ? 'settled' : 'failed',
          exitCode: outcome.exitCode,
          elapsedMs: outcome.elapsedMs,
          ...(outcome.timedOut ? { timedOut: true } : {}),
          stdout: outcome.stdout ?? '',
          stderr: outcome.stderr ?? '',
          settledAt: Date.now(),
        }
      : run))
    persist({ ...ledger, runs: next })
  } catch {
    // A failed settlement never crashes the host process.
  }
}

function pushRun(ledger, run) {
  const runs = Array.isArray(ledger.runs) ? ledger.runs : []
  const next = [...runs, run].slice(-200)
  ledger.runs = next
  persist(ledger)
  return next
}

const runMemberTool = {
  name: 'squads_run_member',
  description:
    'Run one squad member for real. A harness member resolves its CLI profile and runs one non-interactive turn, settling the run on the CLI exit code. A host member has no session runtime in this plugin API, so it is recorded as awaiting a session and its startup text is returned.',
  parameters: object({
    squadId: str('Squad id or unique squad name.'),
    memberId: str('Member id, or a member name unique inside that squad.'),
    firstMessage: optStr('Optional first message after the brief.'),
    cwd: optStr('Working directory for a harness run.'),
    timeoutMs: { ...number('Harness timeout in milliseconds.'), [Optional]: 'Optional' },
  }),
  meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
  execute: guarded('squads_run_member', async (args) => {
    const ledger = readLedger()
    const squads = sortSquads(ledger.squads)
    const squad = findSquad(squads, args.squadId)
    const member = findMember(squad, args.memberId)
    assertMemberHarness(member)
    const first = optionalText(args.firstMessage, 'firstMessage', LIMITS.taskCharacters)
    const prompt = `${memberBriefPrompt(squad, member)}${first === undefined ? '' : `\n\n${first}`}`
    const now = Date.now()
    const base = {
      id: nextId('run', now),
      kind: 'member',
      squadId: squad.id,
      memberId: member.id,
      memberName: member.name,
      runtime: runtimeOf(member),
      createdAt: now,
    }
    if (runtimeOf(member) === 'harness') {
      const { profile } = resolveHarness(readHarnesses(), member.harness)
      const result = runHarnessTurn(profile, prompt, { cwd: optionalText(args.cwd, 'cwd', 4096) ?? profile.cwd, timeoutMs: args.timeoutMs })
      const run = {
        ...base,
        harness: profile.id,
        status: result.exitCode === 0 ? 'settled' : 'failed',
        exitCode: result.exitCode,
        elapsedMs: result.elapsedMs,
        ...(result.timedOut ? { timedOut: true } : {}),
        stdout: result.stdout,
        stderr: result.stderr,
      }
      pushRun(ledger, run)
      return json({ ok: result.exitCode === 0, run, prompt, command: result.command })
    }
    const run = { ...base, status: 'awaiting-session', unsupported: 'session-runtime' }
    pushRun(ledger, run)
    return json({
      ok: false,
      run,
      prompt,
      reason: 'session-runtime-unavailable: this plugin API registers tools and skills but exposes no session or subagent runtime, so a host member session cannot be opened here. The startup text is returned for the host subagent surface to start it.',
    })
  }),
}

const runSquadTool = {
  name: 'squads_run_squad',
  description:
    'Start a whole squad: records a run for its Lead, returns the roster the Lead reads (goal, every member with its full brief) and the delegation contract. A harness Lead gets a prompt naming the squad, goal and roster.',
  parameters: object({
    squadId: str('Squad id or unique squad name.'),
    goal: optStr('Goal this run serves.'),
    firstMessage: optStr('Optional first message for the Lead.'),
  }),
  meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
  execute: guarded('squads_run_squad', async (args) => {
    const ledger = readLedger()
    const squads = sortSquads(ledger.squads)
    const squad = findSquad(squads, args.squadId)
    if (squad.leadHarness !== undefined) assertHarness(squad.leadHarness, 'leadHarness')
    const goal = optionalText(args.goal, 'goal', LIMITS.taskCharacters)
    const first = optionalText(args.firstMessage, 'firstMessage', LIMITS.taskCharacters)
    const now = Date.now()
    const run = {
      id: nextId('run', now),
      kind: 'squad',
      squadId: squad.id,
      status: squad.leadHarness === undefined ? 'awaiting-session' : 'running',
      ...(squad.leadPreset === undefined ? {} : { leadPreset: squad.leadPreset }),
      ...(squad.leadHarness === undefined ? {} : { harness: squad.leadHarness }),
      ...(goal === undefined ? {} : { goal }),
      createdAt: now,
    }
    pushRun(ledger, run)
    const roster = rosterText(squad, squads, goal === undefined ? {} : { goal })
    const prompt = `${roster}${first === undefined ? '' : `\n\n${first}`}`
    if (squad.leadHarness !== undefined) {
      const { profile } = resolveHarness(readHarnesses(), squad.leadHarness)
      const result = runHarnessTurn(profile, prompt, { cwd: squad.workspace ?? profile.cwd })
      const settled = {
        ...run,
        status: result.exitCode === 0 ? 'settled' : 'failed',
        exitCode: result.exitCode,
        elapsedMs: result.elapsedMs,
        ...(result.timedOut ? { timedOut: true } : {}),
      }
      const runs = (ledger.runs ?? []).map((entry) => (entry.id === run.id ? settled : entry))
      persist({ ...ledger, runs })
      return json({ ok: result.exitCode === 0, run: settled, lead: { runtime: 'harness', harness: profile.id }, prompt, command: result.command })
    }
    return json({
      ok: false,
      run,
      lead: { runtime: 'host', preset: squad.leadPreset ?? null },
      roster,
      prompt,
      reason: 'session-runtime-unavailable: no session runtime is exposed to this plugin, so the Lead session must be opened by the host subagent surface with this roster as its prompt.',
    })
  }),
}

const formationStepTool = {
  name: 'squad_formation_step',
  description:
    'Advance one formation operation: claim planned slots, record slot reports and lessons, answer the briefing gate with go or end, or pause, resume and end the operation. A claim outside the gate is refused instead of silently allowed.',
  parameters: object({
    operationId: str('Formation operation id.'),
    action: enumeration(['next', 'start', 'claim', 'report', 'lesson', 'answer', 'pause', 'resume', 'end'], 'Step action; defaults to claim.'),
    slotKeys: { ...array(str('Planned slot keys to claim.'), 'Slots to claim.'), [Optional]: 'Optional' },
    reports: { ...array(object({
      slotKey: str('Slot that reported.'),
      ok: bool('Whether the slot met its step.'),
      summary: str('What the slot did and what it showed.'),
      lost: optBool('Mark the report as a lost attempt.'),
    }), 'Slot reports.'), [Optional]: 'Optional' },
    text: optStr('Free text: a lesson, a pause reason or an end note.'),
    target: optStr('Agent target that claims the slots.'),
    lost: optStr('A lesson learned from a lost attempt.'),
    answer: enumeration(['go', 'end'], 'Expected briefing answer; the operation advances only when a human approval record matches it.'),
  }),
  meta: WRITE_META,
  execute: guarded('squad_formation_step', async (args) => {
    const ledger = readLedger()
    const operation = ledger.operations.find((entry) => entry.id === args.operationId)
    if (operation === undefined) throw new SquadError('operation-missing', `no formation operation matches "${args.operationId}"`)
    const now = Date.now()
    let result
    if (args.action === 'answer') {
      const approvalFile = path.join(ledgerDir(), 'briefing', `${operation.askId ?? operation.id}.json`)
      let approval
      try {
        approval = JSON.parse(fs.readFileSync(approvalFile, 'utf8'))
      } catch {
        approval = undefined
      }
      result = answerBriefing(operation, approval, now)
    } else {
      result = stepOperation(operation, args, now)
    }
    ledger.operations = ledger.operations.map((entry) => (entry.id === operation.id ? result.operation : entry))
    persist(ledger)
    return json({
      ok: true,
      operation: result.operation,
      action: result.action,
      message: result.message,
      ...(result.allowed === undefined ? {} : { allowed: result.allowed }),
      ...(result.slots === undefined ? {} : { slots: result.slots }),
      ...(result.lesson === undefined ? {} : { lesson: result.lesson }),
    })
  }),
}

const formationDebriefTool = {
  name: 'squad_formation_debrief',
  description:
    'Run every test objective of a formation operation for real inside the workspace, return bounded output tails and exit codes, record failure lessons, and mark the operation won only when every objective exited 0 (or signoff with no objectives).',
  parameters: object({
    operationId: str('Formation operation id.'),
    signoff: optBool('Accept a run with no objectives as won. Never overrides a failing or unrun objective.'),
    timeoutMs: { ...number('Per-objective timeout in milliseconds, 1000 to 600000.'), [Optional]: 'Optional' },
  }),
  meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
  execute: guarded('squad_formation_debrief', async (args) => {
    const ledger = readLedger()
    const operation = ledger.operations.find((entry) => entry.id === args.operationId)
    if (operation === undefined) throw new SquadError('operation-missing', `no formation operation matches "${args.operationId}"`)
    const result = debriefOperation(operation, { signoff: args.signoff === true, timeoutMs: args.timeoutMs }, Date.now())
    ledger.operations = ledger.operations.map((entry) => (entry.id === operation.id ? operation : entry))
    persist(ledger)
    return json({ ok: true, operation: { id: operation.id, phase: operation.phase, won: operation.won === true, lessons: operation.lessons ?? [] }, ...result })
  }),
}

const runsTool = {
  name: 'squads_runs',
  description: 'List recorded squad, member and activation runs newest first, with their status, harness, exit code and elapsed time. Read-only.',
  parameters: object({
    runId: optStr('One run id.'),
    status: optStr('Only runs with this status.'),
    limit: { ...number('How many runs, 1 to 200.'), [Optional]: 'Optional' },
  }),
  meta: READ_META,
  execute: guarded('squads_runs', async (args) => {
    const ledger = readLedger()
    const runs = Array.isArray(ledger.runs) ? ledger.runs : []
    const one = optionalText(args.runId, 'runId', 200)
    if (one !== undefined) {
      const run = runs.find((entry) => entry.id === one)
      if (run === undefined) throw new SquadError('run-missing', `no run matches "${one}"`)
      return json({ run })
    }
    const status = optionalText(args.status, 'status', 40)
    const limit = Number.isInteger(args.limit) ? Math.min(Math.max(args.limit, 1), 200) : 50
    const filtered = [...runs].reverse().filter((run) => status === undefined || run.status === status)
    return json({ count: filtered.length, runs: filtered.slice(0, limit) })
  }),
}

const runSettleTool = {
  name: 'squads_run_settle',
  description: 'Settle a run that no process can observe, such as a host-Lead run awaiting a session: marks it settled or failed with a note. Requires runId and status.',
  parameters: object({
    runId: str('Run id.'),
    status: enumeration(['settled', 'failed'], 'Final status.'),
    note: optStr('Why it settled.'),
  }),
  meta: WRITE_META,
  execute: guarded('squads_run_settle', async (args) => {
    const ledger = readLedger()
    const runs = Array.isArray(ledger.runs) ? ledger.runs : []
    const run = runs.find((entry) => entry.id === args.runId)
    if (run === undefined) throw new SquadError('run-missing', `no run matches "${args.runId}"`)
    const next = { ...run, status: args.status, settledAt: Date.now(), ...(args.note === undefined ? {} : { note: String(args.note).slice(0, 800) }) }
    persist({ ...ledger, runs: runs.map((entry) => (entry.id === run.id ? next : entry)) })
    return json({ ok: true, run: next })
  }),
}

const catalogSetTool = {
  name: 'squads_catalog_set',
  description: 'Publish the deployment catalog this package validates pins against: the presets, model routes with reasoning efforts and workspaces the host deployment offers. Writes <AGH_HOME>/agent-squads/catalog.json atomically; an omitted list is left unchanged.',
  parameters: object({
    presets: { ...array(str('Preset id.'), 'Offered presets.'), [Optional]: 'Optional' },
    models: { ...array(object({
      model: str('Model id.'),
      provider: optStr('Route or provider label.'),
      efforts: { ...array(str('Reasoning effort id.'), 'Reasoning efforts this model offers.'), [Optional]: 'Optional' },
    }), 'Offered model routes.'), [Optional]: 'Optional' },
    workspaces: { ...array(object({ id: str('Workspace id.'), path: optStr('Workspace directory.') }), 'Offered workspaces.'), [Optional]: 'Optional' },
    replace: optBool('Replace every list instead of merging ids.'),
  }),
  meta: WRITE_META,
  execute: guarded('squads_catalog_set', async (args) => {
    const file = path.join(ledgerDir(), 'catalog.json')
    let current = { presets: [], models: [], workspaces: [] }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (parsed !== null && typeof parsed === 'object') current = { presets: current.presets, models: current.models, workspaces: current.workspaces, ...parsed }
    } catch {
      // A missing or damaged override is replaced by a valid one.
    }
    const replace = args.replace === true
    const presets = Array.isArray(args.presets)
      ? args.presets.filter((entry) => typeof entry === 'string' && entry.trim() !== '').map((entry) => entry.trim())
      : current.presets
    const models = Array.isArray(args.models)
      ? args.models.filter((entry) => entry && typeof entry.model === 'string' && entry.model.trim() !== '').map((entry) => ({
          provider: typeof entry.provider === 'string' && entry.provider.trim() !== '' ? entry.provider.trim() : 'host',
          model: entry.model.trim(),
          ...(Array.isArray(entry.efforts) ? { efforts: entry.efforts.filter((effort) => typeof effort === 'string') } : {}),
        }))
      : current.models
    const workspaces = Array.isArray(args.workspaces)
      ? args.workspaces.filter((entry) => entry && typeof entry.id === 'string' && entry.id.trim() !== '').map((entry) => ({ id: entry.id.trim(), ...(typeof entry.path === 'string' && entry.path.trim() !== '' ? { path: entry.path.trim() } : {}) }))
      : current.workspaces
    const merge = (left, right, key) => {
      if (replace) return left
      const seen = new Set((right ?? []).map((entry) => (typeof entry === 'string' ? entry : entry[key])))
      return [...(right ?? []), ...left.filter((entry) => !seen.has(typeof entry === 'string' ? entry : entry[key]))]
    }
    const next = {
      presets: merge(presets, current.presets, 'presets'),
      models: merge(models, current.models, 'model'),
      workspaces: merge(workspaces, current.workspaces, 'id'),
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, file)
    return json({ ok: true, path: file, catalog: next })
  }),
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
  'squads_run_member',
  'squads_run_squad',
  'agents_delegate',
  'squads_formation_plan',
  'squads_formation_status',
  'squad_formation_step',
  'squad_formation_debrief',
  'squads_runs',
  'squads_run_settle',
  'squads_catalog_set',
  'squads_roster',
  'squads_delegation_plan',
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
  runMemberTool,
  runSquadTool,
  delegateTool,
  rosterTool,
  delegationTool,
  formationPlanTool,
  formationStatusTool,
  formationStepTool,
  formationDebriefTool,
  runsTool,
  runSettleTool,
  catalogSetTool,
]

const SKILL_PATH = new URL('./skills/agent-squads/SKILL.md', import.meta.url)

const SKILL_DESCRIPTION =
  'Design a squad of reusable agent members with briefs and pins, and run it by delegating each member with its brief verbatim.'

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

export function apply(ctx) {
  for (const tool of SQUAD_TOOLS) ctx.tools.register(tool)
  registerSkill(ctx)
}

export const agentSquads = {
  name: 'agh-agents',
  inject: ['tools', 'skills'],
  apply,
}

const CLIENT_DESCRIPTOR = new URL('./client/agnes.client.json', import.meta.url)

/** Static audit of the browser half, so a descriptor that cannot mount is reported instead of silent. */
export function auditClientDescriptor(read = (url) => fs.readFileSync(url, 'utf8')) {
  const problems = []
  let descriptor
  try {
    descriptor = JSON.parse(read(CLIENT_DESCRIPTOR))
  } catch (error) {
    return [`client descriptor is unreadable: ${error?.message ?? String(error)}`]
  }
  const client = descriptor?.client
  if (client === undefined || typeof client !== 'object') return ['client descriptor has no client object']
  if (typeof client.entry !== 'string' || client.entry.trim() === '') problems.push('client.entry is missing')
  if (!Array.isArray(client.slots) || client.slots.length === 0) problems.push('client.slots is empty')
  if (!Array.isArray(client.homeEntries) || client.homeEntries.length === 0) problems.push('client.homeEntries is empty')
  const entry = typeof client.entry === 'string' ? client.entry : ''
  if (entry !== '') {
    try {
      const source = read(new URL(entry, CLIENT_DESCRIPTOR))
      if (!/\bexport\s+(?:async\s+)?function\s+apply\b/.test(source) && !/\bexport\s*\{[^}]*\bapply\b/.test(source)) {
        problems.push('browser module does not export apply')
      }
      if (!/ctx\.homeEntries\.register/.test(source) && !/ctx\.slots\.register/.test(source)) {
        problems.push('browser module registers no home entry or slot')
      }
    } catch (error) {
      problems.push(`browser module is unreadable: ${error?.message ?? String(error)}`)
    }
  }
  return problems
}

/** Client row: audits the descriptor the browser half is mounted from and reports any problem. */
export function applyClient(ctx) {
  const problems = auditClientDescriptor()
  if (problems.length === 0) return
  const message = `[agh-agents] browser half will not mount: ${problems.join('; ')}`
  try {
    const logger = ctx?.logger
    if (logger && typeof logger.warn === 'function') logger.warn(message)
    else if (typeof logger === 'function') logger(message)
    else console.warn(message)
  } catch {
    // Logging must never break plugin startup.
  }
}

export const agentSquadsClient = {
  name: 'agh-agents-client',
  inject: ['slots'],
  apply: applyClient,
}

export { ledgerPath }


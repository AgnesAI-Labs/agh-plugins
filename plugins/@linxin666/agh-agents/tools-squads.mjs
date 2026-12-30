// Squad definition tools: a private ledger plus the roster and member-brief prompt text.
import {
  AgentSquadError, object, field, stringField, meta, ok, guard, text, harnessId,
  applyOptional, duplicateName, findMember, findSquad, leadBrief, loadSquads, memberDraft,
  memberPrompt, newId, now, saveSquads, stamp, summarize, PERMISSIONS, RUNTIMES, FORMATIONS,
  NAME_MAX, DESCRIPTION_MAX, BRIEF_MAX, PIN_MAX, ID_MAX, GOAL_MAX, LEDGER_LIMIT,
} from './core.mjs'

const squadIdArg = { squadId: stringField({ description: 'Squad id or exact squad name', maxLength: ID_MAX }) }
const memberIdArg = { memberId: stringField({ description: 'Member id or exact member name', maxLength: ID_MAX }) }
const confirmArg = { confirm: field('boolean', { description: 'Must be true; confirms the deletion' }) }

function squadParameter(extra = {}, required = ['squadId']) {
  return object({ ...squadIdArg, ...extra }, required)
}

// ---------------------------------------------------------------- squad tools

const squadsCatalog = {
  name: 'squads_catalog',
  description: 'List the choices this Host offers for squad definitions: permissions, member runtimes, formation presets and the field limits.',
  parameters: object({}),
  meta: meta(),
  execute: guard(() => ok({
    ok: true,
    permissions: PERMISSIONS,
    runtimes: RUNTIMES,
    formations: FORMATIONS.map((entry) => entry.preset),
    limits: { name: NAME_MAX, description: DESCRIPTION_MAX, brief: BRIEF_MAX, goal: GOAL_MAX, ledgers: LEDGER_LIMIT },
    host: {
      presetRegistry: false,
      modelCatalog: false,
      workspaceRegistry: false,
      sessionLauncher: false,
      note: 'this Host exposes no preset, model or workspace registry and no session launcher, so definitions keep pins as text and run no session',
    },
  })),
}

const squadsList = {
  name: 'squads_list',
  description: 'List every stored squad with its lead pin, member count and a compact member roster.',
  parameters: object({}),
  meta: meta(),
  execute: guard((args, ctx) => {
    const ledger = loadSquads(ctx)
    return ok({
      ok: true,
      squads: ledger.squads.map((squad) => ({ ...summarize(squad), memberCount: squad.members.length })),
    })
  }),
}

const squadsRead = {
  name: 'squads_read',
  description: 'Read one complete squad definition, member briefs and timestamps included.',
  parameters: squadParameter(),
  meta: meta(),
  execute: guard((args, ctx) => ok({ ok: true, squad: findSquad(loadSquads(ctx), args.squadId) })),
}

const squadsCreate = {
  name: 'squads_create',
  description: 'Create a squad with an optional description, pinned workspace, lead preset or external CLI lead.',
  parameters: object({
    name: stringField({ description: 'Squad name, unique per Host', maxLength: NAME_MAX }),
    description: stringField({ description: 'What this squad is for', maxLength: DESCRIPTION_MAX }),
    workspaceId: stringField({ description: 'Workspace id this squad is pinned to', maxLength: ID_MAX }),
    leadPreset: stringField({ description: 'Preset id that leads this squad', maxLength: PIN_MAX }),
    leadHarness: stringField({ description: 'External CLI profile that leads this squad', maxLength: 48 }),
  }, ['name']),
  meta: meta({ reads: false }),
  execute: guard((args, ctx) => {
    const name = text(args.name, 'name', NAME_MAX, { required: true })
    const leadPreset = text(args.leadPreset, 'leadPreset', PIN_MAX)
    const leadHarness = harnessId(args.leadHarness)
    if (leadPreset !== undefined && leadHarness !== undefined) {
      throw new AgentSquadError('invalid-request', 'a squad has one lead: set leadPreset or leadHarness, not both')
    }
    const ledger = loadSquads(ctx)
    if (ledger.squads.some((squad) => squad.name.toLowerCase() === name.toLowerCase())) {
      throw new AgentSquadError('invalid-request', 'a squad named "' + name + '" already exists')
    }
    if (ledger.squads.length >= LEDGER_LIMIT) throw new AgentSquadError('invalid-request', 'the squad ledger holds at most ' + LEDGER_LIMIT + ' squads')
    const at = now()
    const squad = {
      id: newId('sq'),
      name,
      ...(text(args.description, 'description', DESCRIPTION_MAX) === undefined ? {} : { description: text(args.description, 'description', DESCRIPTION_MAX) }),
      ...(text(args.workspaceId, 'workspaceId', ID_MAX) === undefined ? {} : { workspaceId: text(args.workspaceId, 'workspaceId', ID_MAX) }),
      ...(leadPreset === undefined ? {} : { leadPreset }),
      ...(leadHarness === undefined ? {} : { leadHarness }),
      order: 0,
      createdAt: at,
      updatedAt: at,
      members: [],
    }
    ledger.squads.push(squad)
    saveSquads(ctx, ledger)
    return ok({ ok: true, squad })
  }),
}

const squadsUpdate = {
  name: 'squads_update',
  description: 'Update a squad name, description, pinned workspace or lead runtime. A blank value clears an optional field.',
  parameters: squadParameter({
    name: stringField({ maxLength: NAME_MAX }),
    description: stringField({ maxLength: DESCRIPTION_MAX }),
    workspaceId: stringField({ maxLength: ID_MAX }),
    leadPreset: stringField({ maxLength: PIN_MAX }),
    leadHarness: stringField({ maxLength: 48 }),
  }),
  meta: meta({ reads: false }),
  execute: guard((args, ctx) => {
    const ledger = loadSquads(ctx)
    const squad = findSquad(ledger, args.squadId)
    const name = text(args.name, 'name', NAME_MAX)
    if (name !== undefined) {
      if (ledger.squads.some((candidate) => candidate.id !== squad.id && candidate.name.toLowerCase() === name.toLowerCase())) {
        throw new AgentSquadError('invalid-request', 'a squad named "' + name + '" already exists')
      }
      squad.name = name
    }
    applyOptional(squad, args, {
      description: (value) => text(value, 'description', DESCRIPTION_MAX),
      workspaceId: (value) => text(value, 'workspaceId', ID_MAX),
      leadPreset: (value) => {
        const presetId = text(value, 'leadPreset', PIN_MAX)
        if (presetId !== undefined) squad.leadHarness = undefined
        return presetId
      },
      leadHarness: (value) => {
        const id = harnessId(value)
        if (id !== undefined) squad.leadPreset = undefined
        return id
      },
    })
    if (squad.leadPreset === undefined) delete squad.leadPreset
    if (squad.leadHarness === undefined) delete squad.leadHarness
    stamp(squad)
    saveSquads(ctx, ledger)
    return ok({ ok: true, squad })
  }),
}

const squadsDelete = {
  name: 'squads_delete',
  description: 'Delete a squad with its members. Requires confirm: true.',
  parameters: squadParameter(confirmArg),
  meta: meta({ reads: false, destructive: true, approval: 'destructive' }),
  execute: guard((args, ctx) => {
    if (args.confirm !== true) throw new AgentSquadError('invalid-request', 'deleting a squad requires confirm: true')
    const ledger = loadSquads(ctx)
    const squad = findSquad(ledger, args.squadId)
    ledger.squads = ledger.squads.filter((candidate) => candidate.id !== squad.id)
    ledger.runs = ledger.runs.filter((run) => run.teamId !== squad.id)
    saveSquads(ctx, ledger)
    return ok({ ok: true, deleted: { id: squad.id, name: squad.name, members: squad.members.length } })
  }),
}

const memberAdd = {
  name: 'squad_member_add',
  description: 'Add a member to a squad with an optional preset, permission, model pin, reasoning effort and brief.',
  parameters: squadParameter({
    name: stringField({ maxLength: NAME_MAX }),
    preset: stringField({ maxLength: PIN_MAX }),
    permission: stringField({ enum: PERMISSIONS }),
    model: stringField({ maxLength: PIN_MAX }),
    reasoningEffort: stringField({ maxLength: PIN_MAX }),
    brief: stringField({ maxLength: BRIEF_MAX }),
    harness: stringField({ maxLength: 48 }),
  }, ['squadId', 'name']),
  meta: meta({ reads: false }),
  execute: guard((args, ctx) => {
    const ledger = loadSquads(ctx)
    const squad = findSquad(ledger, args.squadId)
    const base = memberDraft(args, undefined)
    if (duplicateName(squad, base.name, undefined)) {
      throw new AgentSquadError('invalid-request', 'the squad already has a member named "' + base.name + '"')
    }
    if (squad.members.length >= 64) throw new AgentSquadError('invalid-request', 'a squad holds at most 64 members')
    const at = now()
    const member = {
      id: newId('mb'),
      teamId: squad.id,
      ...base,
      ...(text(args.model, 'model', PIN_MAX) === undefined ? {} : { model: text(args.model, 'model', PIN_MAX) }),
      ...(text(args.reasoningEffort, 'reasoningEffort', PIN_MAX) === undefined ? {} : { reasoningEffort: text(args.reasoningEffort, 'reasoningEffort', PIN_MAX) }),
      ...(text(args.brief, 'brief', BRIEF_MAX) === undefined ? {} : { brief: text(args.brief, 'brief', BRIEF_MAX) }),
      createdAt: at,
      updatedAt: at,
    }
    squad.members.push(member)
    stamp(squad)
    saveSquads(ctx, ledger)
    return ok({ ok: true, squad: summarize(squad), member })
  }),
}

const memberUpdate = {
  name: 'squad_member_update',
  description: 'Update a member display name, preset, harness, permission, model pin, reasoning effort or brief.',
  parameters: squadParameter({
    memberId: stringField({ maxLength: ID_MAX }),
    name: stringField({ maxLength: NAME_MAX }),
    preset: stringField({ maxLength: PIN_MAX }),
    permission: stringField({ enum: PERMISSIONS }),
    model: stringField({ maxLength: PIN_MAX }),
    reasoningEffort: stringField({ maxLength: PIN_MAX }),
    brief: stringField({ maxLength: BRIEF_MAX }),
    harness: stringField({ maxLength: 48 }),
  }, ['squadId', 'memberId']),
  meta: meta({ reads: false }),
  execute: guard((args, ctx) => {
    const ledger = loadSquads(ctx)
    const squad = findSquad(ledger, args.squadId)
    const member = findMember(squad, args.memberId)
    const merged = memberDraft(args, member)
    if (merged.name !== member.name && duplicateName(squad, merged.name, member.id)) {
      throw new AgentSquadError('invalid-request', 'the squad already has a member named "' + merged.name + '"')
    }
    member.name = merged.name
    for (const key of ['harness', 'preset', 'permission']) {
      if (merged[key] === undefined) delete member[key]
      else member[key] = merged[key]
    }
    applyOptional(member, args, {
      model: (value) => text(value, 'model', PIN_MAX),
      reasoningEffort: (value) => text(value, 'reasoningEffort', PIN_MAX),
      brief: (value) => text(value, 'brief', BRIEF_MAX),
    })
    member.updatedAt = now()
    stamp(squad)
    saveSquads(ctx, ledger)
    return ok({ ok: true, squad: summarize(squad), member })
  }),
}

const memberRemove = {
  name: 'squad_member_remove',
  description: 'Remove one member from a squad. Requires confirm: true.',
  parameters: squadParameter({ ...memberIdArg, ...confirmArg }),
  meta: meta({ reads: false, destructive: true, approval: 'destructive' }),
  execute: guard((args, ctx) => {
    if (args.confirm !== true) throw new AgentSquadError('invalid-request', 'removing a member requires confirm: true')
    const ledger = loadSquads(ctx)
    const squad = findSquad(ledger, args.squadId)
    const member = findMember(squad, args.memberId)
    squad.members = squad.members.filter((candidate) => candidate.id !== member.id)
    stamp(squad)
    saveSquads(ctx, ledger)
    return ok({ ok: true, deleted: { id: member.id, name: member.name, squadId: squad.id } })
  }),
}

const leadBriefTool = {
  name: 'squads_lead_brief',
  description: 'Compose the lead roster text for a squad: lead pin, goal, one row per member with its full brief, and the delegation contract.',
  parameters: squadParameter({
    goal: stringField({ maxLength: GOAL_MAX }),
    teamMode: field('boolean', { description: 'Whether this Host has team mode enabled for the lead session', default: false }),
  }),
  meta: meta(),
  execute: guard((args, ctx) => {
    const squad = findSquad(loadSquads(ctx), args.squadId)
    const goal = text(args.goal, 'goal', GOAL_MAX)
    const textOut = leadBrief(squad, goal, args.teamMode === true)
    return ok({ ok: true, squad: squad.name, members: squad.members.length, text: textOut })
  }),
}

const memberPromptTool = {
  name: 'squad_member_prompt',
  description: 'Compose one member system-prompt section and the opening task message that carries the brief verbatim.',
  parameters: squadParameter({
    ...memberIdArg,
    task: stringField({ maxLength: GOAL_MAX }),
  }, ['squadId', 'memberId']),
  meta: meta(),
  execute: guard((args, ctx) => {
    const squad = findSquad(loadSquads(ctx), args.squadId)
    const member = findMember(squad, args.memberId)
    const prompt = memberPrompt(squad, member, text(args.task, 'task', GOAL_MAX))
    return ok({
      ok: true,
      member: member.name,
      squad: squad.name,
      runtime: member.harness === undefined ? 'session' : 'external-cli',
      systemPromptSection: prompt.section,
      openingMessage: prompt.opening,
      launcher: 'this Host starts no session; hand the opening message to a subagent and keep the section as its standing instruction',
    })
  }),
}

export const squadTools = [
  squadsCatalog, squadsList, squadsRead, squadsCreate, squadsUpdate, squadsDelete,
  memberAdd, memberUpdate, memberRemove, leadBriefTool, memberPromptTool,
]

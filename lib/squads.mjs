import { nextId } from './ledger.mjs'

/** Bounded so one squad cannot turn into an unbounded prompt. */
export const LIMITS = Object.freeze({
  squads: 200,
  membersPerSquad: 32,
  nameCharacters: 80,
  descriptionCharacters: 500,
  briefCharacters: 8000,
  taskCharacters: 20000,
})

export const PERMISSION_HINTS = Object.freeze([
  { value: 'read-only', note: 'inspect files and reason; change nothing' },
  { value: 'workspace-write', note: 'edit files inside the workspace root' },
  { value: 'danger-full-access', note: 'run any command the host permission policy allows' },
])

const RUNTIMES = ['host', 'harness']

/** The upstream permission vocabulary, applied to a member definition. */
export function requirePermission(value) {
  const text = trimmed(value)
  const values = PERMISSION_HINTS.map((entry) => entry.value)
  if (!values.includes(text)) {
    throw new SquadError('invalid-permission', `permission must be one of ${values.join(', ')}`)
  }
  return text
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** One refusal class keeps every tool answer readable and quotable. */
export class SquadError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'SquadError'
    this.code = code
  }
}

export function requireName(value, label = 'name') {
  const name = trimmed(value)
  if (name === '') throw new SquadError('invalid-name', `${label} must be a non-empty string`)
  if (name.length > LIMITS.nameCharacters) throw new SquadError('invalid-name', `${label} is ${name.length} characters, over the ${LIMITS.nameCharacters}-character cap`)
  return name
}

export function optionalText(value, label, limit) {
  if (value === undefined || value === null) return undefined
  const text = trimmed(value)
  if (text === '') return undefined
  if (text.length > limit) throw new SquadError('too-long', `${label} is ${text.length} characters, over the ${limit}-character cap`)
  return text
}

function optionalRuntime(value) {
  if (value === undefined || value === null) return undefined
  const runtime = trimmed(value)
  if (runtime === '') return undefined
  if (!RUNTIMES.includes(runtime)) throw new SquadError('invalid-runtime', `runtime must be one of ${RUNTIMES.join(', ')}`)
  return runtime
}

export function createSquad(draft, now, id) {
  const squad = {
    id,
    name: requireName(draft.name, 'squad name'),
    ...(draft.description === undefined ? {} : { description: draft.description }),
    ...(draft.workspace === undefined ? {} : { workspace: draft.workspace }),
    ...(draft.leadPreset === undefined ? {} : { leadPreset: draft.leadPreset }),
    ...(draft.leadHarness === undefined ? {} : { leadHarness: draft.leadHarness }),
    createdAt: now,
    updatedAt: now,
    members: [],
  }
  if (squad.leadPreset !== undefined && squad.leadHarness !== undefined) {
    throw new SquadError('lead-conflict', 'leadPreset and leadHarness are mutually exclusive: one Lead runtime per squad')
  }
  return squad
}

/** Written fields replace; a field passed as null is cleared; an omitted field is kept. */
export function applySquadEdit(squad, patch, now) {
  const next = { ...squad, updatedAt: now }
  if (patch.name !== undefined) next.name = requireName(patch.name, 'squad name')
  for (const key of ['description', 'workspace', 'leadPreset', 'leadHarness']) {
    if (patch[key] === undefined) continue
    if (patch[key] === null) delete next[key]
    else if (key === 'description') {
      const text = optionalText(patch[key], 'description', LIMITS.descriptionCharacters)
      if (text === undefined) delete next.description
      else next.description = text
    } else {
      const text = optionalText(patch[key], key, LIMITS.nameCharacters * 4)
      if (text === undefined) delete next[key]
      else next[key] = text
    }
  }
  if (next.leadPreset !== undefined && next.leadHarness !== undefined) {
    throw new SquadError('lead-conflict', 'leadPreset and leadHarness are mutually exclusive: one Lead runtime per squad')
  }
  return next
}

export function createMember(draft, squadId, now, id) {
  const runtime = optionalRuntime(draft.runtime)
  const harness = optionalText(draft.harness, 'harness', 200)
  if (runtime === 'harness' && harness === undefined) {
    throw new SquadError('invalid-runtime', 'a harness member needs the harness profile id it runs with')
  }
  if (harness !== undefined && (draft.preset !== undefined || draft.permission !== undefined)) {
    throw new SquadError('invalid-member', 'a harness member binds no preset or permission; model and reasoning effort override the harness defaults')
  }
  if (runtime === 'host' && harness !== undefined) {
    throw new SquadError('invalid-runtime', 'a host member runs on the built-in session runtime and takes no harness profile')
  }
  return {
    id,
    squadId,
    name: requireName(draft.name, 'member name'),
    ...(runtime === undefined ? {} : { runtime }),
    ...(harness === undefined ? {} : { harness }),
    ...(draft.preset === undefined ? {} : { preset: optionalText(draft.preset, 'preset', 200) }),
    ...(draft.permission === undefined ? {} : { permission: requirePermission(draft.permission) }),
    ...(draft.model === undefined ? {} : { model: optionalText(draft.model, 'model', 200) }),
    ...(draft.reasoningEffort === undefined ? {} : { reasoningEffort: optionalText(draft.reasoningEffort, 'reasoningEffort', 64) }),
    ...(draft.brief === undefined ? {} : { brief: optionalText(draft.brief, 'brief', LIMITS.briefCharacters) }),
    createdAt: now,
    updatedAt: now,
  }
}

export function applyMemberEdit(member, patch, now) {
  const next = { ...member, updatedAt: now }
  if (patch.name !== undefined) next.name = requireName(patch.name, 'member name')
  if (patch.runtime !== undefined) {
    const runtime = optionalRuntime(patch.runtime)
    if (runtime === undefined) delete next.runtime
    else next.runtime = runtime
  }
  const harness = patch.harness === undefined
    ? next.harness
    : patch.harness === null
      ? undefined
      : optionalText(patch.harness, 'harness', 200)
  if (patch.harness !== undefined) {
    if (harness === undefined) delete next.harness
    else next.harness = harness
  }
  if (patch.runtime !== undefined && next.runtime === 'harness' && next.harness === undefined) {
    throw new SquadError('invalid-runtime', 'a harness member needs the harness profile id it runs with')
  }
  for (const [key, limit] of [['preset', 200], ['permission', 64], ['model', 200], ['reasoningEffort', 64], ['brief', LIMITS.briefCharacters]]) {
    if (patch[key] === undefined) continue
    if (patch[key] === null) {
      delete next[key]
      continue
    }
    const text = optionalText(patch[key], key, limit)
    if (text === undefined) delete next[key]
    else next[key] = key === 'permission' ? requirePermission(text) : text
  }
  if (next.harness !== undefined && (next.preset !== undefined || next.permission !== undefined)) {
    throw new SquadError('invalid-member', 'a harness member binds no preset or permission; model and reasoning effort override the harness defaults')
  }
  return next
}

export function sortSquads(squads) {
  return [...squads].sort((left, right) => {
    if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  })
}

/** Accept a ledger id or a squad name; an ambiguous name refuses instead of guessing. */
export function findSquad(squads, reference) {
  const ref = trimmed(reference)
  if (ref === '') throw new SquadError('squad-missing', 'squadId is required')
  const byId = squads.find((squad) => squad.id === ref)
  if (byId !== undefined) return byId
  const byName = squads.filter((squad) => squad.name === ref)
  if (byName.length === 1) return byName[0]
  if (byName.length > 1) throw new SquadError('squad-ambiguous', `${byName.length} squads are named "${ref}"; pass the squad id instead`)
  throw new SquadError('squad-missing', `no squad matches "${ref}"`)
}

export function findMember(squad, reference) {
  const ref = trimmed(reference)
  if (ref === '') throw new SquadError('member-missing', 'memberId is required')
  const byId = squad.members.find((member) => member.id === ref)
  if (byId !== undefined) return byId
  const byName = squad.members.filter((member) => member.name === ref)
  if (byName.length === 1) return byName[0]
  if (byName.length > 1) throw new SquadError('member-ambiguous', `${byName.length} members are named "${ref}"; pass the member id instead`)
  throw new SquadError('member-missing', `no member of "${squad.name}" matches "${ref}"`)
}

export function runtimeOf(member) {
  if (member.runtime !== undefined) return member.runtime
  return member.harness !== undefined ? 'harness' : 'host'
}

/** A target must be unique across every squad, because a delegation names one string. */
export function memberHandle(squad, member, squads) {
  const sameName = squads.filter((candidate) => candidate.members.some((entry) => entry.name === member.name))
  if (sameName.length === 1) return member.name
  return `${squad.name} / ${member.name}`
}

export function squadSummary(squad, squads) {
  return {
    id: squad.id,
    name: squad.name,
    ...(squad.description === undefined ? {} : { description: squad.description }),
    ...(squad.workspace === undefined ? {} : { workspace: squad.workspace }),
    lead: squad.leadPreset !== undefined
      ? { kind: 'preset', preset: squad.leadPreset }
      : squad.leadHarness !== undefined
        ? { kind: 'harness', harness: squad.leadHarness }
        : { kind: 'caller' },
    memberCount: squad.members.length,
    members: squad.members.map((member) => ({
      id: member.id,
      name: member.name,
      target: memberHandle(squad, member, squads),
      runtime: runtimeOf(member),
      ...(member.harness === undefined ? {} : { harness: member.harness }),
      ...(member.preset === undefined ? {} : { preset: member.preset }),
      ...(member.permission === undefined ? {} : { permission: member.permission }),
      ...(member.model === undefined ? {} : { model: member.model }),
      ...(member.reasoningEffort === undefined ? {} : { reasoningEffort: member.reasoningEffort }),
      ...(member.brief === undefined ? {} : { briefCharacters: member.brief.length }),
    })),
    updatedAt: squad.updatedAt,
  }
}

function leadLine(squad) {
  if (squad.leadPreset !== undefined) return `Lead runtime: host session with preset ${squad.leadPreset}.`
  if (squad.leadHarness !== undefined) return `Lead runtime: external harness profile ${squad.leadHarness}; it has no built-in subagent tools and finishes the goal with its own.`
  return 'Lead runtime: the session that reads this roster.'
}

function memberLine(squad, member, squads) {
  const target = memberHandle(squad, member, squads)
  const pins = [
    runtimeOf(member) === 'harness'
      ? `harness ${member.harness ?? 'unset'}`
      : `preset ${member.preset ?? 'host default'}`,
    `permission ${member.permission ?? 'inherited from the Lead'}`,
    `model ${member.model ?? 'host default'}`,
    member.reasoningEffort === undefined ? null : `reasoning ${member.reasoningEffort}`,
  ].filter((entry) => entry !== null)
  return `- ${member.name} [target: ${target}] — ${pins.join(', ')}\n  Brief: ${member.brief ?? 'none recorded'}`
}

/** The roster a Lead reads: name, goal, one row per member with the full brief. */
export function rosterText(squad, squads, { goal } = {}) {
  const lines = [
    `Squad: ${squad.name}${squad.description === undefined ? '' : ` — ${squad.description}`}`,
    ...(squad.workspace === undefined ? [] : [`Pinned workspace: ${squad.workspace}`]),
    leadLine(squad),
    ...(typeof goal === 'string' && goal.trim() !== '' ? [`Goal: ${goal.trim()}`] : []),
    '',
    'Roster:',
    ...(squad.members.length === 0
      ? ['- no members yet']
      : squad.members.map((member) => memberLine(squad, member, squads))),
    '',
    'Delegation contract:',
    '- One shared task per work item, `blockedBy` for dependencies, each teammate claims and finishes its own task.',
    '- Start a member with the harness subagent tool using the member name as the description and its brief verbatim as the opening of the prompt, followed by the concrete task.',
    '- A member inherits the caller permission; a pinned permission is a statement, not something the Lead can grant.',
  ]
  return lines.join('\n')
}

/** The text a member starts with, mirroring what the host binds into a member session. */
export function memberBriefPrompt(squad, member) {
  const brief = member.brief ?? 'No brief recorded; follow the task as written.'
  return [
    `You are ${member.name}, a member of the ${squad.name} squad.`,
    runtimeOf(member) === 'harness'
      ? `You run on external harness profile ${member.harness ?? 'unset'}; the built-in squad tools are not available to you.`
      : `You run on the built-in session runtime; preset ${member.preset ?? 'host default'}, model ${member.model ?? 'host default'}.`,
    '',
    brief,
    '',
    'The task follows. Work it to completion and report what you ran, what it showed, and what you did not verify.',
  ].join('\n')
}

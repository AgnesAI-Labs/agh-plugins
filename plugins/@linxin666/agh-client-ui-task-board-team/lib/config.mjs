/* Team hub settings and the lease ledger.
 *
 * Upstream the provider kept the hub URL, team id and member bindings in the board's own
 * volatile settings, and kept per-card claim credentials in the mirror card's `integrations`
 * payload. An AGH plugin has no board settings seat, so the same values come from the process
 * environment and the claim credentials live in one JSON document under AGH_HOME:
 *
 *   TEAM_HUB_URL       hub base URL, for example https://hub.example.com
 *   TEAM_HUB_TEAM_ID   team id the host belongs to
 *   TEAM_HUB_TOKEN     the Host Token (never printed, never written to the state file)
 *   TEAM_HUB_TOKEN_REF alternative: the name of another environment variable holding the token
 *   TEAM_HUB_HOSTNAME  hostname the hub sees; defaults to the machine hostname
 *   TEAM_HUB_MEMBERS   comma separated member ids or `memberId:presetId` pairs to announce
 *
 * Reconnect idempotency depends on the claim ledger alone: a claim writes the lease token and
 * the execution attempt id there, and a settlement only clears the entry it actually settled.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const STATE_DIR_NAME = 'agh-client-ui-task-board-team'

export const DEFAULT_TOKEN_REF = 'TEAM_HUB_TOKEN'

export function homeDir(env = process.env) {
  const base = env.AGH_HOME && String(env.AGH_HOME).trim()
  return base ? path.resolve(base) : path.join(os.homedir(), '.agh')
}

export function stateFile(env = process.env) {
  return path.join(homeDir(env), STATE_DIR_NAME, 'state.json')
}

const EMPTY_STATE = { hostId: '', hostname: '', registeredAt: 0, claims: {}, notes: [] }

export function readState(file = stateFile()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { ...EMPTY_STATE }
    return {
      hostId: typeof parsed.hostId === 'string' ? parsed.hostId : '',
      hostname: typeof parsed.hostname === 'string' ? parsed.hostname : '',
      registeredAt: typeof parsed.registeredAt === 'number' ? parsed.registeredAt : 0,
      claims: parsed.claims !== null && typeof parsed.claims === 'object' && !Array.isArray(parsed.claims) ? parsed.claims : {},
      notes: Array.isArray(parsed.notes) ? parsed.notes.filter((n) => typeof n === 'string').slice(-20) : [],
    }
  } catch {
    return { ...EMPTY_STATE }
  }
}

/** Atomic write: a temp sibling then rename, so a crash never leaves half a ledger. */
export function writeState(next, file = stateFile()) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
  return next
}

export function note(state, text) {
  const notes = [...state.notes, text].slice(-20)
  return { ...state, notes }
}

export function claimEntry(state, issueId) {
  const entry = state.claims?.[issueId]
  return entry !== null && typeof entry === 'object' ? entry : undefined
}

export function withClaim(state, issueId, entry) {
  return { ...state, claims: { ...state.claims, [issueId]: entry } }
}

export function withoutClaim(state, issueId) {
  const claims = { ...state.claims }
  delete claims[issueId]
  return { ...state, claims }
}

/** Parse announcements: `mem_01`, `mem_01:preset_7`, or `mem_01:preset_7:gpt-5` (model). */
export function parseMembers(raw) {
  const text = typeof raw === 'string' ? raw : ''
  return text
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => {
      const [id, preset, model] = part.split(':').map((piece) => piece.trim())
      return {
        memberId: id,
        presetId: preset ?? '',
        ...(model === undefined || model === '' ? {} : { model }),
      }
    })
}

export function resolveSettings(env = process.env) {
  const named = typeof env.TEAM_HUB_TOKEN_REF === 'string' ? env.TEAM_HUB_TOKEN_REF.trim() : ''
  const tokenRef = named.length > 0 ? named : DEFAULT_TOKEN_REF
  const token = typeof env[tokenRef] === 'string' && env[tokenRef].trim() !== '' ? env[tokenRef].trim() : ''
  const hostname = typeof env.TEAM_HUB_HOSTNAME === 'string' && env.TEAM_HUB_HOSTNAME.trim() !== ''
    ? env.TEAM_HUB_HOSTNAME.trim()
    : os.hostname()
  return {
    hubUrl: typeof env.TEAM_HUB_URL === 'string' ? env.TEAM_HUB_URL.trim() : '',
    teamId: typeof env.TEAM_HUB_TEAM_ID === 'string' ? env.TEAM_HUB_TEAM_ID.trim() : '',
    token,
    tokenRef,
    hostname,
    members: parseMembers(env.TEAM_HUB_MEMBERS),
  }
}

/** Report configuration state without ever returning the token value. */
export function describeSettings(settings) {
  return {
    hubUrl: settings.hubUrl,
    teamId: settings.teamId,
    hostname: settings.hostname,
    tokenRef: settings.tokenRef,
    tokenConfigured: settings.token !== '',
    members: settings.members.map((member) => ({
      memberId: member.memberId,
      presetId: member.presetId,
      announcable: member.memberId !== '' && member.presetId !== '',
    })),
  }
}

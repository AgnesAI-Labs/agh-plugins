import fs from 'node:fs'
import path from 'node:path'
import { ledgerDir } from './ledger.mjs'

/** The four official CLI adapters the upstream package ships. */
export const HARNESS_ADAPTERS = Object.freeze([
  { id: 'claude-code', label: 'Claude Code', protocol: 'claude-stream-json', command: 'claude' },
  { id: 'codex', label: 'Codex', protocol: 'codex-app-server', command: 'codex' },
  { id: 'kimi-code', label: 'Kimi Code', protocol: 'acp', command: 'kimi' },
  { id: 'antigravity', label: 'Antigravity', protocol: 'acp', command: 'antigravity' },
])

export const HARNESS_TRANSPORTS = Object.freeze(['local', 'ssh'])
export const HARNESS_PERMISSIONS = Object.freeze(['auto', 'manual'])

export function harnessPath(env = process.env) {
  return path.join(ledgerDir(env), 'harnesses.json')
}

const ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/

export class HarnessError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'HarnessError'
    this.code = code
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function text(value, label, limit) {
  if (typeof value !== 'string') throw new HarnessError('invalid-harness', `${label} must be text`)
  const trimmed = value.trim()
  if (trimmed === '') throw new HarnessError('invalid-harness', `${label} must not be blank`)
  if (trimmed.length > limit) throw new HarnessError('invalid-harness', `${label} is ${trimmed.length} characters, over the ${limit}-character cap`)
  return trimmed
}

/** Read the optional harness ledger: a missing file means no profiles, a damaged one is a named refusal. */
export function readHarnesses(env = process.env) {
  const file = harnessPath(env)
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return []
    throw new HarnessError('harness-ledger-unreadable', `the harness ledger at ${file} is unreadable: ${error?.message ?? String(error)}`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new HarnessError('harness-ledger-corrupt', `the harness ledger at ${file} is not valid JSON; it was left untouched`)
  }
  const list = Array.isArray(parsed) ? parsed : isObject(parsed) && Array.isArray(parsed.profiles) ? parsed.profiles : undefined
  if (list === undefined) throw new HarnessError('harness-ledger-corrupt', `the harness ledger at ${file} carries no profiles array; it was left untouched`)
  return list.filter(isObject).map((entry) => normalizeProfile(entry, file))
}

function normalizeProfile(entry, file) {
  if (typeof entry.id !== 'string' || !ID_RE.test(entry.id)) {
    throw new HarnessError('harness-ledger-corrupt', `a harness profile in ${file} has no valid lowercase id`)
  }
  const adapter = typeof entry.adapter === 'string' ? entry.adapter.trim() : ''
  if (adapter === '') throw new HarnessError('harness-ledger-corrupt', `harness profile "${entry.id}" names no adapter`)
  const transport = entry.transport === undefined ? 'local' : entry.transport
  if (!HARNESS_TRANSPORTS.includes(transport)) {
    throw new HarnessError('harness-ledger-corrupt', `harness profile "${entry.id}" has transport "${transport}"; expected local or ssh`)
  }
  return {
    id: entry.id,
    name: typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name.trim() : entry.id,
    adapter,
    enabled: entry.enabled !== false,
    transport,
    ...(typeof entry.command === 'string' ? { command: entry.command } : {}),
    ...(typeof entry.model === 'string' ? { model: entry.model } : {}),
    ...(typeof entry.reasoningEffort === 'string' ? { reasoningEffort: entry.reasoningEffort } : {}),
    ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
    ...(Array.isArray(entry.args) ? { args: entry.args.filter((arg) => typeof arg === 'string').slice(0, 64) } : {}),
    ...(entry.env !== null && typeof entry.env === 'object' && !Array.isArray(entry.env)
      ? { env: Object.fromEntries(Object.entries(entry.env).filter(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === 'string').slice(0, 64)) }
      : {}),
    ...(typeof entry.cwd === 'string' ? { cwd: entry.cwd } : {}),
    ...(typeof entry.sshHost === 'string' ? { sshHost: entry.sshHost } : {}),
    ...(typeof entry.timeoutMs === 'number' ? { timeoutMs: entry.timeoutMs } : {}),
    permissions: HARNESS_PERMISSIONS.includes(entry.permissions) ? entry.permissions : 'auto',
  }
}

/** Resolve one profile by id or by a name no other profile shares. */
export function resolveHarness(profiles, reference) {
  const raw = typeof reference === 'string' ? reference.trim() : ''
  if (raw === '') throw new HarnessError('harness-not-found', 'a harness reference must be a profile id or name')
  const matches = profiles.filter((profile) => profile.id === raw || profile.name === raw)
  if (matches.length === 0) {
    throw new HarnessError('harness-not-found', `no harness profile matches "${raw}"; known profiles: ${profiles.map((profile) => profile.id).join(', ') || 'none'}`)
  }
  if (matches.length > 1) throw new HarnessError('harness-ambiguous', `"${raw}" matches ${matches.length} harness profiles; use the id`)
  const profile = matches[0]
  if (!profile.enabled) throw new HarnessError('harness-disabled', `harness profile "${profile.id}" is disabled`)
  const adapter = HARNESS_ADAPTERS.find((entry) => entry.id === profile.adapter)
  if (adapter === undefined) {
    throw new HarnessError('harness-adapter-unavailable', `harness profile "${profile.id}" names adapter "${profile.adapter}", which this package does not ship`)
  }
  return { profile, adapter }
}

/** Validate a harness reference without throwing when the pool is empty. */
export function checkHarnessReference(profiles, reference, label) {
  try {
    resolveHarness(profiles, reference)
    return undefined
  } catch (error) {
    if (error instanceof HarnessError) return `${label} ${error.message}`
    throw error
  }
}

export function harnessCatalog(env = process.env) {
  let profiles = []
  let error
  try {
    profiles = readHarnesses(env)
  } catch (caught) {
    error = caught instanceof HarnessError ? caught.message : String(caught?.message ?? caught)
  }
  return {
    path: harnessPath(env),
    readable: error === undefined,
    ...(error === undefined ? {} : { error }),
    profiles: profiles.filter((profile) => profile.enabled).map((profile) => ({
      id: profile.id,
      name: profile.name,
      adapter: profile.adapter,
      ...(profile.description === undefined ? {} : { description: profile.description }),
    })),
    adapters: HARNESS_ADAPTERS,
  }
}

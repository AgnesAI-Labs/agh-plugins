/** Harness profile store: the external CLI agents a squad member or a Lead can run on. */

export const HARNESS_ADAPTERS = Object.freeze([
  { id: 'claude-code', label: 'Claude Code', transport: 'local' },
  { id: 'codex', label: 'Codex', transport: 'local' },
  { id: 'kimi-code', label: 'Kimi Code', transport: 'local' },
  { id: 'antigravity', label: 'Antigravity', transport: 'local' },
])

export const HARNESS_PERMISSIONS = Object.freeze(['auto', 'manual'])
const TRANSPORTS = ['local', 'ssh']
export const MAX_PROFILES = 32

export class HarnessError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function text(value, label, limit) {
  if (value === undefined || value === null) return undefined
  const trimmed = String(value).trim()
  if (trimmed === '') return undefined
  if (trimmed.length > limit) throw new HarnessError('too-long', `${label} is ${trimmed.length} characters, over the ${limit}-character cap`)
  return trimmed
}

export function adapterOf(id) {
  return HARNESS_ADAPTERS.find((entry) => entry.id === id)
}

export function normalizeProfile(input, now, id) {
  const name = text(input.name, 'name', 80)
  if (name === undefined) throw new HarnessError('invalid-name', 'a harness profile needs a name')
  const adapter = String(input.adapter ?? '').trim()
  if (adapterOf(adapter) === undefined) {
    throw new HarnessError('unknown-adapter', `adapter must be one of ${HARNESS_ADAPTERS.map((entry) => entry.id).join(', ')}`)
  }
  const transport = input.transport === undefined ? 'local' : String(input.transport).trim()
  if (!TRANSPORTS.includes(transport)) throw new HarnessError('invalid-transport', 'transport must be local or ssh')
  if (transport === 'ssh' && text(input.sshHost, 'sshHost', 200) === undefined) {
    throw new HarnessError('invalid-transport', 'an ssh profile needs sshHost')
  }
  const permissions = input.permissions === undefined ? 'auto' : String(input.permissions).trim()
  if (!HARNESS_PERMISSIONS.includes(permissions)) throw new HarnessError('invalid-permissions', 'permissions must be auto or manual')
  const timeout = input.timeoutMs === undefined ? 600_000 : Number(input.timeoutMs)
  if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 3_600_000) {
    throw new HarnessError('invalid-timeout', 'timeoutMs must be a whole number between 1000 and 3600000')
  }
  const args = Array.isArray(input.args) ? input.args.filter((entry) => typeof entry === 'string' && entry.trim() !== '').map((entry) => entry.trim()) : []
  const env = {}
  if (input.env !== undefined && input.env !== null) {
    if (typeof input.env !== 'object' || Array.isArray(input.env)) throw new HarnessError('invalid-env', 'env must be an object of string values')
    for (const [key, value] of Object.entries(input.env)) {
      if (typeof value !== 'string') throw new HarnessError('invalid-env', `env.${key} must be a string`)
      if (/(TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL)/i.test(key)) throw new HarnessError('invalid-env', `env.${key} looks like a secret; keep credentials in the host environment`)
      env[key] = value
    }
  }
  return {
    id,
    name,
    adapter,
    label: adapterOf(adapter).label,
    ...(text(input.command, 'command', 4096) === undefined ? {} : { command: text(input.command, 'command', 4096) }),
    ...(text(input.model, 'model', 200) === undefined ? {} : { model: text(input.model, 'model', 200) }),
    ...(text(input.cwd, 'cwd', 4096) === undefined ? {} : { cwd: text(input.cwd, 'cwd', 4096) }),
    ...(text(input.description, 'description', 500) === undefined ? {} : { description: text(input.description, 'description', 500) }),
    transport,
    ...(transport === 'ssh' ? { sshHost: text(input.sshHost, 'sshHost', 200) } : {}),
    args,
    env,
    timeoutMs: timeout,
    permissions,
    enabled: input.enabled !== false,
    createdAt: input.createdAt ?? now,
    updatedAt: now,
  }
}

export function resolveProfile(profiles, reference) {
  const ref = String(reference ?? '').trim()
  if (ref === '') throw new HarnessError('harness-missing', 'a harness profile id is required')
  const bare = ref.startsWith('harness:') ? ref.slice('harness:'.length).trim() : ref
  const byId = profiles.find((profile) => profile.id === bare)
  if (byId !== undefined) return byId
  const byName = profiles.filter((profile) => profile.name === bare)
  if (byName.length === 1) return byName[0]
  if (byName.length > 1) throw new HarnessError('harness-ambiguous', `${byName.length} harness profiles are named "${bare}"; pass the profile id`)
  throw new HarnessError('harness-missing', `no harness profile matches "${ref}"; add it with harness_profile_add first`)
}

/** A member or a Lead may only reference a profile that exists and is enabled. */
export function requireEnabledHarness(profiles, reference, who) {
  const profile = resolveProfile(profiles, reference)
  if (profile.enabled !== true) throw new HarnessError('harness-disabled', `${who} references harness profile "${profile.name}", which is disabled`)
  return profile
}

export function requireHostPermission(value) {
  if (value === undefined || value === null) return undefined
  const text = String(value).trim()
  if (text === '') return undefined
  if (!HOST_PERMISSIONS.includes(text)) {
    throw new HarnessError('invalid-permission', `permission must be one of ${HOST_PERMISSIONS.join(', ')}`)
  }
  return text
}

export const HOST_PERMISSIONS = Object.freeze(['read-only', 'workspace-write', 'danger-full-access'])

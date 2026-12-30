/**
 * Settings and host aliases. A card never names a raw ssh destination: it names
 * an alias from this allowlist, so a model-chosen value cannot reach an
 * arbitrary host with the local ssh agent.
 */
import path from 'node:path'

export const AGENT_KINDS = ['dsh', 'claude', 'codex', 'custom']
export const EXECUTION_MODES = ['direct', 'proxy']
export const WORKSPACE_KINDS = ['in-place', 'git']

const DEFAULTS = Object.freeze({
  enabled: true,
  stateDir: '',
  defaultHost: '',
  defaultAgent: 'dsh',
  defaultMode: 'direct',
  perHostCap: 2,
  hosts: [],
  agentCommands: [],
  workspaces: {},
})

function normalizeHostEntry(entry) {
  if (entry === null || typeof entry !== 'object') return null
  const alias = typeof entry.alias === 'string' ? entry.alias.trim() : ''
  const target = typeof entry.target === 'string' ? entry.target.trim() : ''
  if (alias === '' || target === '') return null
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(alias)) return null
  if (target.startsWith('-') || !/^[A-Za-z0-9._@:[\]]+$/.test(target)) return null
  return {
    alias,
    target,
    port: Number.isInteger(entry.port) && entry.port > 0 && entry.port < 65536 ? entry.port : null,
    tags: Array.isArray(entry.tags) ? entry.tags.filter((tag) => typeof tag === 'string').slice(0, 16) : [],
    description: typeof entry.description === 'string' ? entry.description.slice(0, 200) : '',
  }
}

export function normalizeSettings(config) {
  const input = config !== null && typeof config === 'object' ? config : {}
  const hosts = []
  for (const entry of Array.isArray(input.hosts) ? input.hosts : []) {
    const host = normalizeHostEntry(entry)
    if (host !== null && !hosts.some((known) => known.alias === host.alias)) hosts.push(host)
  }
  const cap = Number.isInteger(input.perHostCap) ? Math.min(Math.max(input.perHostCap, 1), 16) : DEFAULTS.perHostCap
  return Object.freeze({
    enabled: input.enabled !== false,
    stateDir: typeof input.stateDir === 'string' && input.stateDir.trim().startsWith('/') ? path.resolve(input.stateDir.trim()) : '',
    defaultHost: typeof input.defaultHost === 'string' ? input.defaultHost.trim() : DEFAULTS.defaultHost,
    defaultAgent: AGENT_KINDS.includes(input.defaultAgent) ? input.defaultAgent : DEFAULTS.defaultAgent,
    defaultMode: EXECUTION_MODES.includes(input.defaultMode) ? input.defaultMode : DEFAULTS.defaultMode,
    perHostCap: cap,
    hosts,
    agentCommands: Array.isArray(input.agentCommands) ? input.agentCommands.slice(0, 16) : [],
    workspaces: normalizeWorkspaces(input.workspaces),
  })
}

function normalizeWorkspaces(input) {
  const out = {}
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return out
  for (const [key, value] of Object.entries(input)) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(key)) continue
    if (typeof value !== 'string' || !value.trim().startsWith('/')) continue
    out[key] = path.resolve(value.trim())
  }
  return out
}

export function hostAliases(settings) {
  return settings.hosts.map((host) => ({
    alias: host.alias,
    port: host.port,
    tags: host.tags,
    ...(host.description === '' ? {} : { description: host.description }),
  }))
}

export function resolveHost(settings, alias) {
  const wanted = typeof alias === 'string' && alias.trim() !== '' ? alias.trim() : settings.defaultHost
  if (wanted === '') {
    return {
      ok: false,
      code: 'host-required',
      message: settings.hosts.length === 0
        ? 'no host alias is configured; add {alias, target} entries to the plugin hosts setting first'
        : `host is required; configured aliases: ${settings.hosts.map((host) => host.alias).join(', ')}`,
    }
  }
  const found = settings.hosts.find((host) => host.alias === wanted)
  if (found === undefined) {
    return {
      ok: false,
      code: 'host-unknown',
      message: `"${wanted}" is not a configured host alias; configure it before a card may reach it`,
    }
  }
  return { ok: true, host: found }
}

/**
 * The ledger path is explicit: an administrator names an absolute stateDir in
 * the plugin settings. The plugin never guesses a home directory, and it never
 * borrows a path from the deployment object.
 */
export function stateRootFrom(settings) {
  return settings.stateDir === '' ? null : settings.stateDir
}

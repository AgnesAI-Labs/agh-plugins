import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Default host registry location. Override with AGH_SSH_CONFIG. */
export function registryPath() {
  const override = process.env.AGH_SSH_CONFIG
  if (typeof override === 'string' && override.trim() !== '') return path.resolve(override.trim())
  const configHome = process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME !== ''
    ? process.env.XDG_CONFIG_HOME
    : path.join(os.homedir(), '.config')
  return path.join(configHome, 'agh-ssh', 'hosts.json')
}

function expandHome(value) {
  if (typeof value !== 'string') return value
  if (value === '~') return os.homedir()
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2))
  return value
}

function normalizeTags(value) {
  if (Array.isArray(value)) return value.filter((tag) => typeof tag === 'string' && tag !== '')
  if (typeof value === 'string' && value.trim() !== '') return value.split(',').map((tag) => tag.trim()).filter(Boolean)
  return []
}

function baseHost(alias) {
  const now = Date.now()
  return {
    alias,
    host: alias,
    port: 22,
    user: os.userInfo().username,
    auth: 'agent',
    identityFile: undefined,
    proxyJump: [],
    proxyCommand: undefined,
    forwardAgent: false,
    description: undefined,
    environment: undefined,
    tags: [],
    location: undefined,
    createdAt: now,
    updatedAt: now,
    origin: 'registry',
  }
}

export function normalizeHost(input, fallbackAlias) {
  const alias = typeof input?.alias === 'string' && input.alias.trim() !== '' ? input.alias.trim() : fallbackAlias
  if (!alias) throw new Error('host entry requires an alias')
  const host = baseHost(alias)
  if (alias.startsWith('-')) throw new Error(`host alias '${alias}' must not start with '-'`)
  const merged = { ...host, ...input, alias }
  merged.host = typeof merged.host === 'string' && merged.host !== '' ? merged.host : alias
  if (merged.host.startsWith('-')) throw new Error(`host name for '${alias}' must not start with '-'`)
  merged.port = Number.isSafeInteger(merged.port) && merged.port > 0 && merged.port < 65536 ? merged.port : 22
  merged.user = typeof merged.user === 'string' && merged.user !== '' ? merged.user : host.user
  merged.auth = merged.auth === 'key' || merged.auth === 'password' ? merged.auth : 'agent'
  merged.identityFile = typeof merged.identityFile === 'string' && merged.identityFile !== '' ? expandHome(merged.identityFile) : undefined
  if (merged.identityFile !== undefined && merged.auth === 'agent') merged.auth = 'key'
  merged.proxyJump = normalizeTags(merged.proxyJump)
  merged.proxyCommand = typeof merged.proxyCommand === 'string' && merged.proxyCommand !== '' ? merged.proxyCommand : undefined
  merged.forwardAgent = merged.forwardAgent === true
  merged.tags = normalizeTags(merged.tags)
  merged.passwordEnv = typeof merged.passwordEnv === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(merged.passwordEnv) ? merged.passwordEnv : undefined
  merged.secretRef = typeof merged.secretRef === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(merged.secretRef) ? merged.secretRef : undefined
  merged.passphraseEnv = typeof merged.passphraseEnv === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(merged.passphraseEnv) ? merged.passphraseEnv : undefined
  merged.description = typeof merged.description === 'string' ? merged.description : undefined
  merged.environment = typeof merged.environment === 'string' && merged.environment !== '' ? merged.environment : undefined
  merged.location = typeof merged.location === 'string' && merged.location !== '' ? merged.location : undefined
  merged.createdAt = Number.isSafeInteger(merged.createdAt) ? merged.createdAt : host.createdAt
  merged.updatedAt = Number.isSafeInteger(merged.updatedAt) ? merged.updatedAt : merged.createdAt
  merged.origin = 'registry'
  return merged
}

/** Persist registry hosts atomically (0700 directory, 0600 file). */
export function saveRegistry(hosts, file = registryPath()) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = path.join(dir, `.hosts-${process.pid}-${Date.now()}.tmp`)
  const rows = hosts.map(({ origin, ...rest }) => rest)
  fs.writeFileSync(tmp, JSON.stringify({ hosts: rows }, null, 2) + '\n', { mode: 0o600 })
  fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, file)
  return rows.length
}

/** Create or update one registry host. proxyCommand and proxyJump stay file-only. */
export function upsertHost(patch, file = registryPath()) {
  const registry = loadRegistry(file)
  const alias = typeof patch?.alias === 'string' ? patch.alias.trim() : ''
  if (alias === '') throw new Error('alias is required')
  if (patch.proxyCommand !== undefined || patch.proxyJump !== undefined) {
    throw new Error('proxyCommand and proxyJump are configured by the user in the registry file, not by the agent')
  }
  const index = registry.hosts.findIndex((host) => host.alias === alias)
  const now = Date.now()
  const base = index >= 0 ? registry.hosts[index] : normalizeHost({ ...patch, alias }, alias)
  const merged = normalizeHost({ ...base, ...patch, alias, createdAt: base.createdAt, updatedAt: now }, alias)
  if (index >= 0) registry.hosts[index] = merged
  else registry.hosts.push(merged)
  saveRegistry(registry.hosts, file)
  return merged
}

/** Remove one registry host by alias. */
export function removeHost(alias, file = registryPath()) {
  const registry = loadRegistry(file)
  const next = registry.hosts.filter((host) => host.alias !== alias)
  if (next.length === registry.hosts.length) return false
  saveRegistry(next, file)
  return true
}

export function loadRegistry(file = registryPath()) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { hosts: [], path: file }
    throw new Error(`cannot read host registry ${file}: ${error?.message ?? error}`)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`host registry ${file} is not valid JSON: ${error?.message ?? error}`)
  }
  const rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.hosts) ? parsed.hosts : []
  const hosts = []
  for (const row of rows) {
    if (!row || typeof row !== 'object' || typeof row.alias !== 'string' || row.alias.trim() === '') continue
    hosts.push(normalizeHost(row, row.alias))
  }
  return { hosts, path: file }
}

const SSH_CONFIG_KEYS = new Map([
  ['hostname', 'host'],
  ['port', 'port'],
  ['user', 'user'],
  ['identityfile', 'identityFile'],
  ['proxyjump', 'proxyJump'],
  ['proxycommand', 'proxyCommand'],
  ['forwardagent', 'forwardAgent'],
])

/**
 * Parse an OpenSSH client configuration. `Include` files are read recursively, every alias on a
 * `Host` line becomes an entry, and wildcard or `Match` blocks are skipped with a recorded reason
 * so an imported inventory never loses hosts silently.
 */
export function parseSshConfig(text, { file = '<memory>', depth = 0, diagnostics = [] } = {}) {
  const entries = []
  let current = null
  let skipReason = null
  const flush = () => {
    if (current !== null && current.aliases.length > 0) {
      for (const alias of current.aliases) entries.push({ ...current.values, alias })
    }
    current = null
  }
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = /^([A-Za-z]+)(?:\s*=\s*|\s+)(.*)$/.exec(line)
    if (!match) continue
    const key = match[1].toLowerCase()
    const value = match[2].trim()
    if (key === 'include') {
      if (depth >= 8) {
        diagnostics.push({ file, reason: 'include-depth', detail: value })
        continue
      }
      for (const target of value.split(/\s+/)) {
        const pattern = expandHome(target.replace(/^"|"$/g, ''))
        const base = path.dirname(file)
        const candidates = /[*?]/.test(pattern)
          ? fs.globSync(pattern.startsWith('/') ? pattern : path.join(base, pattern))
          : [pattern.startsWith('/') ? pattern : path.join(base, pattern)]
        for (const included of candidates) {
          try {
            entries.push(...parseSshConfig(fs.readFileSync(included, 'utf8'), { file: included, depth: depth + 1, diagnostics }))
          } catch (error) {
            diagnostics.push({ file: included, reason: 'include-unreadable', detail: error?.message ?? String(error) })
          }
        }
      }
      continue
    }
    if (key === 'match') {
      flush()
      skipReason = 'match-block'
      diagnostics.push({ file, reason: 'match-block', detail: value })
      continue
    }
    if (key === 'host') {
      flush()
      skipReason = null
      const aliases = value.split(/\s+/).filter(Boolean)
      const usable = aliases.filter((alias) => !/[*?!]/.test(alias))
      if (usable.length !== aliases.length) diagnostics.push({ file, reason: 'wildcard-host', detail: value })
      if (usable.length === 0) {
        skipReason = 'wildcard-host'
        continue
      }
      current = { aliases: usable, values: {} }
      continue
    }
    if (skipReason !== null || current === null) continue
    const field = SSH_CONFIG_KEYS.get(key)
    if (!field) continue
    if (field === 'port') {
      const port = Number(value)
      if (Number.isSafeInteger(port) && port > 0 && port < 65536) current.values.port = port
    } else if (field === 'forwardAgent') {
      current.values.forwardAgent = value.toLowerCase() === 'yes' || value === 'true'
    } else if (field === 'proxyJump') {
      current.values.proxyJump = value.split(',').map((part) => part.trim()).filter(Boolean)
    } else if (field === 'identityFile') {
      current.values.identityFile = expandHome(value.replace(/^"|"$/g, ''))
    } else {
      current.values[field] = value
    }
  }
  flush()
  return entries.map((entry) => ({ ...normalizeHost(entry, entry.alias), origin: 'ssh-config' }))
}

let lastImportDiagnostics = []

export function readSshClientConfig(file = path.join(os.homedir(), '.ssh', 'config')) {
  try {
    const diagnostics = []
    const hosts = parseSshConfig(fs.readFileSync(file, 'utf8'), { file, diagnostics })
    lastImportDiagnostics = diagnostics
    return hosts
  } catch {
    lastImportDiagnostics = []
    return []
  }
}

/** Diagnostics from the most recent OpenSSH configuration import. */
export function sshConfigDiagnostics() {
  return lastImportDiagnostics
}

/** Registry entries win over OpenSSH config entries with the same alias. */
export function listHosts(query) {
  const registry = loadRegistry()
  const byAlias = new Map()
  for (const host of readSshClientConfig()) byAlias.set(host.alias, host)
  for (const host of registry.hosts) byAlias.set(host.alias, host)
  const hosts = [...byAlias.values()].sort((a, b) => a.alias.localeCompare(b.alias))
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
  if (needle === '') return hosts
  return hosts.filter((host) =>
    [host.alias, host.host, host.description ?? '', host.environment ?? '', host.location ?? '', ...host.tags]
      .join(' ')
      .toLowerCase()
      .includes(needle),
  )
}

export function getHost(alias) {
  if (typeof alias !== 'string' || alias.trim() === '') throw new Error('alias is required')
  const host = listHosts().find((entry) => entry.alias === alias.trim())
  if (!host) throw new Error(`unknown host alias '${alias}'; call ssh_list to see configured hosts`)
  return host
}

/** Destination plus client arguments for the system OpenSSH client. */
export function connectionFor(host) {
  if (host.origin === 'ssh-config') return { dest: host.alias, args: [] }
  const args = ['-p', String(host.port), '-l', host.user]
  if (host.identityFile !== undefined) args.push('-i', host.identityFile)
  if (host.forwardAgent) args.push('-o', 'ForwardAgent=yes')
  if (host.proxyJump.length > 0) args.push('-o', `ProxyJump=${host.proxyJump.join(',')}`)
  if (host.proxyCommand !== undefined) args.push('-o', `ProxyCommand=${host.proxyCommand}`)
  return { dest: host.host, args }
}

export function publicRow(host) {
  return {
    alias: host.alias,
    host: host.host,
    port: host.port,
    user: host.user,
    auth: host.auth,
    keyReady: host.identityFile !== undefined ? fs.existsSync(host.identityFile) : host.auth === 'agent',
    proxyJump: host.proxyJump,
    proxyCommandConfigured: host.proxyCommand !== undefined,
    forwardAgent: host.forwardAgent,
    description: host.description,
    environment: host.environment,
    tags: host.tags,
    location: host.location,
    origin: host.origin,
    createdAt: host.createdAt,
    updatedAt: host.updatedAt,
  }
}

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DEFAULT_PORT = 22
const MAX_INCLUDE_DEPTH = 4

export function aghHome() {
  const explicit = process.env.AGH_HOME
  return explicit && explicit.trim() ? path.resolve(explicit) : path.join(os.homedir(), '.agh')
}

export function hostStorePath() {
  const explicit = process.env.AGH_SSH_HOSTS_FILE
  if (explicit && explicit.trim()) return expandHome(explicit.trim())
  return path.join(aghHome(), 'agh-ssh.json')
}

export function sshConfigPath() {
  const explicit = process.env.AGH_SSH_CONFIG
  if (explicit && explicit.trim()) return expandHome(explicit.trim())
  return path.join(os.homedir(), '.ssh', 'config')
}

export function expandHome(value) {
  if (typeof value !== 'string') return value
  if (value === '~') return os.homedir()
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2))
  return value
}

function first(value) {
  return Array.isArray(value) ? value[0] : value
}

function splitWords(value) {
  return String(value || '').trim().split(/\s+/).filter(Boolean)
}

function isWildcard(alias) {
  return !alias || alias.startsWith('!') || /[*?]/.test(alias)
}

function parseSshConfig(text, filePath) {
  const hosts = []
  let block = null
  const flush = () => {
    if (!block) return
    const aliases = block.aliases.filter((alias) => !isWildcard(alias))
    for (const alias of aliases) {
      const hostName = first(block.values.hostname) || alias
      const identity = first(block.values.identityfile)
      const agent = first(block.values.identityagent)
      const passwordEnv = first(block.values.passwordenv)
      const keyPath = identity ? expandHome(identity.replace(/^"|"$/g, '')) : undefined
      const auth = keyPath ? 'key' : passwordEnv ? 'password' : 'agent'
      const forwardAgent = /^(yes|true|on)$/i.test(first(block.values.forwardagent) || '')
      hosts.push({
        alias,
        host: hostName.replace(/%h/g, alias),
        port: Number(first(block.values.port) || DEFAULT_PORT) || DEFAULT_PORT,
        user: first(block.values.user) || os.userInfo().username,
        auth,
        keyPath,
        passphraseEnv: first(block.values.passphraseenv),
        passwordEnv,
        agentPath: agent ? expandHome(agent) : undefined,
        proxyJump: splitWords((first(block.values.proxyjump) || '').replace(/,/g, ' ')),
        proxyCommand: first(block.values.proxycommand) || undefined,
        forwardAgent,
        source: 'ssh-config',
        description: undefined,
        environment: undefined,
        tags: [],
        location: filePath,
        createdAt: 0,
        updatedAt: 0
      })
    }
    block = null
  }
  // A recursive Include is resolved by the caller; here nested directives are read in place.
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s+/, '')
    if (!line || line.startsWith('#')) continue
    const keywordMatch = /^([A-Za-z]+)\s*(?:=\s*)?(.*)$/.exec(line)
    if (!keywordMatch) continue
    const key = keywordMatch[1].toLowerCase()
    const value = keywordMatch[2].trim()
    if (key === 'host') {
      flush()
      block = { aliases: splitWords(value), values: {} }
      continue
    }
    if (key === 'match') {
      flush()
      continue
    }
    if (!block) continue
    if (value === '') continue
    const slot = key === 'hostname' ? 'hostname'
      : key === 'user' ? 'user'
        : key === 'port' ? 'port'
          : key === 'identityfile' ? 'identityfile'
            : key === 'identityagent' ? 'identityagent'
              : key === 'proxyjump' ? 'proxyjump'
                : key === 'proxycommand' ? 'proxycommand'
                  : key === 'forwardagent' ? 'forwardagent'
                    : key === 'passwordenv' ? 'passwordenv'
                      : undefined
    if (!slot) continue
    if (block.values[slot] === undefined) block.values[slot] = value
  }
  flush()
  return hosts
}

function readSshConfig(filePath, depth = 0, seen = new Set()) {
  if (depth > MAX_INCLUDE_DEPTH) return []
  const resolved = path.resolve(filePath)
  if (seen.has(resolved)) return []
  seen.add(resolved)
  let text
  try {
    text = fs.readFileSync(resolved, 'utf8')
  } catch {
    return []
  }
  const hosts = []
  const includeFiles = []
  for (const rawLine of text.split(/\r?\n/)) {
    const match = /^\s*include\s+(.+?)\s*$/i.exec(rawLine)
    if (!match) continue
    for (const token of splitWords(match[1])) {
      const target = expandHome(token)
      if (/[*?[]/.test(target)) continue
      includeFiles.push(target.startsWith('/') ? target : path.join(path.dirname(resolved), target))
    }
  }
  const ownText = text.split(/\r?\n/).filter((line) => !/^\s*include\s+/i.test(line)).join('\n')
  hosts.push(...parseSshConfig(ownText, resolved))
  for (const included of includeFiles) hosts.push(...readSshConfig(included, depth + 1, seen))
  return hosts
}

function asString(value, max = 512) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed && trimmed.length <= max ? trimmed : undefined
}

function asTags(value) {
  if (!Array.isArray(value)) return []
  return value.filter((tag) => typeof tag === 'string' && tag.trim() && tag.length <= 64).map((tag) => tag.trim()).slice(0, 16)
}

function normalizeHost(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const alias = asString(raw.alias, 128)
  if (!alias || isWildcard(alias)) return null
  const auth = raw.auth === 'password' || raw.auth === 'agent' || raw.auth === 'key' ? raw.auth : undefined
  const keyPath = asString(raw.keyPath) ? expandHome(raw.keyPath.trim()) : undefined
  const proxyJump = Array.isArray(raw.proxyJump)
    ? raw.proxyJump.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim()).slice(0, 8)
    : splitWords(raw.proxyJump || '')
  return {
    alias,
    host: asString(raw.host, 253) || alias,
    port: Number.isInteger(raw.port) && raw.port > 0 && raw.port < 65536 ? raw.port : DEFAULT_PORT,
    user: asString(raw.user, 128) || os.userInfo().username,
    auth: auth || (keyPath ? 'key' : raw.passwordEnv ? 'password' : 'agent'),
    keyPath,
    passphraseEnv: asString(raw.passphraseEnv, 128),
    passwordEnv: asString(raw.passwordEnv, 128),
    agentPath: asString(raw.agentPath) ? expandHome(raw.agentPath.trim()) : undefined,
    proxyJump,
    proxyCommand: asString(raw.proxyCommand, 4096),
    forwardAgent: raw.forwardAgent === true,
    description: asString(raw.description, 256),
    environment: asString(raw.environment, 64),
    tags: asTags(raw.tags),
    location: asString(raw.location, 512),
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : 0,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : index
  }
}

function readHostFile() {
  let text
  try {
    text = fs.readFileSync(hostStorePath(), 'utf8')
  } catch {
    return []
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.hosts) ? parsed.hosts : []
  return list.map(normalizeHost).filter(Boolean)
}

export function agentEndpoint(host) {
  if (host?.agentPath && fs.existsSync(host.agentPath)) return host.agentPath
  if (process.platform === 'win32') {
    const pipe = '\\\\.\\pipe\\openssh-ssh-agent'
    if (host?.agentPath === 'pageant') return pipe
    return fs.existsSync(pipe) ? pipe : undefined
  }
  const fromEnv = process.env.SSH_AUTH_SOCK
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv
  return undefined
}

export function loadHosts() {
  const fromFile = readHostFile()
  const fromSsh = readSshConfig(sshConfigPath())
  const merged = new Map()
  for (const host of fromSsh) merged.set(host.alias, host)
  for (const host of fromFile) merged.set(host.alias, { ...merged.get(host.alias), ...host, source: 'hosts-file' })
  const now = Date.now()
  return [...merged.values()].map((host) => ({
    ...host,
    keyReady: host.auth === 'key'
      ? Boolean(host.keyPath && fs.existsSync(host.keyPath))
      : host.auth === 'password'
        ? Boolean(host.passwordEnv && process.env[host.passwordEnv])
        : Boolean(agentEndpoint(host)),
    createdAt: host.createdAt || now,
    updatedAt: host.updatedAt || now
  }))
}

export function findHost(alias) {
  return loadHosts().find((host) => host.alias === alias)
}

export function queryHosts(query) {
  const hosts = loadHosts()
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
  if (!needle) return hosts
  return hosts.filter((host) => [host.alias, host.host, host.user, host.description, host.environment, ...host.tags]
    .filter(Boolean)
    .some((value) => String(value).toLowerCase().includes(needle)))
}

export function publicHost(host) {
  return {
    alias: host.alias,
    host: host.host,
    port: host.port,
    user: host.user,
    auth: host.auth,
    keyReady: host.keyReady,
    proxyJump: host.proxyJump,
    proxyCommandConfigured: Boolean(host.proxyCommand),
    forwardAgent: host.forwardAgent,
    description: host.description,
    environment: host.environment,
    tags: host.tags,
    location: host.location,
    createdAt: host.createdAt,
    updatedAt: host.updatedAt
  }
}

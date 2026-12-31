import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')
const optional = (schema) => ({ ...schema, [Optional]: 'Optional' })
const integer = (minimum, maximum) => ({ [Kind]: 'Integer', type: 'integer', minimum, maximum })
const string = (maxLength, extra = {}) => ({ [Kind]: 'String', type: 'string', maxLength, ...extra })
const boolean = () => ({ [Kind]: 'Boolean', type: 'boolean' })
const enumeration = (...values) => ({
  [Kind]: 'Union',
  anyOf: values.map((value) => ({ [Kind]: 'Literal', type: 'string', const: value })),
})

const SKILL_DIR = fileURLToPath(new URL('./skills/', import.meta.url))
const STATE_VERSION = 1
const DEFAULT_SSH_PORT = 22
const DEFAULT_REMOTE_PORT = 3080
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const DEFAULT_HEALTH_POLL_ATTEMPTS = 30
const DEFAULT_HEALTH_POLL_INTERVAL_MS = 1_000
const MAX_OUTPUT_CHARS = 4_000
const SSH_CONFIG_FILE = 'config'
const INCLUDE_DEPTH_LIMIT = 8
const DEFAULT_IDENTITY_FILES = ['id_ed25519', 'id_ecdsa', 'id_rsa']

const META_BASE = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
  replay: 'never',
  requiresApproval: 'never',
  deferLoading: true,
  discoveryGroup: 'Remote SSH hosts',
}

function toolText(text) {
  return { content: [{ type: 'text', text: String(text) }] }
}

function toolError(text) {
  return { content: [{ type: 'text', text: String(text) }], isError: true }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function clip(text, limit = MAX_OUTPUT_CHARS) {
  const value = String(text ?? '')
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}\n… (${value.length - limit} more characters truncated)`
}

function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

function defaultStateDir() {
  const explicit = typeof process.env.AGH_TAURI_REMOTE_HOME === 'string' ? process.env.AGH_TAURI_REMOTE_HOME.trim() : ''
  if (explicit) return path.resolve(explicit)
  const home = process.env.AGH_HOME
  if (typeof home === 'string' && home.trim()) return path.join(path.resolve(home), 'agh-tauri-remote')
  return path.join(os.homedir(), '.agh', 'agh-tauri-remote')
}

function stateDirOf(input) {
  const explicit = input && typeof input.stateDir === 'string' ? input.stateDir.trim() : ''
  return explicit ? path.resolve(explicit) : defaultStateDir()
}

function homeDir() {
  return process.env.HOME || os.homedir()
}

function sshDir() {
  return path.join(homeDir(), '.ssh')
}

// --- state document ---

function emptyState() {
  return { version: STATE_VERSION, enabled: true, machines: {}, tunnels: {} }
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function normalizeMachineRow(id, raw) {
  if (!raw || typeof raw !== 'object') return null
  const name = typeof raw.name === 'string' ? raw.name : ''
  const host = typeof raw.host === 'string' ? raw.host : ''
  if (!name || !host) return null
  return {
    id,
    name,
    host,
    port: Number.isInteger(raw.port) ? raw.port : DEFAULT_SSH_PORT,
    user: typeof raw.user === 'string' ? raw.user : '',
    remotePort: Number.isInteger(raw.remotePort) ? raw.remotePort : DEFAULT_REMOTE_PORT,
    profileName: typeof raw.profileName === 'string' ? raw.profileName : '',
    identityFile: typeof raw.identityFile === 'string' ? raw.identityFile : '',
    color: typeof raw.color === 'string' ? raw.color : '',
    note: typeof raw.note === 'string' ? raw.note : '',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
  }
}

function readState(dir) {
  const raw = readJsonFile(path.join(dir, 'state.json'), null)
  const state = emptyState()
  if (!raw || typeof raw !== 'object') return state
  const storedSettings = raw.settings && typeof raw.settings === 'object' && !Array.isArray(raw.settings) ? raw.settings : {}
  state.settings = {}
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (key === 'enabled') continue
    if (Number.isInteger(storedSettings[key])) state.settings[key] = storedSettings[key]
  }
  if (typeof storedSettings.enabled === 'boolean') state.settings.enabled = storedSettings.enabled
  state.enabled = typeof storedSettings.enabled === 'boolean' ? storedSettings.enabled : raw.enabled !== false
  if (raw.machines && typeof raw.machines === 'object') {
    for (const [id, row] of Object.entries(raw.machines)) {
      const machine = normalizeMachineRow(id, row)
      if (machine) state.machines[id] = machine
    }
  }
  if (raw.tunnels && typeof raw.tunnels === 'object') {
    for (const [id, row] of Object.entries(raw.tunnels)) {
      if (!row || typeof row !== 'object') continue
      if (!Number.isInteger(row.pid) || row.pid <= 0) continue
      state.tunnels[id] = {
        pid: row.pid,
        localPort: Number.isInteger(row.localPort) ? row.localPort : 0,
        remotePort: Number.isInteger(row.remotePort) ? row.remotePort : DEFAULT_REMOTE_PORT,
        startedAt: typeof row.startedAt === 'string' ? row.startedAt : '',
        logFile: typeof row.logFile === 'string' ? row.logFile : '',
      }
    }
  }
  return state
}

function writeFileAtomic(file, text, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  try {
    fs.writeFileSync(temp, text, { mode, flag: 'wx' })
    fs.renameSync(temp, file)
  } catch (error) {
    try { fs.rmSync(temp, { force: true }) } catch {}
    throw error
  }
}

function writeState(dir, state) {
  writeFileAtomic(path.join(dir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`)
}

function secretsFile(dir) {
  return path.join(dir, 'secrets.json')
}

function readSecrets(dir) {
  const raw = readJsonFile(secretsFile(dir), {})
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
}

function writeSecrets(dir, secrets) {
  writeFileAtomic(secretsFile(dir), `${JSON.stringify(secrets, null, 2)}\n`)
}

function machineIdOf(name) {
  return name.trim().toLowerCase().replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
}

function findMachine(state, key) {
  if (typeof key !== 'string' || !key.trim()) return null
  const direct = state.machines[key]
  if (direct) return direct
  const id = machineIdOf(key)
  if (state.machines[id]) return state.machines[id]
  const lowered = key.trim().toLowerCase()
  for (const machine of Object.values(state.machines)) {
    if (machine.name.toLowerCase() === lowered || machine.host.toLowerCase() === lowered) return machine
  }
  return null
}

// --- ~/.ssh/config discovery (same matching rules as the OpenSSH client) ---

function globMatches(glob, value) {
  let globIndex = 0
  let valueIndex = 0
  let starGlob = -1
  let starValue = -1
  while (valueIndex < value.length) {
    const g = glob[globIndex]
    if (g === '*') {
      starGlob = globIndex
      starValue = valueIndex
      globIndex += 1
    } else if (g === '?' || g === value[valueIndex]) {
      globIndex += 1
      valueIndex += 1
    } else if (starGlob !== -1) {
      globIndex = starGlob + 1
      starValue += 1
      valueIndex = starValue
    } else {
      return false
    }
  }
  while (glob[globIndex] === '*') globIndex += 1
  return globIndex === glob.length
}

function hostPatternMatches(pattern, host) {
  const lowered = host.toLowerCase()
  for (const alternative of pattern.split(',')) {
    const negated = alternative.startsWith('!')
    const body = negated ? alternative.slice(1) : alternative
    if (globMatches(body.toLowerCase(), lowered)) return !negated
  }
  return false
}

function expandPathTokens(value, home, host, user) {
  let out = value
  if (out === '~') out = home
  else if (out.startsWith('~/')) out = path.join(home, out.slice(2))
  return out.replaceAll('%d', home).replaceAll('%h', host).replaceAll('%r', user)
}

function parseSshConfig(text) {
  const blocks = []
  let current
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/#.*$/u, '').trim()
    if (line === '') continue
    const equals = line.indexOf('=')
    const key = (equals === -1 ? line.split(/\s+/u)[0] : line.slice(0, equals)).trim().toLowerCase()
    if (key === '') continue
    const value = equals === -1 ? line.slice(key.length).trim() : line.slice(equals + 1).trim()
    if (value === '') continue
    if (key === 'host') {
      current = { patterns: value.split(/\s+/u).filter((part) => part !== ''), values: {} }
      blocks.push(current)
      continue
    }
    if (current === undefined) {
      if (key === 'include') {
        current = { patterns: [], values: {} }
        blocks.push(current)
      } else {
        continue
      }
    }
    const values = current.values[key] ?? (current.values[key] = [])
    values.push(value)
  }
  return blocks
}

function collectConfigBlocks(file, depth, visited, out) {
  if (depth > INCLUDE_DEPTH_LIMIT || visited.has(file)) return
  visited.add(file)
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return
  }
  for (const block of parseSshConfig(text)) {
    const includes = block.values.include
    if (includes === undefined) {
      out.push(block)
      continue
    }
    if (block.patterns.length > 0) {
      const { include: _dropped, ...values } = block.values
      out.push({ patterns: block.patterns, values })
    }
    for (const spec of includes) {
      const dir = sshDir()
      const home = homeDir()
      const expanded = expandPathTokens(spec, home, '', '')
      const absolute = path.isAbsolute(expanded) ? expanded : path.join(dir, expanded)
      const base = path.basename(absolute)
      if (!/[?*]/u.test(base)) {
        collectConfigBlocks(absolute, depth + 1, visited, out)
        continue
      }
      let names = []
      try {
        names = fs.readdirSync(path.dirname(absolute)).sort()
      } catch {
        names = []
      }
      for (const name of names) {
        if (globMatches(base, name)) collectConfigBlocks(path.join(path.dirname(absolute), name), depth + 1, visited, out)
      }
    }
  }
}

function loadSshConfigBlocks() {
  const blocks = []
  collectConfigBlocks(path.join(sshDir(), SSH_CONFIG_FILE), 0, new Set(), blocks)
  return blocks
}

function lookupSshConfig(blocks, host) {
  const settings = { hostName: undefined, user: undefined, port: undefined, identityFiles: [], proxyJump: [] }
  for (const block of blocks) {
    const applies = block.patterns.some((pattern) => hostPatternMatches(pattern, host))
    if (!applies) continue
    const hostname = block.values.hostname?.[0]
    if (settings.hostName === undefined && hostname !== undefined) settings.hostName = hostname
    const user = block.values.user?.[0]
    if (settings.user === undefined && user !== undefined) settings.user = user
    const port = block.values.port?.[0]
    if (settings.port === undefined && port !== undefined && Number.isInteger(Number(port))) settings.port = Number(port)
    if (block.values.identityfile !== undefined) settings.identityFiles.push(...block.values.identityfile)
    if (settings.proxyJump.length === 0 && block.values.proxyjump !== undefined) {
      settings.proxyJump = block.values.proxyjump[0]
        .split(',')
        .map((token) => token.trim())
        .filter((token) => token !== '' && token.toLowerCase() !== 'none')
    }
  }
  return settings
}

function discoverableHosts(blocks) {
  const hosts = new Set()
  for (const block of blocks) {
    for (const pattern of block.patterns) {
      if (pattern === '' || /[?*,!]/u.test(pattern)) continue
      hosts.add(pattern)
    }
  }
  return [...hosts].sort()
}

function resolveTarget(machine) {
  const blocks = loadSshConfigBlocks()
  const settings = lookupSshConfig(blocks, machine.host)
  const user = machine.user !== '' ? machine.user : settings.user ?? ''
  const host = settings.hostName ?? machine.host
  const port = settings.port ?? machine.port ?? DEFAULT_SSH_PORT
  const identityFiles = settings.identityFiles.length > 0
    ? settings.identityFiles.map((file) => expandPathTokens(file, homeDir(), host, user))
    : DEFAULT_IDENTITY_FILES.map((name) => path.join(sshDir(), name)).filter((file) => fs.existsSync(file))
  const identityFile = machine.identityFile !== ''
    ? expandPathTokens(machine.identityFile, homeDir(), host, user)
    : identityFiles[0] ?? ''
  return { host, port, user, identityFile, proxyJump: settings.proxyJump }
}

// --- local process helpers ---

function hasCommand(command) {
  const probe = spawnSync('sh', ['-c', `command -v ${command} >/dev/null 2>&1`], { timeout: 2_000 })
  return probe.status === 0
}

function runCapture(command, args, { timeoutMs = 30_000, env = {}, cwd = undefined, stdinData = null } = {}) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    const child = spawn(command, args, { stdio: [stdinData === null ? 'ignore' : 'pipe', 'pipe', 'pipe'], env: { ...process.env, ...env }, cwd })
    if (stdinData !== null) {
      child.stdin.on('error', () => {})
      child.stdin.end(stdinData)
    }
    const limit = 512 * 1024
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGKILL') } catch {}
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      if (stdout.length < limit) stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < limit) stderr += chunk.toString('utf8')
    })
    const finish = (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    }
    child.on('error', (error) => {
      stderr += `\n${messageOf(error)}`
      finish(null)
    })
    child.on('close', (code) => finish(code))
  })
}

function knownHostsFile(dir) {
  return path.join(dir, 'known_hosts')
}

function sshArgsFor(machine, dir, options = {}) {
  const target = resolveTarget(machine)
  const args = []
  if (target.identityFile) args.push('-i', target.identityFile)
  args.push('-p', String(target.port))
  args.push('-o', `ConnectTimeout=${Math.max(1, Math.round((options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS) / 1000))}`)
  args.push('-o', 'BatchMode=yes')
  args.push('-o', `UserKnownHostsFile=${knownHostsFile(dir)} ${path.join(sshDir(), 'known_hosts')}`)
  args.push('-o', 'StrictHostKeyChecking=yes')
  args.push('-o', 'ServerAliveInterval=15')
  args.push('-o', 'ServerAliveCountMax=3')
  if (options.exitOnForwardFailure) args.push('-o', 'ExitOnForwardFailure=yes')
  for (const jump of target.proxyJump) args.push('-J', jump)
  const destination = target.user ? `${target.user}@${target.host}` : target.host
  args.push(destination)
  return { args, target, destination }
}

function passwordFor(dir, machine) {
  const secrets = readSecrets(dir)
  const row = secrets[machine.id]
  return row && typeof row.password === 'string' && row.password !== '' ? row.password : ''
}

async function runSsh(machine, dir, remoteCommand, options = {}) {
  const { args, target, destination } = sshArgsFor(machine, dir, options)
  const password = passwordFor(dir, machine)
  if (password !== '') {
    if (!hasCommand('sshpass')) {
      return {
        code: null,
        stdout: '',
        stderr: 'saved password cannot be used: the sshpass helper is not installed, so either install sshpass or switch this machine to key/agent authentication',
        timedOut: false,
        destination,
        target,
      }
    }
    const full = ['-e', 'ssh', ...args, remoteCommand]
    const result = await runCapture('sshpass', full, { timeoutMs: options.timeoutMs ?? 30_000, env: { SSHPASS: password }, stdinData: options.stdinData ?? null })
    return { ...result, destination, target }
  }
  const result = await runCapture('ssh', [...args, remoteCommand], { timeoutMs: options.timeoutMs ?? 30_000, stdinData: options.stdinData ?? null })
  return { ...result, destination, target }
}

// --- remote AGH web instance: start, stop, readiness ---

function remoteLogPath(port) {
  return `$HOME/.agh/remote-web-${port}.log`
}

function remotePidPath(port) {
  return `$HOME/.agh/remote-web-${port}.pid`
}

function buildRemoteStartScript(port, profileName) {
  const safePort = String(port).replace(/[^0-9]/g, '')
  const profileArg = profileName ? ` --profile ${shellQuote(profileName)}` : ''
  return `sh -lc ${shellQuote([
    'set -u',
    'mkdir -p "$HOME/.agh"',
    `if ! command -v agh >/dev/null 2>&1; then echo "REMOTE_NOT_INSTALLED: agh is not on PATH"; exit 12; fi`,
    `( agh web --port ${safePort}${profileArg} </dev/null >>"${remoteLogPath(safePort)}" 2>&1 & echo $! > "${remotePidPath(safePort)}" )`,
    `printf "pid=%s\\nlog=%s\\n" "$(cat "${remotePidPath(safePort)}" 2>/dev/null)" "${remoteLogPath(safePort)}"`,
  ].join('; '))}`
}

function buildRemoteStopScript(port) {
  const safePort = String(port).replace(/[^0-9]/g, '')
  return `sh -lc ${shellQuote([
    'set -u',
    'pid=""',
    `if [ -f "${remotePidPath(safePort)}" ]; then pid=$(cat "${remotePidPath(safePort)}" 2>/dev/null || true); fi`,
    'if [ -z "$pid" ]; then pid=$(ss -ltnp 2>/dev/null | grep "[:.]' + safePort + '$" | sed -n "s/.*pid=\\([0-9]*\\).*/\\1/p" | head -n 1); fi',
    'if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then kill "$pid" 2>/dev/null || true; sleep 1; kill -9 "$pid" 2>/dev/null || true; echo "stopped=$pid"; else echo "stopped="; fi',
    `rm -f "${remotePidPath(safePort)}"`,
  ].join('; '))}`
}

async function remoteReadiness(machine, dir, port, timeoutMs) {
  const result = await runSsh(machine, dir, remoteProbeScript(port), { timeoutMs: timeoutMs ?? 15_000 })
  if (result.code !== 0) return { ready: false, detail: oneLine(result.stderr) || `exit ${result.code}` }
  const fields = parseKeyValueLines(result.stdout)
  return { ready: /^[1-9]\d*$/u.test(fields.listening ?? ''), detail: `listening=${fields.listening || '0'}`, version: fields.agh_version || '' }
}

async function waitForRemoteInstance(machine, dir, port, attempts, intervalMs, timeoutMs) {
  let last = { ready: false, detail: 'not probed' }
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    last = await remoteReadiness(machine, dir, port, timeoutMs)
    if (last.ready) return last
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return last
}

// --- host keys: trust on first use ---

function fingerprintOfKeyBlob(blobBase64) {
  const raw = Buffer.from(blobBase64, 'base64')
  return `SHA256:${createHash('sha256').update(raw).digest('base64').replace(/=+$/u, '')}`
}

function readTrustedHosts(dir) {
  const raw = readJsonFile(path.join(dir, 'host-keys.json'), [])
  return Array.isArray(raw) ? raw.filter((row) => row && typeof row.host === 'string' && typeof row.fingerprint === 'string') : []
}

function writeTrustedHosts(dir, rows) {
  writeFileAtomic(path.join(dir, 'host-keys.json'), `${JSON.stringify(rows, null, 2)}\n`)
}

function trustedRecordFor(dir, host, port) {
  const lowered = host.toLowerCase()
  return readTrustedHosts(dir).find((row) => row.host.toLowerCase() === lowered && row.port === port) ?? null
}

async function scanHostKeys(host, port, timeoutMs = 10_000) {
  if (!hasCommand('ssh-keyscan')) {
    return { ok: false, message: 'ssh-keyscan is not installed; it ships with the OpenSSH client and is needed to read a host key before trusting it' }
  }
  const result = await runCapture('ssh-keyscan', ['-T', String(Math.max(1, Math.round(timeoutMs / 1000))), '-p', String(port), host], { timeoutMs })
  const lines = result.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'))
  if (result.code !== 0 || lines.length === 0) {
    return {
      ok: false,
      message: `could not read a host key from ${host}:${port}: ${oneLine(result.stderr) || `ssh-keyscan exited ${result.code}`}`,
    }
  }
  const keys = []
  for (const line of lines) {
    const parts = line.split(/\s+/)
    if (parts.length < 3) continue
    const [, keyType, blob] = parts
    keys.push({ keyType, blob, fingerprint: fingerprintOfKeyBlob(blob), line })
  }
  return keys.length > 0 ? { ok: true, keys } : { ok: false, message: `ssh-keyscan returned no usable key line for ${host}:${port}` }
}

// --- loopback tunnels ---

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error && error.code === 'EPERM'
  }
}

function processLooksLikeSsh(pid) {
  try {
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    return cmdline.includes('ssh')
  } catch {
    return true
  }
}

function portIsFree(host, port, timeoutMs = 700) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    const done = (free) => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(free)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(false))
    socket.once('timeout', () => done(true))
    socket.once('error', () => done(true))
  })
}

async function waitForPort(host, port, attempts, intervalMs, canContinue = () => true) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (!canContinue()) return false
    const free = await portIsFree(host, port)
    if (!free) return true
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return false
}

function tailFile(file, limit = 1_200) {
  try {
    const text = fs.readFileSync(file, 'utf8').trim()
    return text.length > limit ? text.slice(-limit) : text
  } catch {
    return ''
  }
}

// --- remote probes ---

function remoteProbeScript(port) {
  const safePort = String(port).replace(/[^0-9]/g, '')
  return `sh -lc ${shellQuote(
    'bin=$(command -v agh 2>/dev/null || true); '
    + 'ver=$(if [ -n "$bin" ]; then "$bin" --version 2>/dev/null | head -n 1; fi); '
    + `listening=$(ss -ltn 2>/dev/null | grep -c "[:.]${safePort}$" || true); `
    + 'printf "agh_bin=%s\\nagh_version=%s\\nlistening=%s\\n" "$bin" "$ver" "$listening"',
  )}`
}

function parseKeyValueLines(text) {
  const out = {}
  for (const line of String(text).split('\n')) {
    const index = line.indexOf('=')
    if (index <= 0) continue
    out[line.slice(0, index).trim()] = line.slice(index + 1).trim()
  }
  return out
}

function formatTunnelRow(tunnel) {
  const alive = isProcessAlive(tunnel.pid) && processLooksLikeSsh(tunnel.pid)
  return alive
    ? `tunnel pid ${tunnel.pid}, 127.0.0.1:${tunnel.localPort} → remote 127.0.0.1:${tunnel.remotePort}, up since ${tunnel.startedAt || 'unknown time'}`
    : `stale tunnel pid ${tunnel.pid} recorded (process is gone or is not ssh); start a new tunnel`
}

const stateDirParameter = optional(string(4096))

const machineField = { ...string(128, { minLength: 1 }) }

const listParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    includeDiscovered: optional(boolean()),
    stateDir: stateDirParameter,
  },
}

const saveParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['name', 'host'],
  properties: {
    name: { ...machineField },
    host: { ...string(255, { minLength: 1 }) },
    port: optional(integer(1, 65535)),
    user: optional(string(128)),
    remotePort: optional(integer(1, 65535)),
    profileName: optional(string(128)),
    identityFile: optional(string(4096)),
    color: optional(string(32)),
    note: optional(string(500)),
    password: optional(string(512)),
    stateDir: stateDirParameter,
  },
}

const removeParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['machine'],
  properties: {
    machine: { ...machineField },
    forgetSecrets: optional(boolean()),
    stateDir: stateDirParameter,
  },
}

const testParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['machine'],
  properties: {
    machine: { ...machineField },
    timeoutMs: optional(integer(1_000, 120_000)),
    stateDir: stateDirParameter,
  },
}

const trustParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['machine'],
  properties: {
    machine: { ...machineField },
    expectedFingerprint: optional(string(200)),
    stateDir: stateDirParameter,
  },
}

const tunnelStartParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['machine'],
  properties: {
    machine: { ...machineField },
    localPort: optional(integer(1, 65535)),
    remotePort: optional(integer(1, 65535)),
    waitMs: optional(integer(500, 60_000)),
    stateDir: stateDirParameter,
  },
}

const tunnelStopParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['machine'],
  properties: {
    machine: { ...machineField },
    stateDir: stateDirParameter,
  },
}

const probeParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['machine'],
  properties: {
    machine: { ...machineField },
    timeoutMs: optional(integer(1_000, 120_000)),
    stateDir: stateDirParameter,
  },
}

function describeMachineTable(state, dir) {
  const rows = Object.values(state.machines).sort((left, right) => left.name.localeCompare(right.name))
  const lines = [`Remote machines: ${rows.length} saved in ${dir}${state.enabled ? '' : ' (remote feature disabled)'}.`]
  if (rows.length === 0) {
    lines.push('No machine is saved yet; remote_machine_save adds one.')
  } else {
    lines.push('| name | host | ssh port | user | remote port | tunnel |')
    lines.push('| --- | --- | --- | --- | --- | --- |')
    for (const machine of rows) {
      const tunnel = state.tunnels[machine.id]
      const tunnelText = tunnel ? formatTunnelRow(tunnel) : 'none'
      lines.push(`| ${machine.name} | ${machine.host} | ${machine.port} | ${machine.user || '(ssh config)'} | ${machine.remotePort} | ${tunnelText} |`)
    }
  }
  return lines
}

const remoteMachinesList = {
  name: 'remote_machines_list',
  description:
    'List the saved SSH machines with their host, ssh port, user, remote AGH web port and loopback tunnel state, and optionally the Host entries discoverable from ~/.ssh/config that are not saved yet. Reads local state only and never opens a connection. Use it before testing, trusting or tunnelling a machine.',
  parameters: listParameters,
  meta: { ...META_BASE, isReadOnly: true, replay: 'safe' },
  execute(input = {}) {
    try {
      const dir = stateDirOf(input)
      const state = readState(dir)
      const lines = describeMachineTable(state, dir)
      const includeDiscovered = input.includeDiscovered !== false
      if (includeDiscovered) {
        const blocks = loadSshConfigBlocks()
        const saved = new Set(Object.values(state.machines).map((machine) => machine.host.toLowerCase()))
        const discovered = discoverableHosts(blocks).filter((host) => !saved.has(host.toLowerCase()))
        lines.push('')
        if (discovered.length === 0) {
          lines.push(`No unsaved Host entry under ${path.join(sshDir(), SSH_CONFIG_FILE)}.`)
        } else {
          lines.push(`Discovered in ${path.join(sshDir(), SSH_CONFIG_FILE)} and not saved yet (${discovered.length}):`)
          for (const host of discovered.slice(0, 50)) {
            const settings = lookupSshConfig(blocks, host)
            const target = [settings.user, settings.hostName ?? host].filter(Boolean).join('@')
            lines.push(`- ${host} → ${target}${settings.port ? ` port ${settings.port}` : ''}`)
          }
          if (discovered.length > 50) lines.push(`- … ${discovered.length - 50} more`)
        }
      }
      const trusted = readTrustedHosts(dir)
      lines.push('')
      lines.push(`Host keys trusted on first use: ${trusted.length}.`)
      return toolText(lines.join('\n'))
    } catch (error) {
      return toolError(`Listing remote machines failed: ${messageOf(error)}`)
    }
  },
}

const remoteMachineSave = {
  name: 'remote_machine_save',
  description:
    'Create or update one saved SSH machine. name and host are required; port defaults to 22, remotePort defaults to 3080 and is the AGH web port expected on the remote host. user and identityFile override ~/.ssh/config. password is stored in a separate 0600 secrets file; omit it to keep any saved password and pass an empty string to clear it. Saving the same name updates the existing entry and keeps its creation time.',
  parameters: saveParameters,
  meta: { ...META_BASE, isConcurrencySafe: false },
  execute(input = {}) {
    try {
      const dir = stateDirOf(input)
      const name = String(input.name ?? '').trim()
      const host = String(input.host ?? '').trim()
      if (!name) return toolError('Saving a machine failed: name must not be empty.')
      if (!host) return toolError('Saving a machine failed: host must not be empty.')
      if (/[\s/]/u.test(host)) return toolError('Saving a machine failed: host must be a host name or address without spaces or slashes.')
      const state = readState(dir)
      const id = machineIdOf(name)
      if (!id) return toolError('Saving a machine failed: name must contain at least one letter or digit.')
      const existing = state.machines[id]
      const now = new Date().toISOString()
      const port = Number.isInteger(input.port) ? input.port : existing?.port ?? DEFAULT_SSH_PORT
      const remotePort = Number.isInteger(input.remotePort) ? input.remotePort : existing?.remotePort ?? DEFAULT_REMOTE_PORT
      const machine = {
        id,
        name,
        host,
        port,
        remotePort,
        user: typeof input.user === 'string' ? input.user.trim() : existing?.user ?? '',
        profileName: typeof input.profileName === 'string' ? input.profileName.trim() : existing?.profileName ?? '',
        identityFile: typeof input.identityFile === 'string' ? input.identityFile.trim() : existing?.identityFile ?? '',
        color: typeof input.color === 'string' ? input.color.trim() : existing?.color ?? '',
        note: typeof input.note === 'string' ? input.note : existing?.note ?? '',
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      }
      state.machines[id] = machine
      writeState(dir, state)
      let secretState = 'unchanged'
      if (typeof input.password === 'string') {
        const secrets = readSecrets(dir)
        if (input.password === '') {
          if (secrets[id]) delete secrets[id].password
          if (secrets[id] && Object.keys(secrets[id]).length === 0) delete secrets[id]
          secretState = 'cleared'
        } else {
          secrets[id] = { ...(secrets[id] ?? {}), password: input.password }
          secretState = 'saved (0600 secrets file)'
        }
        writeSecrets(dir, secrets)
      }
      const lines = [
        `${existing ? 'Updated' : 'Saved'} machine ${name} (id ${id}).`,
        `Target: ${machine.user ? `${machine.user}@` : ''}${host}:${port}; remote AGH web port ${remotePort}.`,
        `Saved password: ${secretState}.`,
        'Next: remote_host_trust records the host key, remote_machine_test checks SSH reachability.',
      ]
      return toolText(lines.join('\n'))
    } catch (error) {
      return toolError(`Saving a machine failed: ${messageOf(error)}`)
    }
  },
}

const remoteMachineRemove = {
  name: 'remote_machine_remove',
  description:
    'Permanently remove one saved SSH machine, stop its loopback tunnel when one is recorded, and drop its saved password unless forgetSecrets is false. This deletes local records only; nothing is changed on the remote host. The machine name, id or host may identify the entry.',
  parameters: removeParameters,
  meta: { ...META_BASE, isDestructive: true, isConcurrencySafe: false },
  execute(input = {}) {
    try {
      const dir = stateDirOf(input)
      const state = readState(dir)
      const machine = findMachine(state, input.machine)
      if (!machine) return toolError(`Removing a machine failed: no saved machine matches ${JSON.stringify(input.machine)}.`)
      const stopped = []
      const tunnel = state.tunnels[machine.id]
      if (tunnel) {
        if (isProcessAlive(tunnel.pid) && processLooksLikeSsh(tunnel.pid)) {
          try { process.kill(tunnel.pid, 'SIGTERM') } catch {}
        }
        delete state.tunnels[machine.id]
        stopped.push(`tunnel pid ${tunnel.pid} stopped`)
      }
      delete state.machines[machine.id]
      writeState(dir, state)
      let secretText = 'no saved password'
      if (input.forgetSecrets !== false) {
        const secrets = readSecrets(dir)
        if (secrets[machine.id]) {
          delete secrets[machine.id]
          writeSecrets(dir, secrets)
          secretText = 'saved password removed'
        }
      } else {
        secretText = 'saved password kept'
      }
      return toolText([`Removed machine ${machine.name} (id ${machine.id}).`, `Secrets: ${secretText}.`, ...stopped].join('\n'))
    } catch (error) {
      return toolError(`Removing a machine failed: ${messageOf(error)}`)
    }
  },
}

const remoteMachineTest = {
  name: 'remote_machine_test',
  description:
    'Check whether one saved machine accepts an SSH connection: runs uname through the system ssh client with the saved identity, ~/.ssh/config settings and the plugin known_hosts file, reports the remote kernel banner, the remote AGH binary path and the elapsed time, and explains the usual failures (unknown host key, refused connection, authentication). Uses agent or key authentication; a saved password is used only when the sshpass helper is installed. Never changes the remote host.',
  parameters: testParameters,
  meta: { ...META_BASE, isReadOnly: true, isOpenWorld: true, replay: 'safe' },
  async execute(input = {}) {
    try {
      const dir = stateDirOf(input)
      const state = readState(dir)
      const machine = findMachine(state, input.machine)
      if (!machine) return toolError(`Testing a machine failed: no saved machine matches ${JSON.stringify(input.machine)}.`)
      const target = resolveTarget(machine)
      const trusted = trustedRecordFor(dir, target.host, target.port)
      const startedAt = Date.now()
      const result = await runSsh(machine, dir, 'uname -srm; printf "agh_bin=%s\\n" "$(command -v agh 2>/dev/null || true)"', {
        timeoutMs: Number.isInteger(input.timeoutMs) ? input.timeoutMs : 20_000,
      })
      const elapsedMs = Date.now() - startedAt
      const fields = parseKeyValueLines(result.stdout)
      const banner = oneLine(result.stdout.split('\n')[0] ?? '')
      const hostTrust = trusted ? `trusted on first use (${trusted.fingerprint})` : `not recorded by this plugin; the OpenSSH client still checks ${path.join(sshDir(), 'known_hosts')}`
      if (result.code === 0) {
        return toolText([
          `SSH connection to ${machine.name} succeeded in ${elapsedMs} ms.`,
          `Destination: ${target.user ? `${target.user}@` : ''}${target.host}:${target.port} (identity: ${target.identityFile || 'agent or ssh config default'}).`,
          `Remote kernel: ${banner || fields.system || 'reported no banner'}.`,
          `Remote AGH binary: ${fields.agh_bin || 'not found on PATH'}.`,
          `Host key: ${hostTrust}.`,
        ].join('\n'))
      }
      const hint = /Host key verification failed|host key is known/iu.test(result.stderr)
        ? ' Run remote_host_trust to record the host key before connecting.'
        : /Permission denied/iu.test(result.stderr)
          ? ' Check the user, the identity file and the remote authorized_keys.'
          : /timed out|Connection refused|No route to host|Could not resolve hostname/iu.test(result.stderr)
            ? ' Check host, port and network reachability.'
            : ''
      return toolError([
        `SSH connection to ${machine.name} failed${result.timedOut ? ' (timed out)' : ''} in ${elapsedMs} ms${result.code === null ? '' : ` with exit ${result.code}`}.`,
        `Destination: ${target.user ? `${target.user}@` : ''}${target.host}:${target.port}.`,
        `Host key: ${hostTrust}.`,
        `Detail: ${oneLine(result.stderr) || 'no output from ssh'}.${hint}`,
      ].join('\n'))
    } catch (error) {
      return toolError(`Testing a machine failed: ${messageOf(error)}`)
    }
  },
}

const remoteHostTrust = {
  name: 'remote_host_trust',
  description:
    'Record the host key of one saved machine on first use. ssh-keyscan reads the keys on the machine port, the tool prints every key type with its SHA256 fingerprint and appends the lines to the plugin known_hosts file plus a host-keys.json record. Pass expectedFingerprint to pin a value you obtained out of band; the tool refuses every key when none matches. Trusting a changed key for an already trusted host replaces the old record. Nothing is written to the remote host.',
  parameters: trustParameters,
  meta: { ...META_BASE, isConcurrencySafe: false, isOpenWorld: true },
  async execute(input = {}) {
    try {
      const dir = stateDirOf(input)
      const state = readState(dir)
      const machine = findMachine(state, input.machine)
      if (!machine) return toolError(`Trusting a host key failed: no saved machine matches ${JSON.stringify(input.machine)}.`)
      const target = resolveTarget(machine)
      const scanned = await scanHostKeys(target.host, target.port)
      if (!scanned.ok) return toolError(`Trusting ${machine.name} failed: ${scanned.message}`)
      const expected = typeof input.expectedFingerprint === 'string' ? input.expectedFingerprint.trim() : ''
      if (expected && !scanned.keys.some((key) => key.fingerprint === expected)) {
        return toolError(`Trusting ${machine.name} failed: none of the scanned keys match the expected fingerprint ${expected}. Scanned: ${scanned.keys.map((key) => `${key.keyType} ${key.fingerprint}`).join(', ')}.`)
      }
      const hostField = target.port === DEFAULT_SSH_PORT ? target.host : `[${target.host}]:${target.port}`
      const lines = scanned.keys.map((key) => `${hostField} ${key.keyType} ${key.blob}`)
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const file = knownHostsFile(dir)
      let existing = ''
      try { existing = fs.readFileSync(file, 'utf8') } catch {}
      const kept = existing.split('\n').filter((line) => {
        const trimmed = line.trim()
        if (!trimmed) return false
        return trimmed.split(/\s+/)[0] !== hostField
      })
      writeFileAtomic(file, `${[...kept, ...lines].join('\n')}\n`, 0o600)
      const records = readTrustedHosts(dir).filter((row) => !(row.host.toLowerCase() === target.host.toLowerCase() && row.port === target.port))
      const now = new Date().toISOString()
      for (const key of scanned.keys) {
        records.push({ host: target.host, port: target.port, keyType: key.keyType, fingerprint: key.fingerprint, trustedAt: now })
      }
      writeTrustedHosts(dir, records)
      return toolText([
        `Host key for ${machine.name} (${hostField}) recorded on first use at ${now}.`,
        ...scanned.keys.map((key) => `- ${key.keyType} ${key.fingerprint}`),
        `Known hosts file: ${file}.`,
        expected ? 'The scanned key matched the expected fingerprint.' : 'No expected fingerprint was supplied; review the printed fingerprints before relying on them.',
      ].join('\n'))
    } catch (error) {
      return toolError(`Trusting a host key failed: ${messageOf(error)}`)
    }
  },
}

const remoteTunnelStart = {
  name: 'remote_tunnel_start',
  description:
    'Open a loopback tunnel to the AGH web port of one saved machine: spawns ssh -N -L 127.0.0.1:<local> :127.0.0.1:<remote> with ExitOnForwardFailure, waits until the local port accepts connections, and records the pid and ports so remote_tunnel_stop can close it. The host key must already be trusted by remote_host_trust. The preferred local port is localPort, then the remote port, then the next free ports; the returned URL is http://127.0.0.1:<local>.',
  parameters: tunnelStartParameters,
  meta: { ...META_BASE, isConcurrencySafe: false, isOpenWorld: true },
  async execute(input = {}) {
    try {
      const dir = stateDirOf(input)
      const state = readState(dir)
      if (!readSettings(state).enabled) return toolError('Starting a tunnel failed: remote hosts are disabled in remote_settings; enable the feature first.')
      const machine = findMachine(state, input.machine)
      if (!machine) return toolError(`Starting a tunnel failed: no saved machine matches ${JSON.stringify(input.machine)}.`)
      if (!hasCommand('ssh')) return toolError('Starting a tunnel failed: the OpenSSH client (ssh) is not installed on this host.')
      const existing = state.tunnels[machine.id]
      if (existing && isProcessAlive(existing.pid) && processLooksLikeSsh(existing.pid)) {
        return toolText(`A tunnel for ${machine.name} is already running.\n${formatTunnelRow(existing)}\nURL: http://127.0.0.1:${existing.localPort}${existing.localPort ? '' : ' (port unknown)'}`)
      }
      if (existing) {
        delete state.tunnels[machine.id]
        writeState(dir, state)
      }
      const target = resolveTarget(machine)
      const trusted = trustedRecordFor(dir, target.host, target.port)
      if (!trusted) {
        return toolError(`Starting a tunnel failed: no host key is trusted for ${target.host}:${target.port}. Run remote_host_trust first, then retry.`)
      }
      const remotePort = Number.isInteger(input.remotePort) ? input.remotePort : machine.remotePort || DEFAULT_REMOTE_PORT
      const preferred = Number.isInteger(input.localPort) ? input.localPort : remotePort
      let localPort = 0
      for (let offset = 0; offset < 5; offset += 1) {
        const candidate = preferred + offset
        if (candidate > 65535) break
        if (await portIsFree('127.0.0.1', candidate)) {
          localPort = candidate
          break
        }
      }
      if (!localPort) return toolError(`Starting a tunnel failed: no free local port between ${preferred} and ${Math.min(preferred + 4, 65535)}.`)
      const logFile = path.join(dir, 'logs', `${machine.id}-${localPort}.log`)
      fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 })
      const fd = fs.openSync(logFile, 'a', 0o600)
      const { args, target: resolved, destination } = sshArgsFor(machine, dir, { exitOnForwardFailure: true })
      const tunnelArgs = [
        '-N',
        '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
        ...args.slice(0, args.length - 1),
        destination,
      ]
      let child
      try {
        child = spawn('ssh', tunnelArgs, { detached: true, stdio: ['ignore', fd, fd] })
      } finally {
        fs.closeSync(fd)
      }
      child.on('error', () => {})
      child.unref()
      const waitMs = Number.isInteger(input.waitMs) ? input.waitMs : DEFAULT_HEALTH_POLL_ATTEMPTS * DEFAULT_HEALTH_POLL_INTERVAL_MS
      const ready = await waitForPort('127.0.0.1', localPort, Math.ceil(waitMs / DEFAULT_HEALTH_POLL_INTERVAL_MS), DEFAULT_HEALTH_POLL_INTERVAL_MS,
        () => Boolean(child.pid) && child.exitCode === null && isProcessAlive(child.pid))
      if (!ready || !child.pid || !isProcessAlive(child.pid)) {
        if (child.pid) {
          try { process.kill(child.pid, 'SIGKILL') } catch {}
        }
        const detail = tailFile(logFile)
        return toolError([
          `Starting a tunnel to ${machine.name} failed: the local port 127.0.0.1:${localPort} never became ready.`,
          `Destination: ${resolved.user ? `${resolved.user}@` : ''}${resolved.host}:${resolved.port} → 127.0.0.1:${remotePort}.`,
          `ssh log (${logFile}): ${detail || 'empty'}`,
        ].join('\n'))
      }
      const tunnel = { pid: child.pid, localPort, remotePort, startedAt: new Date().toISOString(), logFile }
      state.tunnels[machine.id] = tunnel
      writeState(dir, state)
      return toolText([
        `Tunnel to ${machine.name} is listening.`,
        `Local URL: http://127.0.0.1:${localPort}`,
        `Forward: 127.0.0.1:${localPort} → ${resolved.host} 127.0.0.1:${remotePort} (pid ${child.pid}).`,
        `Log: ${logFile}. Stop it with remote_tunnel_stop.`,
      ].join('\n'))
    } catch (error) {
      return toolError(`Starting a tunnel failed: ${messageOf(error)}`)
    }
  },
}

const remoteTunnelStop = {
  name: 'remote_tunnel_stop',
  description:
    'Close the recorded loopback tunnel of one saved machine: sends SIGTERM to the ssh process, escalates to SIGKILL after a short grace period and removes the tunnel record. Reports when a stale record had no live process. The machine record and its host trust are kept.',
  parameters: tunnelStopParameters,
  meta: { ...META_BASE, isOpenWorld: true },
  async execute(input = {}) {
    try {
      const dir = stateDirOf(input)
      const state = readState(dir)
      const machine = findMachine(state, input.machine)
      if (!machine) return toolError(`Stopping a tunnel failed: no saved machine matches ${JSON.stringify(input.machine)}.`)
      const tunnel = state.tunnels[machine.id]
      if (!tunnel) return toolText(`No tunnel is recorded for ${machine.name}; nothing to stop.`)
      const alive = isProcessAlive(tunnel.pid) && processLooksLikeSsh(tunnel.pid)
      if (alive) {
        try { process.kill(tunnel.pid, 'SIGTERM') } catch {}
        for (let wait = 0; wait < 10 && isProcessAlive(tunnel.pid); wait += 1) {
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        if (isProcessAlive(tunnel.pid)) {
          try { process.kill(tunnel.pid, 'SIGKILL') } catch {}
        }
      }
      delete state.tunnels[machine.id]
      writeState(dir, state)
      return toolText([
        alive ? `Tunnel for ${machine.name} stopped (pid ${tunnel.pid}).` : `Stale tunnel record for ${machine.name} removed (pid ${tunnel.pid} was not running).`,
        `The local port 127.0.0.1:${tunnel.localPort} is no longer forwarded.`,
      ].join('\n'))
    } catch (error) {
      return toolError(`Stopping a tunnel failed: ${messageOf(error)}`)
    }
  },
}

const remoteInstanceProbe = {
  name: 'remote_instance_probe',
  description:
    'Read the remote AGH state of one saved machine over SSH without writing anything: whether the agh binary is on PATH, the version it reports, and whether the expected remote web port is listening. Returns a verdict of ready, instance-down, agh-missing or unreachable plus the raw probe fields, so a desktop remote panel can decide whether to start a tunnel.',
  parameters: probeParameters,
  meta: { ...META_BASE, isReadOnly: true, isOpenWorld: true, replay: 'safe' },
  async execute(input = {}) {
    try {
      const dir = stateDirOf(input)
      const state = readState(dir)
      const machine = findMachine(state, input.machine)
      if (!machine) return toolError(`Probing a remote instance failed: no saved machine matches ${JSON.stringify(input.machine)}.`)
      const target = resolveTarget(machine)
      const result = await runSsh(machine, dir, remoteProbeScript(machine.remotePort), {
        timeoutMs: Number.isInteger(input.timeoutMs) ? input.timeoutMs : 20_000,
      })
      if (result.code !== 0) {
        return toolError([
          `Probing ${machine.name} (${target.user ? `${target.user}@` : ''}${target.host}:${target.port}) failed${result.timedOut ? ' (timed out)' : ''}: ${oneLine(result.stderr) || `exit ${result.code}`}`,
          'Verdict: unreachable. Check remote_machine_test and the host trust first.',
        ].join('\n'))
      }
      const fields = parseKeyValueLines(result.stdout)
      const listening = fields.listening === '1' || /^[1-9]\d*$/u.test(fields.listening || '')
      const hasBinary = Boolean(fields.agh_bin)
      const verdict = hasBinary && listening ? 'ready' : hasBinary ? 'instance-down' : 'agh-missing'
      const summary = {
        ready: `The remote AGH web port ${machine.remotePort} is listening.`,
        'instance-down': `The agh binary is installed but nothing listens on port ${machine.remotePort}.`,
        'agh-missing': 'The agh binary is not on the remote PATH; install it on the machine before tunnelling.',
      }[verdict]
      return toolText([
        `Remote instance verdict: ${verdict}. ${summary}`,
        `Machine: ${machine.name} at ${target.user ? `${target.user}@` : ''}${target.host}:${target.port}.`,
        `Remote agh: ${fields.agh_bin || '(not found)'}${fields.agh_version ? ` ${fields.agh_version}` : ''}.`,
        `Remote port ${machine.remotePort} listening flag: ${fields.listening || 'unknown'}.`,
        'Nothing was written on the remote host.',
      ].join('\n'))
    } catch (error) {
      return toolError(`Probing a remote instance failed: ${messageOf(error)}`)
    }
  },
}

// --- settings, connect/disconnect/restart, core versions, sync ---

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  connectTimeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
  healthPollAttempts: 10,
  healthPollIntervalMs: DEFAULT_HEALTH_POLL_INTERVAL_MS,
  installTimeoutMs: 300_000,
})

function readSettings(state) {
  const stored = state.settings && typeof state.settings === 'object' ? state.settings : {}
  return { ...DEFAULT_SETTINGS, ...stored, enabled: state.enabled !== false }
}

function scanSkillRoots(roots) {
  const found = []
  for (const root of roots) {
    let entries = []
    try {
      entries = fs.readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const dir = path.join(root, entry.name)
      if (!fs.existsSync(path.join(dir, 'SKILL.md'))) continue
      found.push({ kind: 'skill', name: entry.name, dir, root })
    }
  }
  return found
}

function scanPluginRoots(roots) {
  const found = []
  for (const root of roots) {
    let entries = []
    try {
      entries = fs.readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const dir = path.join(root, entry.name)
      const manifest = readJsonFile(path.join(dir, 'package.json'), null)
      if (!manifest || !Array.isArray(manifest.agnes?.plugins) || manifest.agnes.plugins.length === 0) continue
      found.push({ kind: 'plugin', name: manifest.name || entry.name, dir, root, version: manifest.version || '' })
    }
  }
  return found
}

function defaultSkillRoots() {
  return [path.join(homeDir(), '.agh', 'skills'), path.join(process.cwd(), 'skills')]
}

function defaultPluginRoots() {
  return [process.cwd(), path.join(homeDir(), '.agh', 'plugins')]
}

const settingsParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    enabled: optional(boolean()),
    connectTimeoutMs: optional(integer(1_000, 600_000)),
    healthPollAttempts: optional(integer(1, 120)),
    healthPollIntervalMs: optional(integer(100, 60_000)),
    installTimeoutMs: optional(integer(1_000, 3_600_000)),
    stateDir: stateDirParameter,
  },
}

const connectParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['machine'],
  properties: {
    machine: { ...machineField },
    remotePort: optional(integer(1, 65535)),
    localPort: optional(integer(1, 65535)),
    startCommand: optional(string(4096)),
    timeoutMs: optional(integer(1_000, 120_000)),
    stateDir: stateDirParameter,
  },
}

const disconnectParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['machine'],
  properties: {
    machine: { ...machineField },
    stopRemote: optional(boolean()),
    stateDir: stateDirParameter,
  },
}

const restartParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['machine'],
  properties: {
    machine: { ...machineField },
    remotePort: optional(integer(1, 65535)),
    startCommand: optional(string(4096)),
    timeoutMs: optional(integer(1_000, 120_000)),
    stateDir: stateDirParameter,
  },
}

const coreListParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['machine'],
  properties: {
    machine: { ...machineField },
    timeoutMs: optional(integer(1_000, 120_000)),
    stateDir: stateDirParameter,
  },
}

const coreInstallParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['machine', 'version'],
  properties: {
    machine: { ...machineField },
    version: { ...string(64, { minLength: 1 }) },
    manager: optional(enumeration('npm', 'pnpm', 'command')),
    command: optional(string(4096)),
    force: optional(boolean()),
    timeoutMs: optional(integer(1_000, 3_600_000)),
    stateDir: stateDirParameter,
  },
}

const syncPreviewParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    skillsRoots: optional({ [Kind]: 'Array', type: 'array', maxItems: 8, items: string(4096) }),
    pluginsRoots: optional({ [Kind]: 'Array', type: 'array', maxItems: 8, items: string(4096) }),
    stateDir: stateDirParameter,
  },
}

const syncApplyParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['machine'],
  properties: {
    machine: { ...machineField },
    skills: optional({ [Kind]: 'Array', type: 'array', maxItems: 64, items: string(128) }),
    plugins: optional({ [Kind]: 'Array', type: 'array', maxItems: 64, items: string(128) }),
    skillsRoots: optional({ [Kind]: 'Array', type: 'array', maxItems: 8, items: string(4096) }),
    pluginsRoots: optional({ [Kind]: 'Array', type: 'array', maxItems: 8, items: string(4096) }),
    remoteSkillsDir: optional(string(4096)),
    restartRemote: optional(boolean()),
    timeoutMs: optional(integer(1_000, 900_000)),
    stateDir: stateDirParameter,
  },
}

const remoteSettings = {
  name: 'remote_settings',
  description:
    'Read or change the remote feature settings: enabled switch, ssh connect timeout, instance readiness poll attempts and interval, and the remote install timeout. Returns the effective values, which are persisted in state.json and used by every later call. Disabling the feature leaves saved machines in place and makes the tools that start work (remote_machine_connect, remote_machine_restart, remote_tunnel_start) refuse to run, while remote_tunnel_stop and remote_machine_disconnect stay available for cleanup.',
  parameters: settingsParameters,
  meta: { ...META_BASE, isConcurrencySafe: false },
  execute(input = {}) {
    try {
      const dir = stateDirOf(input)
      const state = readState(dir)
      const current = readSettings(state)
      const patch = {}
      for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (key === 'enabled' ? typeof input.enabled === 'boolean' : Number.isInteger(input[key])) patch[key] = input[key]
      }
      const changed = Object.keys(patch).length > 0
      if (changed) {
        state.settings = { ...current, ...patch }
        state.enabled = state.settings.enabled !== false
        state.settings.enabled = state.enabled
        writeState(dir, state)
      }
      const effective = readSettings(state)
      return toolText([
        `${changed ? 'Updated' : 'Remote'} settings${changed ? '' : ' (read-only call)'}:`,
        ...Object.entries(effective).map(([key, value]) => `- ${key}: ${value}`),
        `State directory: ${dir}.`,
      ].join('\n'))
    } catch (error) {
      return toolError(`Reading remote settings failed: ${messageOf(error)}`)
    }
  },
}

const remoteMachineConnect = {
  name: 'remote_machine_connect',
  description:
    'Bring one saved machine online: start its remote AGH web instance when the expected port is not listening (agh web on the machine with a pid file and log under ~/.agh, or the machine startCommand), wait for the port, then open the loopback tunnel and return the local URL. Refuses when the remote agh binary is missing and points at remote_core_install. Nothing is written except the remote log and pid file.',
  parameters: connectParameters,
  meta: { ...META_BASE, isConcurrencySafe: false, isOpenWorld: true },
  async execute(input = {}) {
    try {
      const dir = stateDirOf(input)
      const state = readState(dir)
      const settings = readSettings(state)
      if (!settings.enabled) return toolError('Connecting failed: remote hosts are disabled in remote_settings; enable the feature first.')
      const machine = findMachine(state, input.machine)
      if (!machine) return toolError(`Connecting failed: no saved machine matches ${JSON.stringify(input.machine)}.`)
      const remotePort = Number.isInteger(input.remotePort) ? input.remotePort : machine.remotePort || DEFAULT_REMOTE_PORT
      const timeoutMs = Number.isInteger(input.timeoutMs) ? input.timeoutMs : settings.connectTimeoutMs
      const before = await remoteReadiness(machine, dir, remotePort, timeoutMs)
      let started = 'already listening'
      let detail = before.detail
      if (!before.ready) {
        const startCommand = typeof input.startCommand === 'string' && input.startCommand.trim() !== ''
          ? `sh -lc ${shellQuote(input.startCommand.trim())}`
          : buildRemoteStartScript(remotePort, machine.profileName)
        const launch = await runSsh(machine, dir, startCommand, { timeoutMs })
        if (launch.code !== 0) {
          const output = oneLine(`${launch.stdout} ${launch.stderr}`)
          if (/REMOTE_NOT_INSTALLED|not found|command not found/iu.test(output)) {
            return toolError(`Connecting to ${machine.name} failed: the remote agh binary is missing. Use remote_core_install, then retry. Detail: ${output}`)
          }
          return toolError(`Connecting to ${machine.name} failed while starting the remote instance: ${output || `exit ${launch.code}`}`)
        }
        started = oneLine(launch.stdout) || 'started'
        const ready = await waitForRemoteInstance(machine, dir, remotePort, settings.healthPollAttempts, settings.healthPollIntervalMs, timeoutMs)
        if (!ready.ready) {
          const tail = await runSsh(machine, dir, `sh -lc ${shellQuote(`tail -n 5 ${remoteLogPath(remotePort)} 2>/dev/null || true`)}`, { timeoutMs: 10_000 })
          return toolError(`Connecting to ${machine.name} failed: the remote instance never listened on port ${remotePort}. Start output: ${started}. Log tail: ${oneLine(tail.stdout) || 'empty'}`)
        }
        detail = ready.detail
      }
      const tunnel = await remoteTunnelStart.execute({ machine: machine.name, remotePort, localPort: input.localPort, stateDir: dir })
      if (tunnel.isError) return tunnel
      return toolText([
        `Machine ${machine.name} is connected.`,
        `Remote instance: ${remotePort} ${before.ready ? 'was already listening' : 'started now'} (${detail}).`,
        tunnel.content[0].text,
      ].join('\n'))
    } catch (error) {
      return toolError(`Connecting failed: ${messageOf(error)}`)
    }
  },
}

const remoteMachineDisconnect = {
  name: 'remote_machine_disconnect',
  description:
    'Take one saved machine offline: stop its loopback tunnel, and unless stopRemote is false also stop the remote AGH web instance recorded by its pid file or found on the port (SIGTERM then SIGKILL). The machine record, host trust and saved secrets stay untouched.',
  parameters: disconnectParameters,
  meta: { ...META_BASE, isConcurrencySafe: false, isOpenWorld: true },
  async execute(input = {}) {
    try {
      const dir = stateDirOf(input)
      const state = readState(dir)
      const machine = findMachine(state, input.machine)
      if (!machine) return toolError(`Disconnecting failed: no saved machine matches ${JSON.stringify(input.machine)}.`)
      const lines = []
      const tunnel = await remoteTunnelStop.execute({ machine: machine.name, stateDir: dir })
      lines.push(tunnel.content[0].text)
      let remoteFailed = false
      if (input.stopRemote !== false) {
        const stop = await runSsh(machine, dir, buildRemoteStopScript(machine.remotePort || DEFAULT_REMOTE_PORT), { timeoutMs: 20_000 })
        remoteFailed = stop.code !== 0
        lines.push(stop.code === 0
          ? `Remote instance on port ${machine.remotePort || DEFAULT_REMOTE_PORT}: ${oneLine(stop.stdout) || 'stop requested'}.`
          : `Remote instance stop failed: ${oneLine(stop.stderr) || `exit ${stop.code}`}.`)
      } else {
        lines.push('Remote instance left running (stopRemote=false).')
      }
      const body = [`Machine ${machine.name} is disconnected.`, ...lines].join('\n')
      return remoteFailed ? toolError(body) : toolText(body)
    } catch (error) {
      return toolError(`Disconnecting failed: ${messageOf(error)}`)
    }
  },
}

const remoteMachineRestart = {
  name: 'remote_machine_restart',
  description:
    'Restart the remote AGH web instance of one saved machine: stop the recorded process, start it again with agh web on the machine port (or the supplied startCommand), wait for the port to listen and report the new pid and log. Does not touch the tunnel.',
  parameters: restartParameters,
  meta: { ...META_BASE, isConcurrencySafe: false, isOpenWorld: true },
  async execute(input = {}) {
    try {
      const dir = stateDirOf(input)
      const state = readState(dir)
      const settings = readSettings(state)
      if (!settings.enabled) return toolError('Restarting failed: remote hosts are disabled in remote_settings; enable the feature first.')
      const machine = findMachine(state, input.machine)
      if (!machine) return toolError(`Restarting failed: no saved machine matches ${JSON.stringify(input.machine)}.`)
      const remotePort = Number.isInteger(input.remotePort) ? input.remotePort : machine.remotePort || DEFAULT_REMOTE_PORT
      const timeoutMs = Number.isInteger(input.timeoutMs) ? input.timeoutMs : settings.connectTimeoutMs
      const stop = await runSsh(machine, dir, buildRemoteStopScript(remotePort), { timeoutMs: 20_000 })
      const startCommand = typeof input.startCommand === 'string' && input.startCommand.trim() !== ''
        ? `sh -lc ${shellQuote(input.startCommand.trim())}`
        : buildRemoteStartScript(remotePort, machine.profileName)
      const launch = await runSsh(machine, dir, startCommand, { timeoutMs })
      if (launch.code !== 0) {
        const output = oneLine(`${launch.stdout} ${launch.stderr}`)
        return toolError(`Restarting ${machine.name} failed: ${/REMOTE_NOT_INSTALLED|command not found/iu.test(output) ? 'the remote agh binary is missing; use remote_core_install. ' : ''}${output || `exit ${launch.code}`}`)
      }
      const ready = await waitForRemoteInstance(machine, dir, remotePort, settings.healthPollAttempts, settings.healthPollIntervalMs, timeoutMs)
      if (!ready.ready) {
        return toolError(`Restarting ${machine.name} failed: port ${remotePort} did not listen after the restart (${ready.detail}).`)
      }
      return toolText([
        `Remote instance for ${machine.name} restarted.`,
        `Previous process: ${oneLine(stop.stdout) || 'none recorded'}.`,
        `New process: ${oneLine(launch.stdout) || 'started'}.`,
        `Readiness: ${ready.detail}${ready.version ? `, remote agh ${ready.version}` : ''}.`,
      ].join('\n'))
    } catch (error) {
      return toolError(`Restarting failed: ${messageOf(error)}`)
    }
  },
}

const remoteCoreList = {
  name: 'remote_core_list',
  description:
    'Read the remote core state of one saved machine: platform (uname), the agh binary path and version, the package managers available for an install (npm, pnpm), installed version directories under ~/.agh, and the install command remote_core_install would run for a given version. Read-only.',
  parameters: coreListParameters,
  meta: { ...META_BASE, isReadOnly: true, isOpenWorld: true, replay: 'safe' },
  async execute(input = {}) {
    try {
      const dir = stateDirOf(input)
      const state = readState(dir)
      const machine = findMachine(state, input.machine)
      if (!machine) return toolError(`Reading the remote core failed: no saved machine matches ${JSON.stringify(input.machine)}.`)
      const script = `sh -lc ${shellQuote([
        'printf "platform=%s\\n" "$(uname -srm 2>/dev/null)"',
        'printf "agh_bin=%s\\n" "$(command -v agh 2>/dev/null || true)"',
        'printf "agh_version=%s\\n" "$(agh --version 2>/dev/null | head -n 1 || true)"',
        'printf "npm=%s\\n" "$(command -v npm 2>/dev/null || true)"',
        'printf "pnpm=%s\\n" "$(command -v pnpm 2>/dev/null || true)"',
        'printf "slots=%s\\n" "$(ls -1 "$HOME/.agh" 2>/dev/null | tr "\\n" "," || true)"',
      ].join('; '))}`
      const result = await runSsh(machine, dir, script, { timeoutMs: Number.isInteger(input.timeoutMs) ? input.timeoutMs : 20_000 })
      if (result.code !== 0) return toolError(`Reading the remote core of ${machine.name} failed: ${oneLine(result.stderr) || `exit ${result.code}`}`)
      const fields = parseKeyValueLines(result.stdout)
      const manager = fields.pnpm ? 'pnpm' : fields.npm ? 'npm' : ''
      const installCommand = manager === 'pnpm'
        ? `pnpm add -g agnes@<version>`
        : manager === 'npm'
          ? `npm install -g agnes@<version>`
          : ''
      return toolText([
        `Remote core state of ${machine.name}:`,
        `- platform: ${fields.platform || 'unknown'}`,
        `- agh binary: ${fields.agh_bin || '(not installed)'}`,
        `- agh version: ${fields.agh_version || '(unknown)'}`,
        `- package managers: ${[fields.npm ? `npm ${fields.npm}` : '', fields.pnpm ? `pnpm ${fields.pnpm}` : ''].filter(Boolean).join(', ') || 'none'}`,
        `- ~/.agh entries: ${fields.slots || '(empty)'}`,
        installCommand
          ? `- install command template: ${installCommand}`
          : '- install command: no npm or pnpm on the remote PATH; pass an explicit command to remote_core_install.',
        'Nothing was written on the remote host.',
      ].join('\n'))
    } catch (error) {
      return toolError(`Reading the remote core failed: ${messageOf(error)}`)
    }
  },
}

const remoteCoreInstall = {
  name: 'remote_core_install',
  description:
    'Install or upgrade the AGH core on one saved machine over SSH. manager picks the remote package manager (npm or pnpm) and installs agnes@<version>, or manager=command runs the supplied command verbatim. force adds --force for npm. The run streams nothing but reports exit status, the last output lines and the version the remote reports afterwards. This changes the remote machine.',
  parameters: coreInstallParameters,
  meta: { ...META_BASE, isOpenWorld: true },
  async execute(input = {}) {
    try {
      const dir = stateDirOf(input)
      const state = readState(dir)
      const settings = readSettings(state)
      const machine = findMachine(state, input.machine)
      if (!machine) return toolError(`Installing the remote core failed: no saved machine matches ${JSON.stringify(input.machine)}.`)
      const version = String(input.version ?? '').trim()
      if (!/^[\w.+-]+$/u.test(version)) return toolError(`Installing the remote core failed: version ${JSON.stringify(version)} is not a version or tag name.`)
      const manager = typeof input.manager === 'string' ? input.manager : 'npm'
      let command = typeof input.command === 'string' ? input.command.trim() : ''
      if (manager === 'command') {
        if (!command) return toolError('Installing the remote core failed: manager=command needs a command.')
      } else if (!command) {
        const spec = version === 'latest' ? 'agnes@latest' : `agnes@${version}`
        command = manager === 'pnpm' ? `pnpm add -g ${spec}` : `npm install -g ${spec}${input.force === true ? ' --force' : ''}`
      }
      const wrapped = `sh -lc ${shellQuote(`${command}; printf "exit=%s\\n" "$?"; agh --version 2>/dev/null | head -n 1`)}`
      const result = await runSsh(machine, dir, wrapped, { timeoutMs: Number.isInteger(input.timeoutMs) ? input.timeoutMs : settings.installTimeoutMs })
      const fields = parseKeyValueLines(result.stdout)
      const touched = result.stdout.trim().split('\n').filter((line) => !line.startsWith('exit=') && !line.startsWith('agh ')).slice(-5).join(' | ')
      if (result.code !== 0 || (fields.exit && fields.exit !== '0')) {
        return toolError([
          `Installing the remote core on ${machine.name} failed${result.timedOut ? ' (timed out)' : ''}.`,
          `Command: ${command}.`,
          `Output tail: ${oneLine(touched) || oneLine(result.stderr) || 'empty'}.`,
        ].join('\n'))
      }
      return toolText([
        `Remote core install finished on ${machine.name}.`,
        `Command: ${command}.`,
        `Remote agh version now: ${oneLine(result.stdout.split('\n').filter((line) => /^agh\s/u.test(line)).join(' ')) || fields.agh_version || 'not reported'}.`,
        `Output tail: ${oneLine(touched) || 'empty'}.`,
      ].join('\n'))
    } catch (error) {
      return toolError(`Installing the remote core failed: ${messageOf(error)}`)
    }
  },
}

const remoteSyncPreview = {
  name: 'remote_sync_preview',
  description:
    'List the local skills and plugin packages available to push to a machine: every directory with a SKILL.md under the skill roots, and every directory whose package.json declares an agnes.plugins entry under the plugin roots. Defaults are ~/.agh/skills and ./skills for skills, ./ and ~/.agh/plugins for plugins. Read-only; remote_sync_apply pushes the selected names.',
  parameters: syncPreviewParameters,
  meta: { ...META_BASE, isReadOnly: true, replay: 'safe' },
  execute(input = {}) {
    try {
      const skillRoots = Array.isArray(input.skillsRoots) && input.skillsRoots.length > 0 ? input.skillsRoots : defaultSkillRoots()
      const pluginRoots = Array.isArray(input.pluginsRoots) && input.pluginsRoots.length > 0 ? input.pluginsRoots : defaultPluginRoots()
      const skills = scanSkillRoots(skillRoots)
      const plugins = scanPluginRoots(pluginRoots)
      const lines = [`Sync preview: ${skills.length} skill(s) and ${plugins.length} plugin package(s) found.`]
      lines.push('Skills:')
      if (skills.length === 0) lines.push('- none (no directory with SKILL.md under the skill roots)')
      for (const skill of skills) lines.push(`- ${skill.name} (from ${skill.root})`)
      lines.push('Plugin packages:')
      if (plugins.length === 0) lines.push('- none (no package.json with agnes.plugins under the plugin roots)')
      for (const plugin of plugins) lines.push(`- ${plugin.name}${plugin.version ? `@${plugin.version}` : ''} (from ${plugin.root})`)
      lines.push('Nothing was pushed; remote_sync_apply performs the transfer.')
      return toolText(lines.join('\n'))
    } catch (error) {
      return toolError(`Previewing sync failed: ${messageOf(error)}`)
    }
  },
}

const remoteSyncApply = {
  name: 'remote_sync_apply',
  description:
    'Push selected local skills and plugin packages to one saved machine over SSH: skills are packed with tar and extracted into the remote skills directory (~/.agh/skills by default), plugin packages are packed with agh plugins pack and installed with agh plugins add on the machine. Returns one line per item with its real outcome and, on failure, the remote output tail. Remote names must match remote_sync_preview.',
  parameters: syncApplyParameters,
  meta: { ...META_BASE, isConcurrencySafe: false, isOpenWorld: true },
  async execute(input = {}) {
    try {
      const dir = stateDirOf(input)
      const state = readState(dir)
      const machine = findMachine(state, input.machine)
      if (!machine) return toolError(`Syncing failed: no saved machine matches ${JSON.stringify(input.machine)}.`)
      const skillNames = Array.isArray(input.skills) ? input.skills : []
      const pluginNames = Array.isArray(input.plugins) ? input.plugins : []
      if (skillNames.length === 0 && pluginNames.length === 0) return toolError('Syncing failed: pass at least one name in skills or plugins.')
      const skillRoots = Array.isArray(input.skillsRoots) && input.skillsRoots.length > 0 ? input.skillsRoots : defaultSkillRoots()
      const pluginRoots = Array.isArray(input.pluginsRoots) && input.pluginsRoots.length > 0 ? input.pluginsRoots : defaultPluginRoots()
      const skills = scanSkillRoots(skillRoots)
      const plugins = scanPluginRoots(pluginRoots)
      const remoteSkillsDir = typeof input.remoteSkillsDir === 'string' && input.remoteSkillsDir.trim() !== '' ? input.remoteSkillsDir.trim() : '.agh/skills'
      const timeoutMs = Number.isInteger(input.timeoutMs) ? input.timeoutMs : 300_000
      const results = []
      let failed = 0
      const record = (ok, line) => {
        if (!ok) failed += 1
        results.push(line)
      }
      for (const name of skillNames) {
        const skill = skills.find((item) => item.name === name)
        if (!skill) {
          record(false, `- skill ${name}: failed, not found under ${skillRoots.join(', ')}`)
          continue
        }
        const packed = await runCapture('tar', ['-czf', '-', '-C', skill.root, skill.name], { timeoutMs: 60_000 })
        if (packed.code !== 0) {
          record(false, `- skill ${name}: failed to pack locally: ${oneLine(packed.stderr) || `exit ${packed.code}`}`)
          continue
        }
        const unpack = `sh -lc ${shellQuote(`mkdir -p "${remoteSkillsDir}" && tar -xzf - -C "${remoteSkillsDir}" && echo "extracted ${name}"`)}`
        const pushed = await runSsh(machine, dir, unpack, { timeoutMs, stdinData: Buffer.from(packed.stdout, 'binary') })
        record(pushed.code === 0, pushed.code === 0
          ? `- skill ${name}: pushed to ${remoteSkillsDir}/${name}`
          : `- skill ${name}: failed: ${oneLine(pushed.stderr) || oneLine(pushed.stdout) || `exit ${pushed.code}`}`)
      }
      for (const name of pluginNames) {
        const plugin = plugins.find((item) => item.name === name)
        if (!plugin) {
          record(false, `- plugin ${name}: failed, not found under ${pluginRoots.join(', ')}`)
          continue
        }
        const tgz = path.join(os.tmpdir(), `agh-sync-${randomBytes(6).toString('hex')}.tgz`)
        const bin = hasCommand('agh') ? 'agh' : ''
        if (!bin) {
          record(false, `- plugin ${name}: failed, the local agh CLI is not on PATH so the package cannot be packed`)
          continue
        }
        const packed = await runCapture(bin, ['plugins', 'pack', plugin.dir, tgz], { timeoutMs: 120_000 })
        let archive
        try {
          archive = fs.readFileSync(tgz)
        } catch {
          archive = null
        } finally {
          try { fs.rmSync(tgz, { force: true }) } catch {}
        }
        if (packed.code !== 0 || !archive) {
          record(false, `- plugin ${name}: failed to pack locally: ${oneLine(packed.stderr) || oneLine(packed.stdout) || 'no archive produced'}`)
          continue
        }
        const remotePath = `/tmp/agh-sync-${randomBytes(6).toString('hex')}.tgz`
        const install = `sh -lc ${shellQuote(`cat > ${remotePath} && agh plugins add ${remotePath} --yes; code=$?; rm -f ${remotePath}; echo "exit=$code"; exit $code`)}`
        const pushed = await runSsh(machine, dir, install, { timeoutMs, stdinData: archive })
        record(pushed.code === 0, pushed.code === 0
          ? `- plugin ${name}: installed on ${machine.name}`
          : `- plugin ${name}: failed: ${oneLine(pushed.stderr) || oneLine(pushed.stdout) || `exit ${pushed.code}`}`)
      }
      if (input.restartRemote === true) {
        const restart = await remoteMachineRestart.execute({ machine: machine.name, stateDir: dir })
        record(restart.isError !== true, `- restart: ${restart.isError === true ? 'failed' : 'ok'}: ${oneLine(restart.content[0].text)}`)
      }
      const body = [`Sync to ${machine.name}: ${results.length - failed} succeeded, ${failed} failed.`, ...results].join('\n')
      return failed === results.length ? toolError(body) : toolText(body)
    } catch (error) {
      return toolError(`Syncing failed: ${messageOf(error)}`)
    }
  },
}

const SKILL_NAME = 'remote-ssh-hosts'

export function readSkillBody() {
  return fs.readFileSync(path.join(SKILL_DIR, SKILL_NAME, 'SKILL.md'), 'utf8')
}

export const main = {
  inject: ['tools', 'skills'],
  apply(ctx) {
    ctx.tools.register(remoteMachinesList)
    ctx.tools.register(remoteMachineSave)
    ctx.tools.register(remoteMachineRemove)
    ctx.tools.register(remoteHostTrust)
    ctx.tools.register(remoteMachineTest)
    ctx.tools.register(remoteTunnelStart)
    ctx.tools.register(remoteTunnelStop)
    ctx.tools.register(remoteInstanceProbe)
    ctx.tools.register(remoteSettings)
    ctx.tools.register(remoteMachineConnect)
    ctx.tools.register(remoteMachineDisconnect)
    ctx.tools.register(remoteMachineRestart)
    ctx.tools.register(remoteCoreList)
    ctx.tools.register(remoteCoreInstall)
    ctx.tools.register(remoteSyncPreview)
    ctx.tools.register(remoteSyncApply)
    ctx.skills.register({
      name: SKILL_NAME,
      description:
        'Use when working with a remote SSH machine from AGH: save the machine, discover Host entries from ~/.ssh/config, test the connection, trust its host key on first use, open and close a loopback tunnel to its AGH web port, and read its instance state.',
      body: readSkillBody(),
    })
    try {
      ctx.logger?.info?.(`remote ssh hosts ready; state directory ${defaultStateDir()}`)
    } catch {}
  },
}

export default main

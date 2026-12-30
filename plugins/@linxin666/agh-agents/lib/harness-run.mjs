import { spawn, spawnSync } from 'node:child_process'

const TAIL = 8 * 1024

function tail(value) {
  const text = typeof value === 'string' ? value : ''
  return text.length <= TAIL ? text : text.slice(-TAIL)
}

/** The per-adapter argument shape each official CLI accepts for one non-interactive turn. */
export function harnessInvocation(profile) {
  const base = typeof profile.command === 'string' && profile.command.trim() !== '' ? profile.command.trim() : undefined
  const extra = Array.isArray(profile.args) ? profile.args.filter((arg) => typeof arg === 'string') : []
  switch (profile.adapter) {
    case 'claude-code':
      return { command: base ?? 'claude', args: ['-p', '--output-format', 'stream-json', '--verbose', ...extra] }
    case 'codex':
      return { command: base ?? 'codex', args: ['exec', '--json', ...extra] }
    case 'kimi-code':
      return { command: base ?? 'kimi', args: ['--print', ...extra] }
    case 'antigravity':
      return { command: base ?? 'antigravity', args: ['--print', ...extra] }
    default:
      throw new Error(`harness profile names adapter "${profile.adapter}", which this package does not ship`)
  }
}

/** A refusal class keeps ssh profiles from silently running on the AGH host. */
export class HarnessTransportError extends Error {
  constructor(message) {
    super(message)
    this.name = 'HarnessTransportError'
    this.code = 'harness-ssh-unavailable'
  }
}

function assertLocalTransport(profile) {
  if (profile.transport === 'ssh') {
    throw new HarnessTransportError(`harness profile "${profile.id}" uses ssh transport${profile.sshHost ? ` (${profile.sshHost})` : ''}; this package cannot start a remote session, so the run was not started locally`)
  }
}

function cleanEnv(profile) {
  const env = { ...process.env, CI: '1', NO_COLOR: '1' }
  for (const [key, value] of Object.entries(profile.env ?? {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === 'string') env[key] = value
  }
  return env
}

export function harnessTimeout(profile, fallbackMs = 120_000) {
  const value = Number(profile.timeoutMs)
  if (!Number.isFinite(value)) return fallbackMs
  return Math.min(Math.max(Math.trunc(value), 1000), 86_400_000)
}

/** Run one CLI turn and wait for it, so a run record settles on real data. */
export function runHarnessTurn(profile, prompt, { cwd, timeoutMs } = {}) {
  assertLocalTransport(profile)
  const invocation = harnessInvocation(profile)
  const timeout = Number.isFinite(timeoutMs) ? timeoutMs : harnessTimeout(profile)
  const startedAt = Date.now()
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: cwd ?? profile.cwd ?? process.cwd(),
    env: cleanEnv(profile),
    input: prompt,
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  })
  const timedOut = result.error !== undefined && result.error?.code === 'ETIMEDOUT'
  const missing = result.error !== undefined && result.error?.code === 'ENOENT'
  const exitCode = typeof result.status === 'number' ? result.status : timedOut ? 124 : missing ? 127 : 1
  return {
    command: [invocation.command, ...invocation.args].join(' '),
    exitCode,
    timedOut,
    missing,
    elapsedMs: Date.now() - startedAt,
    stdout: tail(result.stdout),
    stderr: tail(result.stderr),
    ...(result.error === undefined ? {} : { error: String(result.error.message ?? result.error) }),
  }
}

/** Start one CLI turn in the background and settle the run when it exits. */
export function startHarnessTurn(profile, prompt, { cwd, timeoutMs } = {}, onSettle) {
  assertLocalTransport(profile)
  const invocation = harnessInvocation(profile)
  const timeout = Number.isFinite(timeoutMs) ? timeoutMs : harnessTimeout(profile)
  const startedAt = Date.now()
  const child = spawn(invocation.command, invocation.args, {
    cwd: cwd ?? profile.cwd ?? process.cwd(),
    env: cleanEnv(profile),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  let settled = false
  let timer
  const finish = (outcome) => {
    if (settled) return
    settled = true
    if (timer !== undefined) clearTimeout(timer)
    onSettle({ ...outcome, elapsedMs: Date.now() - startedAt })
  }
  child.stdout.on('data', (chunk) => { stdout = tail(stdout + String(chunk)) })
  child.stderr.on('data', (chunk) => { stderr = tail(stderr + String(chunk)) })
  child.on('error', (error) => finish({ exitCode: error?.code === 'ENOENT' ? 127 : 1, missing: error?.code === 'ENOENT', stdout, stderr: tail(stderr + String(error?.message ?? error)) }))
  child.on('exit', (code) => finish({ exitCode: typeof code === 'number' ? code : 1, stdout, stderr }))
  timer = setTimeout(() => {
    try { child.kill('SIGTERM') } catch { /* already gone */ }
    finish({ exitCode: 124, timedOut: true, stdout, stderr })
  }, timeout)
  timer.unref?.()
  child.stdin.end(prompt)
  return { pid: child.pid, command: [invocation.command, ...invocation.args].join(' ') }
}

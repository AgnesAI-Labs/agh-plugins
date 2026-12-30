/* One-shot process runner for the Antigravity CLI.
 *
 * No shell is involved: the argv built by the adapter is the argv the process receives, so a
 * prompt containing quotes, spaces or `&&` stays one argument.
 *
 * The complete stdout is returned for parsing, because the result envelope of a successful run
 * is one JSON object and truncating it would turn a success into a false failure. Only the
 * display copies (`stdoutTail`, `stderrTail`) are bounded, and the spawn buffer is what bounds
 * an abusive CLI in the first place.
 */

import { spawnSync } from 'node:child_process'

export const TAIL_LIMIT = 8 * 1024
export const MAX_BUFFER = 8 * 1024 * 1024
export const DEFAULT_TIMEOUT_MS = 300_000
export const MIN_TIMEOUT_MS = 1_000
export const MAX_TIMEOUT_MS = 3_600_000

/** Spawn codes that mean the process never existed. */
const NOT_STARTED_CODES = new Set([
  'ENOENT',
  'EACCES',
  'EPERM',
  'EAGAIN',
  'ENOTDIR',
  'EISDIR',
  'EMFILE',
  'ENFILE',
  'ENAMETOOLONG',
])

export function tail(value, limit = TAIL_LIMIT) {
  const text = String(value ?? '')
  return text.length > limit ? text.slice(text.length - limit) : text
}

export function head(value, limit = TAIL_LIMIT) {
  const text = String(value ?? '')
  return text.length > limit ? text.slice(0, limit) : text
}

export function clampTimeoutMs(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return DEFAULT_TIMEOUT_MS
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(number)))
}

function cleanEnv(extra) {
  const merged = { ...process.env }
  if (extra !== undefined && typeof extra === 'object' && extra !== null && !Array.isArray(extra)) {
    for (const [key, value] of Object.entries(extra)) {
      if (typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) merged[key] = value
    }
  }
  return merged
}

/**
 * Run one argv to completion.
 *
 * `started` says whether a process was created at all: a missing executable or an unusable
 * working directory is a start failure, while a timeout and output that outgrew the buffer both
 * mean the process really ran and must be reported as a run outcome instead.
 */
export function runOnce(argv, { cwd, env, timeoutMs } = {}) {
  const [command, ...args] = argv
  const startedAt = Date.now()
  const limitMs = clampTimeoutMs(timeoutMs)
  const result = spawnSync(command, args, {
    cwd: typeof cwd === 'string' && cwd.trim() !== '' ? cwd : undefined,
    env: cleanEnv(env),
    timeout: limitMs,
    killSignal: 'SIGKILL',
    maxBuffer: MAX_BUFFER,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  })
  const durationMs = Date.now() - startedAt
  const errorCode = result.error === undefined || result.error === null ? undefined : result.error.code
  const timedOut = errorCode === 'ETIMEDOUT' || result.signal === 'SIGKILL'
  const stdout = typeof result.stdout === 'string' ? result.stdout : ''
  const stderr = typeof result.stderr === 'string' ? result.stderr : ''
  return {
    started: errorCode === undefined || !NOT_STARTED_CODES.has(errorCode),
    command,
    args,
    exitCode: typeof result.status === 'number' ? result.status : null,
    signal: result.signal ?? null,
    timedOut,
    timeoutMs: limitMs,
    outputExceeded: errorCode === 'ENOBUFS',
    errorCode,
    errorMessage: result.error === undefined || result.error === null ? undefined : result.error.message,
    durationMs,
    stdout,
    stderr,
    stdoutTail: tail(stdout),
    stderrTail: tail(stderr),
  }
}

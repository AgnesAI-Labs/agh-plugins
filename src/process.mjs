import { spawn } from 'node:child_process'

/** Bounded capture so a runaway CLI cannot exhaust memory or the tool payload. */
export const MAX_CAPTURE_CHARS = 2 * 1024 * 1024
export const DEFAULT_TIMEOUT_MS = 300_000
export const MAX_TIMEOUT_MS = 1_800_000

function appendChunk(target, chunk) {
  if (target.length >= MAX_CAPTURE_CHARS) return target
  return target + chunk.toString('utf8').slice(0, MAX_CAPTURE_CHARS - target.length)
}

/**
 * Run one command with a prompt on standard input.
 * Resolves with the captured output; never rejects and never throws.
 */
export function runProcess({ command, args = [], stdin = '', cwd, env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, {
        cwd: cwd || undefined,
        env: env || process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      resolve({ stdout: '', stderr: '', exitCode: null, timedOut: false, spawnError: error })
      return
    }

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let timer = null

    const finish = (exitCode, spawnError = null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve({ stdout, stderr, exitCode, timedOut, spawnError })
    }

    child.stdout?.on('data', (chunk) => {
      stdout = appendChunk(stdout, chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr = appendChunk(stderr, chunk)
    })
    child.on('error', (error) => finish(null, error))
    child.on('close', (code) => finish(code))

    child.stdin?.on('error', () => {
      // The CLI may close stdin early; that is reported through stdout/stderr.
    })
    try {
      child.stdin?.end(stdin)
    } catch {
      // Ignore a closed stdin; the exit status still reports the run outcome.
    }

    const limit = Math.min(Math.max(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, 1_000), MAX_TIMEOUT_MS)
    timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {
        // Already gone.
      }
    }, limit)
    if (typeof timer.unref === 'function') timer.unref()
  })
}

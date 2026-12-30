import { spawn } from 'node:child_process'

const MAX_OUTPUT_CHARS = 2 * 1024 * 1024

/**
 * Runs one CLI command without a shell. Every argv entry stays a single value,
 * so profile args are never re-quoted or interpreted.
 */
export function runCommand({ command, argv, stdin, cwd, env, timeoutMs = 300_000 } = {}) {
  return new Promise((resolve) => {
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    let child
    try {
      child = spawn(command, argv, {
        cwd: typeof cwd === 'string' && cwd.trim() !== '' ? cwd : undefined,
        env: { ...process.env, ...(env ?? {}) },
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ spawnError: error, stdout: '', stderr: '', code: null, timedOut: false })
      return
    }

    let stdout = ''
    let stderr = ''
    let timedOut = false

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk
    })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += chunk
    })
    child.on('error', (error) => {
      done({ spawnError: error, stdout, stderr, code: null, timedOut })
    })
    child.on('close', (code) => {
      done({ stdout, stderr, code, timedOut })
    })

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGTERM')
      } catch {
        // The process may already be gone.
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // The process may already be gone.
        }
      }, 2_000).unref?.()
    }, Math.min(Math.max(Number(timeoutMs) || 300_000, 1_000), 1_800_000))

    if (child.stdin) {
      child.stdin.on('error', () => {
        // A CLI that closes stdin early is reported through its exit status.
      })
      if (typeof stdin === 'string' && stdin !== '') child.stdin.write(stdin)
      child.stdin.end()
    }
  })
}

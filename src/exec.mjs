import { spawn } from 'node:child_process'

const MAX_CAPTURE_CHARS = 8 * 1024 * 1024

/**
 * Run one CLI process without a shell, capture its output and stop it when the
 * timeout elapses or the calling tool is cancelled.
 */
export function runProcess({ argv, cwd, env, stdin, timeoutMs, signal }) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let aborted = false
    let child

    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort)
      }
      try {
        child?.stdout?.destroy()
        child?.stderr?.destroy()
      } catch {}
      resolve(result)
    }

    const stop = () => {
      if (!child || child.killed) return
      try {
        child.kill('SIGKILL')
      } catch {}
    }

    const onAbort = () => {
      aborted = true
      stop()
    }

    let timer = setTimeout(() => {
      timedOut = true
      stop()
    }, timeoutMs)
    timer.unref?.()

    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      finish({ exitCode: null, stdout, stderr, timedOut, aborted, error })
      return
    }

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_CAPTURE_CHARS) stdout += chunk.toString('utf8').slice(0, MAX_CAPTURE_CHARS - stdout.length)
    })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_CAPTURE_CHARS) stderr += chunk.toString('utf8').slice(0, MAX_CAPTURE_CHARS - stderr.length)
    })
    child.on('error', (error) => finish({ exitCode: null, stdout, stderr, timedOut, aborted, error }))
    child.on('close', (code) => finish({ exitCode: code, stdout, stderr, timedOut, aborted }))
    child.stdin?.on('error', () => {
      // Codex may close standard input early; the exit status still decides the run.
    })
    try {
      child.stdin?.end(stdin ?? '')
    } catch {}
    if (signal) {
      if (signal.aborted) onAbort()
      else if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true })
    }
    if (aborted || timedOut) stop()
  })
}

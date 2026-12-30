
import { spawnSync } from 'node:child_process'

/** Default executables for the four adapters; a profile command overrides them. */
export const ADAPTER_COMMANDS = Object.freeze({
  'claude-code': 'claude',
  codex: 'codex',
  'kimi-code': 'kimi',
  antigravity: 'antigravity',
})

const TAIL_LIMIT = 8 * 1024

function tail(value) {
  const text = String(value ?? '')
  return text.length > TAIL_LIMIT ? text.slice(text.length - TAIL_LIMIT) : text
}

/**
 * Run one harness profile for real, one-shot: the CLI receives the prompt on stdin and its
 * stdout/stderr tails come back with the exit code. No shell is used, so the argument list is
 * exactly what the profile declares.
 */
export function runHarnessProfile(profile, prompt, { cwd, timeoutMs, signal } = {}) {
  const command = profile.command ?? ADAPTER_COMMANDS[profile.adapter]
  if (typeof command !== 'string' || command.trim() === '') {
    return { ok: false, error: 'no-command', message: 'the profile names no command and its adapter has no default executable' }
  }
  if (profile.transport === 'ssh') {
    return {
      ok: false,
      error: 'ssh-unsupported',
      message: 'an ssh profile needs a remote runner this plugin does not provide; switch the profile to local or run it on the target host',
    }
  }
  const started = Date.now()
  const run = spawnSync(command, Array.isArray(profile.args) ? profile.args : [], {
    cwd: cwd ?? profile.cwd ?? process.cwd(),
    input: prompt,
    timeout: timeoutMs ?? profile.timeoutMs ?? 600_000,
    killSignal: 'SIGKILL',
    maxBuffer: 8 * 1024 * 1024,
    encoding: 'utf8',
    ...(signal === undefined ? {} : { signal }),
    env: { ...process.env, ...(profile.env ?? {}) },
  })
  const timedOut = run.error !== undefined && (run.error.code === 'ETIMEDOUT' || run.signal === 'SIGKILL')
  if (run.error !== undefined && run.error.code === 'ENOENT') {
    return { ok: false, error: 'ENOENT', message: `the harness executable "${command}" was not found on this host`, command }
  }
  return {
    ok: run.status === 0,
    command,
    args: Array.isArray(profile.args) ? profile.args : [],
    exitCode: run.status,
    timedOut,
    durationMs: Date.now() - started,
    ...(run.error === undefined ? {} : { error: run.error.code ?? 'spawn', message: run.error.message }),
    stdoutTail: tail(run.stdout),
    stderrTail: tail(run.stderr),
  }
}

// The only writer path: the host CLI. Every call reports its own exit code and message.
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_OUTPUT = 8 * 1024 * 1024

function firstExisting(candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate !== '' && existsSync(candidate)) return candidate
  }
  return null
}

// Resolution order: an explicit override, then beside the running host, then PATH.
export function cliBinary() {
  const override = process.env.AGH_BIN
  if (typeof override === 'string' && override.trim() !== '') return override.trim()
  const besideHost = firstExisting([
    path.join(path.dirname(process.execPath), 'agh'),
    path.join(path.dirname(process.execPath), '..', 'bin', 'agh'),
  ])
  if (besideHost !== null) return besideHost
  const parts = String(process.env.PATH ?? '').split(path.delimiter).filter((part) => part !== '')
  return firstExisting(parts.map((part) => path.join(part, 'agh'))) ?? 'agh'
}

export async function runCli(args, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const { execFile } = await import('node:child_process')
  const bin = cliBinary()
  return await new Promise((resolve) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, maxBuffer: MAX_OUTPUT, env: process.env, windowsHide: true },
      (error, stdout, stderr) => {
        const code = error === null || error === undefined ? 0 : typeof error.code === 'number' ? error.code : 1
        resolve({
          code,
          bin,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? '') || (error instanceof Error ? error.message : ''),
          timedOut: Boolean(error && error.killed),
        })
      },
    )
  })
}

const UNIT_PATTERN = /^(?!-)[a-zA-Z0-9:_.@-]+\.service$/

// Only a user-slice unit is provable from inside the process; a system unit or a bare launch stays
// manual, which is what the source does when the launch cannot be identified.
function systemdUnit() {
  if (typeof process.env.INVOCATION_ID !== 'string') return null
  try {
    const cgroup = readFileSync('/proc/self/cgroup', 'utf8')
    for (const line of cgroup.split('\n')) {
      const end = line.lastIndexOf('/')
      const candidate = end === -1 ? '' : line.slice(end + 1)
      if (UNIT_PATTERN.test(candidate) && line.includes('user.slice')) return { unit: candidate, scope: 'user' }
    }
  } catch {
    return null
  }
  return null
}

export function restartPlan() {
  const systemd = systemdUnit()
  if (systemd !== null) {
    return { mode: 'systemd', unit: systemd.unit, executable: 'systemctl', args: ['--user', 'restart', systemd.unit] }
  }
  const argv = Array.isArray(process.argv) ? process.argv.slice(1) : []
  const command = [process.execPath, ...argv].filter((part) => typeof part === 'string' && part !== '').join(' ')
  return { mode: 'manual', unit: null, executable: null, args: [], command }
}

// Resolves only once the child process actually started; a missing or refusing systemctl rejects
// through the error event instead of surfacing as an unhandled error after a false success.
async function started(executable, args, timeoutMs) {
  const { spawn } = await import('node:child_process')
  return await new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => finish({ started: false, detail: 'the restart command did not start within 5s' }), timeoutMs)
    let child = null
    try {
      child = spawn(executable, args, { detached: true, stdio: 'ignore', env: process.env })
    } catch (error) {
      finish({ started: false, detail: error instanceof Error ? error.message : String(error) })
      return
    }
    child.once('spawn', () => finish({ started: true }))
    child.once('error', (error) => finish({ started: false, detail: error instanceof Error ? error.message : String(error) }))
    child.unref()
  })
}

export async function dispatchRestart(plan) {
  if (plan.mode === 'manual') {
    return {
      dispatched: false,
      detail: `This launch is not supervised by a user unit, so no restart was run and nothing was stopped. Run it again the way it was started: ${plan.command}`,
    }
  }
  const outcome = await started(plan.executable, plan.args, 5000)
  return outcome.started
    ? { dispatched: true, detail: `systemctl accepted --user restart ${plan.unit}; this process ends when the unit stops.` }
    : { dispatched: false, detail: `the unit restart was not started: ${outcome.detail}` }
}

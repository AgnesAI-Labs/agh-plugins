/**
 * Transport. Card values are quoted by shQuote before they reach a remote
 * command line, and remote paths are always absolute: the remote home is read
 * from the login shell once per run, so no `$HOME` token is ever quoted into
 * existence and the launcher and the caller agree on one directory.
 */
import { spawn } from 'node:child_process'

export const REMOTE_STATE_SUFFIX = '.agh/task-board-ssh'

export function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

export function remotePath(root, ...segments) {
  return [root, ...segments].join('/')
}

/**
 * The launcher is told its state directory explicitly, so it never has to guess
 * the same home this module resolved.
 */
export function remoteCommand(root, verb, args) {
  return [
    `TASK_BOARD_SSH_STATE=${shQuote(root)}`,
    shQuote(remotePath(root, 'launcher.sh')),
    verb,
    ...args.map(shQuote),
  ].join(' ')
}

function sshArgs(host, command) {
  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'StrictHostKeyChecking=accept-new',
  ]
  if (host.port !== null && host.port !== undefined) args.push('-p', String(host.port))
  args.push(host.target, command)
  return args
}

export function runSsh(host, command, { timeoutMs = 30_000, input = null } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn('ssh', sshArgs(host, command), { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ ok: false, code: 'ssh-unavailable', message: `ssh could not start: ${error.message}`, stdout: Buffer.alloc(0), stderr: '' })
      return
    }
    const out = []
    let stderr = ''
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      finish({
        ok: false,
        code: 'ssh-timeout',
        message: `host ${host.alias} did not answer within ${Math.round(timeoutMs / 1000)}s; the remote run keeps going`,
        stdout: Buffer.concat(out),
        stderr,
      })
    }, timeoutMs)
    timer.unref?.()
    child.stdin.on('error', () => {})
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => { if (stderr.length < 16_384) stderr += chunk.toString('utf8') })
    child.on('error', (error) => {
      finish({
        ok: false,
        code: error.code === 'ENOENT' ? 'ssh-missing' : 'ssh-failed',
        message: error.code === 'ENOENT'
          ? 'the ssh client is not installed on this host; install openssh-client and retry'
          : `ssh failed: ${error.message}`,
        stdout: Buffer.concat(out),
        stderr,
      })
    })
    child.on('close', (exitCode) => {
      finish({
        ok: exitCode === 0,
        code: exitCode === 0 ? 'ok' : 'remote-exit',
        message: exitCode === 0 ? '' : `remote command on ${host.alias} exited ${exitCode}${stderr.trim() === '' ? '' : `: ${stderr.trim().slice(0, 400)}`}`,
        exitCode,
        stdout: Buffer.concat(out),
        stderr,
      })
    })
    child.stdin.end(input ?? '')
  })
}

/**
 * The remote home is read from the login shell, exactly once per run, and every
 * later path is an absolute string quoted like any other value.
 */
export async function resolveRemoteRoot(host, timeoutMs = 15_000) {
  const answer = await runSsh(host, 'printf %s "$HOME"', { timeoutMs })
  if (!answer.ok) {
    return {
      ok: false,
      code: answer.code === 'ssh-missing' ? 'ssh-missing' : 'remote-home-unavailable',
      message: `the remote login shell on ${host.alias} did not report a home directory${answer.message === '' ? '' : `: ${answer.message}`}`,
    }
  }
  const home = answer.stdout.toString('utf8').trim()
  if (!home.startsWith('/')) {
    return { ok: false, code: 'remote-home-unavailable', message: `the remote home reported by ${host.alias} is not an absolute path` }
  }
  return { ok: true, home, root: `${home}/${REMOTE_STATE_SUFFIX}` }
}

/**
 * Running the same launcher locally is proxy mode: the session stays here and
 * drives the remote host itself.
 */
export function runLocal(launcherPath, stateDir, script, args, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn('sh', [launcherPath, script, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TASK_BOARD_SSH_STATE: stateDir },
    })
    const out = []
    let stderr = ''
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      finish({ ok: false, code: 'local-timeout', message: 'the local launcher did not answer in time', stdout: Buffer.concat(out), stderr })
    }, timeoutMs)
    timer.unref?.()
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => { if (stderr.length < 16_384) stderr += chunk.toString('utf8') })
    child.on('error', (error) => finish({ ok: false, code: 'local-failed', message: error.message, stdout: Buffer.concat(out), stderr }))
    child.on('close', (exitCode) => finish({
      ok: exitCode === 0,
      code: exitCode === 0 ? 'ok' : 'local-exit',
      message: exitCode === 0 ? '' : `local launcher exited ${exitCode}${stderr.trim() === '' ? '' : `: ${stderr.trim().slice(0, 400)}`}`,
      exitCode,
      stdout: Buffer.concat(out),
      stderr,
    }))
  })
}

export async function installLauncher(host, root, script, timeoutMs = 20_000) {
  const target = remotePath(root, 'launcher.sh')
  const command = `mkdir -p ${shQuote(root)} && cat > ${shQuote(target)} && chmod 700 ${shQuote(target)}`
  return runSsh(host, command, { input: script, timeoutMs })
}

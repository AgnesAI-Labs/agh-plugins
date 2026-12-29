import { spawn } from 'node:child_process'
import { getSecret } from './vault.mjs'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const INLINE_MAX_BYTES = 64 * 1024
const SSH_BIN = process.env.AGH_SSH_BIN || 'ssh'
const SCP_BIN = process.env.AGH_SCP_BIN || 'scp'

const askpassDirs = new Map()

/**
 * Password hosts are supported through a 0600 askpass helper per variable name: the secret
 * arrives in the child environment only, never in argv.
 */
function resolveSecret(host, variable, fallback) {
  if (typeof host.secretRef === 'string' && host.secretRef !== '') {
    let stored
    try {
      stored = getSecret(host.secretRef)
    } catch (error) {
      throw new Error(`secret '${host.secretRef}' could not be read: ${error?.message ?? error}`)
    }
    if (typeof stored === 'string' && stored !== '') return { name: host.secretRef, secret: stored }
  }
  const name = variable ?? fallback
  const secret = process.env[name]
  if (typeof secret === 'string' && secret !== '') return { name, secret }
  return { name, secret: undefined }
}

function askpassFor(host, variable, fallback) {
  const resolved = resolveSecret(host, variable, fallback)
  const name = resolved.name
  const secret = resolved.secret
  if (typeof secret !== 'string' || secret === '') {
    throw new Error(
      `host '${host.alias}' needs a secret from ${name}, which is empty; export it in that environment variable (or use a key without a passphrase or the agent)`,
    )
  }
  let helperPath = askpassDirs.get(name)
  if (helperPath === undefined) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'agh-ssh-askpass-'))
    chmodSync(dir, 0o700)
    helperPath = path.join(dir, 'askpass.sh')
    writeFileSync(helperPath, '#!/bin/sh\nprintf %s "$' + name + '"\n', { mode: 0o700 })
    chmodSync(helperPath, 0o700)
    askpassDirs.set(name, helperPath)
    process.once('exit', () => {
      try {
        rmSync(path.dirname(helperPath), { recursive: true, force: true })
      } catch {}
    })
  }
  return {
    env: {
      SSH_ASKPASS: helperPath,
      SSH_ASKPASS_REQUIRE: 'force',
      DISPLAY: process.env.DISPLAY ?? ':0',
      [name]: secret,
    },
  }
}

/** Shared client options: batch mode for key/agent hosts, askpass for password hosts. */
function baseOptions(host) {
  const args = ['-o', 'ConnectTimeout=' + String(connectTimeoutSeconds()), '-o', 'StrictHostKeyChecking=yes']
  if (host.auth === 'password') return [...args, '-o', 'PreferredAuthentications=password,keyboard-interactive', '-o', 'PubkeyAuthentication=no']
  if (typeof host.passphraseEnv === 'string' && host.passphraseEnv !== '') {
    // A passphrase-protected key needs the askpass helper, which batch mode would suppress.
    return ['-o', 'BatchMode=no', '-o', 'NumberOfPasswordPrompts=1', ...args]
  }
  return ['-o', 'BatchMode=yes', ...args]
}

export function hostEnv(host) {
  if (host.auth === 'password') return askpassFor(host, host.passwordEnv, 'AGH_SSH_PASSWORD').env
  if (typeof host.passphraseEnv === 'string' && host.passphraseEnv !== '') {
    return askpassFor(host, host.passphraseEnv, 'AGH_SSH_KEY_PASSPHRASE').env
  }
  return undefined
}

let connectTimeoutMs = 0

/** Plugin configuration wins over the environment fallback. */
export function setConnectTimeoutMs(value) {
  connectTimeoutMs = Number.isFinite(value) && value >= 1000 ? Math.floor(value) : 0
}

export function connectTimeoutSeconds() {
  if (connectTimeoutMs > 0) return Math.max(1, Math.round(connectTimeoutMs / 1000))
  const parsed = Number(process.env.AGH_SSH_CONNECT_TIMEOUT_MS)
  if (Number.isFinite(parsed) && parsed >= 1000) return Math.max(1, Math.round(parsed / 1000))
  return 15
}

/** Quote one argument for a POSIX remote shell; single quotes stop every expansion. */
export function shellQuote(value) {
  const text = String(value)
  if (/[\0\n\r]/.test(text)) throw new Error('argument must not contain control characters')
  return "'" + text.replace(/'/g, `'\\''`) + "'"
}

export function textBytes(value) {
  return Buffer.byteLength(value, 'utf8')
}

/** Keep the last `maxBytes` bytes of UTF-8 text without splitting a code point. */
export function tailBoundUtf8(value, maxBytes = INLINE_MAX_BYTES) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return { text, truncated: false }
  const tail = bytes.subarray(bytes.length - maxBytes)
  let start = 0
  while (start < tail.length && (tail[start] & 0xc0) === 0x80) start += 1
  return { text: tail.subarray(start).toString('utf8'), truncated: true }
}

function killTree(child) {
  if (!child || child.killed) return
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL')
    else child.kill('SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {}
  }
}

/**
 * Spawn a command with a hard timeout and abort support. Never rejects: failures are
 * reported as data so callers can render readable text.
 */
export function runProcess(command, args, { timeoutMs = 60_000, signal, maxBytes = 4 * 1024 * 1024, env } = {}) {
  return new Promise((resolve) => {
    const started = Date.now()
    let stdout = ''
    let stderr = ''
    let truncated = false
    let timedOut = false
    let settled = false
    const child = spawn(command, args, {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: env ? { ...process.env, ...env } : process.env,
    })
    const finish = (code, error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve({
        exitCode: typeof code === 'number' ? code : null,
        stdout,
        stderr,
        truncated,
        timedOut,
        durationMs: Date.now() - started,
        ...(error !== undefined ? { error } : {}),
      })
    }
    const onAbort = () => {
      killTree(child)
      finish(null, 'cancelled')
    }
    const append = (chunk, into) => {
      const text = chunk.toString('utf8')
      if (textBytes(into) + textBytes(text) > maxBytes) {
        truncated = true
        return into
      }
      return into + text
    }
    child.stdout.on('data', (chunk) => {
      stdout = append(chunk, stdout)
    })
    child.stderr.on('data', (chunk) => {
      stderr = append(chunk, stderr)
    })
    child.on('error', (error) => finish(null, error.message))
    child.on('close', (code) => finish(code))
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
      setTimeout(() => finish(null, `timed out after ${timeoutMs} ms`), 250).unref?.()
    }, Math.max(1000, timeoutMs))
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

export async function runRemoteCommand(host, command, options = {}) {
  const { args, dest } = options.connection
  return runProcess(SSH_BIN, [...baseOptions(host), ...args, '-T', dest, command], { ...options, env: hostEnv(host) })
}

function scpSpec(host, remotePath, connection) {
  if (typeof remotePath !== 'string' || remotePath.trim() === '') throw new Error('remotePath is required')
  if (remotePath.includes('\n')) throw new Error('remotePath must not contain a newline')
  return `${connection.dest}:${remotePath}`
}

/** Operands for scp: upload is local -> host:remote, download is host:remote -> local. */
export function transferOperands(direction, localPath, remotePath) {
  const local = String(localPath ?? '')
  const remote = String(remotePath ?? '')
  if (local === '' || remote === '') throw new Error('both paths are required')
  if (local.startsWith('-') || remote.startsWith('-')) throw new Error('paths must not start with "-"')
  if (/[\0\n\r]/.test(local) || /[\0\n\r]/.test(remote)) throw new Error('paths must not contain control characters')
  if (!remote.startsWith('/')) throw new Error('the remote path must be absolute')
  return direction === 'upload' ? { local, remote } : { local, remote }
}

export async function runTransfer(host, connection, { localPath, remotePath, direction, signal, timeoutMs = 120_000 }) {
  const { local, remote } = transferOperands(direction, localPath, remotePath)
  const remoteSpec = scpSpec(host, remote, connection)
  if (direction === 'upload') {
    const parent = remote.replace(/\/[^/]*$/, '') || '/'
    const mkdir = await runProcess(
      SSH_BIN,
      [...baseOptions(host), ...connection.args, '-T', connection.dest, `mkdir -p -- ${shellQuote(parent)}`],
      { signal, timeoutMs, maxBytes: 64 * 1024, env: hostEnv(host) },
    )
    if (mkdir.exitCode !== 0 || mkdir.error !== undefined) {
      const hint = sshFailureHint(mkdir.stderr) ?? mkdir.error
      throw new Error(`could not create the remote directory ${parent}${hint !== undefined ? `: ${hint}` : ''}`)
    }
  } else {
    mkdirSync(path.dirname(local), { recursive: true, mode: 0o700 })
  }
  const operands = direction === 'upload' ? [local, remoteSpec] : [remoteSpec, local]
  return runProcess(SCP_BIN, ['-B', '-q', ...baseOptions(host), ...connection.args, '--', ...operands], {
    signal,
    timeoutMs,
    maxBytes: 256 * 1024,
    env: hostEnv(host),
  })
}

export function renderExec(result) {
  const marker = result.timedOut ? '[timed out]' : `[exit code: ${result.exitCode ?? 'null'}]`
  const parts = [marker]
  if (result.stdout !== '') parts.push('stdout:\n' + result.stdout)
  if (result.stderr !== '') parts.push('stderr:\n' + result.stderr)
  if (result.truncated === true) parts.push('[output truncated; only the tail is shown]')
  if (result.error !== undefined) parts.push('error: ' + result.error)
  parts.push(`duration: ${result.durationMs} ms`)
  return parts.join('\n')
}

export function sshFailureHint(stderr) {
  const text = String(stderr || '')
  if (/Permission denied|no such identity|publickey/i.test(text)) return 'authentication failed: check the key, the agent, and the host user'
  if (/Could not resolve hostname/i.test(text)) return 'the host name could not be resolved from this machine'
  if (/Connection refused/i.test(text)) return 'the remote SSH port refused the connection'
  if (/Connection timed out|timed out/i.test(text)) return 'the connection timed out; check network reachability and the connect timeout'
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(text)) {
    return 'the remote host key is unknown or changed; verify the fingerprint out of band and add it to known_hosts before retrying'
  }
  if (/ENOENT/.test(text)) return 'the system OpenSSH client is not installed on this machine'
  return undefined
}

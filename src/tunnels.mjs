import { spawn } from 'node:child_process'
import net from 'node:net'
import { connectionFor } from './hosts.mjs'
import { connectTimeoutSeconds, hostEnv } from './run.mjs'

const tunnels = new Map()
let sequence = 0

function freeLocalPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = address && typeof address === 'object' ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('could not allocate a local port'))))
    })
  })
}

function publicTunnel(tunnel) {
  const { child, stderr, ...rest } = tunnel
  return { ...rest, ...(stderr !== '' && rest.state === 'failed' ? { error: stderr.slice(-400) } : {}) }
}

export function listTunnels() {
  return [...tunnels.values()].map(publicTunnel)
}

export async function startTunnel(host, options) {
  const remotePort = options?.remotePort
  if (!Number.isSafeInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
    throw new Error('remotePort must be an integer between 1 and 65535')
  }
  const remoteHost = typeof options.remoteHost === 'string' && options.remoteHost !== '' ? options.remoteHost : '127.0.0.1'
  const localPort = Number.isSafeInteger(options.localPort) && options.localPort > 0 ? options.localPort : await freeLocalPort()
  const connection = connectionFor(host)
  const authOptions = host.auth === 'password'
    ? ['-o', 'PreferredAuthentications=password,keyboard-interactive', '-o', 'PubkeyAuthentication=no']
    : typeof host.passphraseEnv === 'string' && host.passphraseEnv !== ''
      ? ['-o', 'BatchMode=no', '-o', 'NumberOfPasswordPrompts=1']
      : ['-o', 'BatchMode=yes']
  const args = [
    ...authOptions,
    '-o',
    'ConnectTimeout=' + String(connectTimeoutSeconds()),
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ExitOnForwardFailure=yes',
    '-N',
    '-L',
    `127.0.0.1:${localPort}:${remoteHost}:${remotePort}`,
    ...connection.args,
    connection.dest,
  ]
  // Password hosts reuse the same askpass helper as exec, so the secret never reaches argv.
  const child = spawn(process.env.AGH_SSH_BIN || 'ssh', args, {
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'ignore', 'pipe'],
    env: (() => {
      const extra = hostEnv(host)
      return extra === undefined ? process.env : { ...process.env, ...extra }
    })(),
  })
  const tunnel = {
    id: `tunnel-${++sequence}`,
    alias: host.alias,
    localPort,
    remoteHost,
    remotePort,
    state: 'connecting',
    error: undefined,
    startedAt: Date.now(),
    child,
    stderr: '',
  }
  tunnels.set(tunnel.id, tunnel)
  child.stderr.on('data', (chunk) => {
    tunnel.stderr = (tunnel.stderr + chunk.toString('utf8')).slice(-4000)
  })
  child.on('error', (error) => {
    tunnel.state = 'failed'
    tunnel.error = error.message
  })
  child.on('close', (code) => {
    if (tunnel.state === 'forwarding') {
      tunnel.state = 'failed'
      tunnel.error = tunnel.stderr.trim() !== '' ? tunnel.stderr.trim().slice(-400) : `tunnel process exited with code ${code}`
    }
    tunnels.delete(tunnel.id)
  })
  await new Promise((resolve) => setTimeout(resolve, 700))
  if (tunnel.state === 'failed') return publicTunnel(tunnel)
  if (child.exitCode !== null) {
    tunnel.state = 'failed'
    tunnel.error = tunnel.stderr.trim() !== '' ? tunnel.stderr.trim().slice(-400) : 'the tunnel process exited before the forward was established'
    return publicTunnel(tunnel)
  }
  const reachable = await new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: localPort })
    socket.setTimeout(1500)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('timeout', () => {
      socket.destroy()
      resolve(false)
    })
    socket.once('error', () => resolve(false))
  })
  if (!reachable) {
    tunnel.state = 'failed'
    tunnel.error = 'local port did not accept connections; the forward was refused'
    return publicTunnel(tunnel)
  }
  tunnel.state = 'forwarding'
  return publicTunnel(tunnel)
}

function stopOne(tunnel) {
  try {
    if (process.platform !== 'win32') process.kill(-tunnel.child.pid, 'SIGTERM')
    else tunnel.child.kill('SIGTERM')
  } catch {
    try {
      tunnel.child.kill('SIGTERM')
    } catch {}
  }
  tunnels.delete(tunnel.id)
}

export function stopTunnel(id) {
  const tunnel = tunnels.get(id)
  if (!tunnel) return false
  stopOne(tunnel)
  return true
}

export function stopAllTunnels(alias) {
  let count = 0
  for (const tunnel of [...tunnels.values()]) {
    if (alias !== undefined && tunnel.alias !== alias) continue
    stopOne(tunnel)
    count += 1
  }
  return count
}

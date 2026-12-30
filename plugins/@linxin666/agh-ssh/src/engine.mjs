import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { Duplex } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { agentEndpoint, findHost, loadHosts } from './config.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
let ssh2Module

/** Load the vendored client lazily so the package bundler never inlines it. */
async function loadSsh2() {
  if (ssh2Module) return ssh2Module
  const candidates = [
    path.join(here, '..', 'vendor', 'ssh2.bundle.mjs'),
    path.join(here, 'vendor', 'ssh2.bundle.mjs')
  ]
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue
    const module = await import(pathToFileURL(candidate).href)
    ssh2Module = module.default ?? module
    return ssh2Module
  }
  throw new SshError('the bundled SSH client is unavailable')
}

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000
const IDLE_TIMEOUT_MS = 30 * 60_000
const CAPTURE_LIMIT_BYTES = 2 * 1024 * 1024

export class SshError extends Error {}

function connectionKey(host) {
  return JSON.stringify([host.host, host.port, host.user, host.auth, host.keyPath, host.passphraseEnv,
    host.passwordEnv, host.agentPath, host.proxyJump, host.proxyCommand, host.forwardAgent])
}

function splitJump(spec, hosts) {
  const alias = hosts.find((host) => host.alias === spec)
  if (alias) return alias
  const match = /^(?:([^@]+)@)?([^:]+)(?::(\d+))?$/.exec(spec)
  if (!match) throw new SshError(`invalid jump host "${spec}"`)
  return {
    alias: match[2],
    host: match[2],
    port: Number(match[3] || 22),
    user: match[1] || undefined,
    auth: 'agent',
    proxyJump: [],
    forwardAgent: false
  }
}

function expandProxyCommand(command, host) {
  return command
    .replace(/%h/g, host.host)
    .replace(/%p/g, String(host.port))
    .replace(/%r/g, host.user || '')
}

export class SshEngine {
  constructor({ connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS } = {}) {
    this.connectTimeoutMs = connectTimeoutMs
    this.pool = new Map()
    this.tunnels = new Map()
    this.nextTunnelId = 1
    this.timer = setInterval(() => this.sweepIdle(), 60_000)
    this.timer.unref()
    this.disposed = false
  }

  setConnectTimeout(value) {
    if (Number.isFinite(value)) this.connectTimeoutMs = Math.max(1000, Math.min(600_000, Math.floor(value)))
  }

  host(alias) {
    const host = findHost(alias)
    if (!host) throw new SshError(`unknown SSH host "${alias}"; run ssh_list to see configured aliases`)
    return host
  }

  authConfig(host) {
    const config = {}
    if (host.auth === 'key') {
      if (!host.keyPath) throw new SshError(`host "${host.alias}" uses key auth but has no private key path`)
      let key
      try {
        key = fs.readFileSync(host.keyPath)
      } catch (error) {
        throw new SshError(`host "${host.alias}" cannot read its private key: ${error.code || error.message}`)
      }
      config.privateKey = key
      const passphrase = host.passphraseEnv ? process.env[host.passphraseEnv] : undefined
      if (passphrase) config.passphrase = passphrase
    } else if (host.auth === 'password') {
      const password = host.passwordEnv ? process.env[host.passwordEnv] : undefined
      if (!password) {
        throw new SshError(`host "${host.alias}" uses password auth; set the ${host.passwordEnv || 'configured'} environment variable on the AGH host`)
      }
      config.password = password
    } else {
      const agent = agentEndpoint(host)
      if (!agent) throw new SshError(`host "${host.alias}" uses agent auth but no SSH agent socket is available`)
      config.agent = agent
    }
    if (host.forwardAgent) {
      const agent = agentEndpoint(host)
      if (!agent) throw new SshError(`host "${host.alias}" enables agent forwarding but no SSH agent socket is available`)
      config.agent = agent
      config.agentForward = true
    }
    return config
  }

  /** One non-pooled connection, used for jump hosts and proxy commands. */
  async connectDirect(host, extra = {}) {
    const client = new (await loadSsh2()).Client()
    const cleanups = []
    const config = {
      host: host.host,
      port: host.port,
      username: host.user,
      readyTimeout: this.connectTimeoutMs,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
      ...this.authConfig(host),
      ...extra
    }
    if (host.proxyJump?.length) {
      const hosts = loadHosts()
      let upstream
      for (const spec of host.proxyJump) {
        const jumpHost = splitJump(spec, hosts)
        const jump = await this.connectDirect(jumpHost)
        upstream = await new Promise((resolve, reject) => {
          jump.forwardOut('127.0.0.1', 0, host.host, host.port, (error, stream) => {
            if (error) reject(error)
            else resolve({ client: jump, stream })
          })
        })
        cleanups.push(() => upstream.client.end())
        break
      }
      if (upstream) config.sock = upstream.stream
    } else if (host.proxyCommand) {
      const child = spawn(expandProxyCommand(host.proxyCommand, host), { shell: true, stdio: ['pipe', 'pipe', 'pipe'] })
      cleanups.push(() => child.kill())
      config.sock = Duplex.from({ readable: child.stdout, writable: child.stdin })
    }
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new SshError(`connection to ${host.alias} timed out`)), this.connectTimeoutMs)
        client.once('ready', () => {
          clearTimeout(timer)
          resolve()
        })
        client.once('error', (error) => {
          clearTimeout(timer)
          reject(error)
        })
        client.connect(config)
      })
      client.once('close', () => { for (const cleanup of cleanups) cleanup() })
      return client
    } catch (error) {
      try { client.end() } catch {}
      for (const cleanup of cleanups) cleanup()
      throw error
    }
  }

  async connection(host) {
    if (this.disposed) throw new SshError('the SSH plugin is disabled')
    const key = connectionKey(host)
    const existing = this.pool.get(host.alias)
    if (existing) {
      if (existing.key === key && existing.client && !existing.client._sock?.destroyed) {
        existing.lastUsed = Date.now()
        return existing
      }
      this.closeEntry(existing)
    }
    const entry = { key, host, client: null, promise: null, active: 0, lastUsed: Date.now() }
    entry.promise = this.connectDirect(host).then((client) => {
      entry.client = client
      client.once('close', () => {
        if (this.pool.get(host.alias) === entry) this.pool.delete(host.alias)
      })
      return client
    }).catch((error) => {
      if (this.pool.get(host.alias) === entry) this.pool.delete(host.alias)
      throw error
    })
    this.pool.set(host.alias, entry)
    return entry
  }

  async withConnection(host, operation) {
    const entry = await this.connection(host)
    const client = await entry.promise
    entry.active += 1
    entry.lastUsed = Date.now()
    try {
      return await operation(client, host)
    } finally {
      entry.active -= 1
      entry.lastUsed = Date.now()
    }
  }

  closeEntry(entry) {
    try { entry.client?.end() } catch {}
    this.pool.delete(entry.host.alias)
  }

  sweepIdle() {
    const now = Date.now()
    for (const entry of [...this.pool.values()]) {
      if (entry.active === 0 && now - entry.lastUsed > IDLE_TIMEOUT_MS) this.closeEntry(entry)
    }
  }

  async execHost(host, command, { timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS, signal } = {}) {
    const started = Date.now()
    if (signal?.aborted) return { success: false, exitCode: null, timedOut: false, stdout: '', stderr: '', durationMs: 0, error: 'cancelled' }
    let channel
    try {
      return await this.withConnection(host, (client) => new Promise((resolve) => {
        let stdout = ''
        let stderr = ''
        let settled = false
        let timedOut = false
        let engineTruncated = false
        const finish = (value) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener?.('abort', onAbort)
          resolve({ durationMs: Date.now() - started, ...value })
        }
        const append = (stream, chunk) => {
          if (stdout.length + stderr.length >= CAPTURE_LIMIT_BYTES) {
            engineTruncated = true
            return
          }
          const text = chunk.toString('utf8')
          if (stream === 'out') stdout += text
          else stderr += text
        }
        const onAbort = () => {
          try { channel?.close() } catch {}
          finish({ success: false, exitCode: null, timedOut: false, stdout, stderr, engineTruncated, error: 'cancelled' })
        }
        const timer = setTimeout(() => {
          timedOut = true
          try { channel?.close() } catch {}
          finish({ success: false, exitCode: null, timedOut: true, stdout, stderr, engineTruncated })
        }, Math.max(1, timeoutMs))
        signal?.addEventListener?.('abort', onAbort, { once: true })
        client.exec(command, (error, stream) => {
          if (error) {
            finish({ success: false, exitCode: null, timedOut: false, stdout, stderr, error: error.message })
            return
          }
          channel = stream
          stream.on('data', (chunk) => append('out', chunk))
          stream.stderr.on('data', (chunk) => append('err', chunk))
          stream.once('close', (code) => {
            finish({
              success: !timedOut && code === 0,
              exitCode: typeof code === 'number' ? code : null,
              timedOut,
              stdout,
              stderr,
              engineTruncated
            })
          })
          stream.once('error', (streamError) => {
            finish({ success: false, exitCode: null, timedOut: false, stdout, stderr, engineTruncated, error: streamError.message })
          })
        })
      }))
    } catch (error) {
      return {
        success: false,
        exitCode: null,
        timedOut: false,
        stdout: '',
        stderr: '',
        durationMs: Date.now() - started,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  async exec(alias, command, timeoutMs, signal) {
    const host = this.host(alias)
    return this.execHost(host, command, { timeoutMs, signal })
  }

  async openSftp(client) {
    return new Promise((resolve, reject) => {
      client.sftp((error, sftp) => error ? reject(error) : resolve(sftp))
    })
  }

  async ensureRemoteDir(sftp, directory) {
    const target = path.posix.normalize(directory)
    if (target === '/' || target === '.') return
    const parts = target.split('/').filter(Boolean)
    let current = target.startsWith('/') ? '' : '.'
    for (const part of parts) {
      current = current === '' ? `/${part}` : `${current}/${part}`
      await new Promise((resolve) => sftp.mkdir(current, () => resolve()))
    }
  }

  async upload(alias, localPath, remotePath) {
    const host = this.host(alias)
    const stat = fs.statSync(localPath)
    if (!stat.isFile()) throw new SshError('upload accepts a single file, not a directory')
    return this.withConnection(host, async (client) => {
      const sftp = await this.openSftp(client)
      await new Promise((resolve, reject) => sftp.stat(remotePath, (error, remote) => {
        if (!error && remote?.isDirectory()) reject(new SshError('remotePath is a directory; name the destination file explicitly'))
        else resolve()
      }))
      await this.ensureRemoteDir(sftp, path.posix.dirname(remotePath))
      await new Promise((resolve, reject) => sftp.fastPut(localPath, remotePath, (error) => error ? reject(error) : resolve()))
      return { bytes: stat.size, files: 1 }
    })
  }

  async download(alias, remotePath, localPath) {
    const host = this.host(alias)
    return this.withConnection(host, async (client) => {
      const sftp = await this.openSftp(client)
      const remote = await new Promise((resolve, reject) => sftp.stat(remotePath, (error, stat) => error ? reject(error) : resolve(stat)))
      if (remote.isDirectory()) throw new SshError('download accepts a single file, not a directory')
      fs.mkdirSync(path.dirname(localPath), { recursive: true })
      await new Promise((resolve, reject) => sftp.fastGet(remotePath, localPath, (error) => error ? reject(error) : resolve()))
      return { bytes: remote.size }
    })
  }

  async startTunnel(alias, { remotePort, remoteHost = '127.0.0.1', localPort } = {}) {
    const host = this.host(alias)
    const entry = await this.connection(host)
    const client = await entry.promise
    const id = `tun-${this.nextTunnelId++}`
    const tunnel = {
      id,
      alias,
      localPort: 0,
      remoteHost,
      remotePort,
      state: 'connecting',
      startedAt: Date.now(),
      error: undefined,
      server: null
    }
    const server = net.createServer((socket) => {
      client.forwardOut(socket.remoteAddress || '127.0.0.1', socket.remotePort || 0, remoteHost, remotePort, (error, stream) => {
        if (error) {
          socket.destroy()
          return
        }
        socket.pipe(stream).pipe(socket)
        socket.on('error', () => stream.destroy())
        stream.on('error', () => socket.destroy())
        stream.on('close', () => socket.destroy())
      })
    })
    tunnel.server = server
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(localPort ?? 0, '127.0.0.1', () => {
          server.removeListener('error', reject)
          resolve()
        })
      })
      tunnel.localPort = server.address().port
      tunnel.state = 'forwarding'
      this.tunnels.set(id, tunnel)
      client.once('close', () => this.retireTunnel(id))
      server.on('error', (error) => {
        tunnel.state = 'failed'
        tunnel.error = error.message
      })
      return tunnel
    } catch (error) {
      tunnel.state = 'failed'
      tunnel.error = error instanceof Error ? error.message : String(error)
      return tunnel
    }
  }

  retireTunnel(id) {
    const tunnel = this.tunnels.get(id)
    if (!tunnel) return 0
    this.tunnels.delete(id)
    try { tunnel.server?.close() } catch {}
    return 1
  }

  listTunnels() {
    return [...this.tunnels.values()].map(({ server, ...tunnel }) => tunnel)
  }

  stopTunnel(id) {
    return this.retireTunnel(id) > 0
  }

  stopAllTunnels(alias) {
    let stopped = 0
    for (const tunnel of [...this.tunnels.values()]) {
      if (!alias || tunnel.alias === alias) stopped += this.retireTunnel(tunnel.id)
    }
    return stopped
  }

  async cluster({ command, aliases, environment, tags, timeoutMs, maxWorkers = 8, signal }) {
    const hosts = loadHosts().filter((host) => {
      if (aliases?.length && !aliases.includes(host.alias)) return false
      if (environment && host.environment !== environment) return false
      if (tags?.length && !tags.every((tag) => host.tags.includes(tag))) return false
      return true
    })
    const results = new Array(hosts.length)
    let cursor = 0
    const worker = async () => {
      while (cursor < hosts.length) {
        const index = cursor++
        const host = hosts[index]
        const result = await this.execHost(host, command, { timeoutMs, signal })
        results[index] = { alias: host.alias, ok: result.success, ...result }
      }
    }
    const width = Math.max(1, Math.min(32, Number(maxWorkers) || 8))
    await Promise.all(Array.from({ length: Math.min(width, hosts.length) }, worker))
    return results
  }

  dispose() {
    this.disposed = true
    clearInterval(this.timer)
    this.stopAllTunnels()
    for (const entry of [...this.pool.values()]) this.closeEntry(entry)
    this.pool.clear()
  }
}

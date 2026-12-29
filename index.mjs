import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { connectionFor, getHost, listHosts, loadRegistry, publicRow, registryPath, removeHost, sshConfigDiagnostics, upsertHost } from './src/hosts.mjs'
import { INLINE_MAX_BYTES, renderExec, runRemoteCommand, runTransfer, setConnectTimeoutMs, shellQuote, sshFailureHint, tailBoundUtf8 } from './src/run.mjs'
import { listTunnels, startTunnel, stopAllTunnels, stopTunnel } from './src/tunnels.mjs'
import { deleteSecret, listSecrets, setSecret } from './src/vault.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const obj = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties,
  ...(required.length > 0 ? { required } : {}),
})
const str = (extra = {}) => ({ [Kind]: 'String', type: 'string', ...extra })
const optStr = (extra = {}) => ({ ...str(extra), [Optional]: 'Optional' })
const int = (extra = {}) => ({ [Kind]: 'Integer', type: 'integer', ...extra })
const optInt = (extra = {}) => ({ ...int(extra), [Optional]: 'Optional' })
const strList = (extra = {}) => ({ [Kind]: 'Array', type: 'array', items: str(), ...extra })
const optStrList = (extra = {}) => ({ ...strList(extra), [Optional]: 'Optional' })
const pick = (...values) => ({ [Kind]: 'Union', anyOf: values.map((value) => ({ [Kind]: 'Literal', type: 'string', const: value })) })

const text = (value) => ({ content: [{ type: 'text', text: value }] })
const failed = (value) => ({ content: [{ type: 'text', text: value }], isError: true })
const message = (error) => (error instanceof Error ? error.message : String(error))

function renderHosts(hosts) {
  if (hosts.length === 0) {
    return 'no hosts configured; import a host from the OpenSSH client configuration or add one to the host registry (~/.config/agh-ssh/hosts.json)'
  }
  const rows = hosts.map((host) =>
    [
      host.alias,
      host.host,
      String(host.port),
      host.user,
      host.auth,
      host.proxyJump.length > 0 ? 'jump:' + host.proxyJump.join(',') : host.proxyCommandConfigured ? 'proxy-command' : '-',
      host.forwardAgent ? 'yes' : '-',
      host.environment ?? '-',
      host.tags.length > 0 ? host.tags.join(',') : '-',
      host.description ?? '',
    ].join(' | '),
  )
  return ['alias | host | port | user | auth | proxy | forward | environment | tags | description', '--- | --- | --- | --- | --- | --- | --- | --- | --- | ---', ...rows].join('\n')
}

/** Long output is kept in a private 0600 file so the model can ask for the full text later. */
function saveOverflow(label, body) {
  try {
    const dir = path.join(os.tmpdir(), 'agh-ssh-overflow')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = path.join(dir, `${label.replace(/[^a-zA-Z0-9._-]/g, '_')}-${Date.now()}.log`)
    writeFileSync(file, body, { mode: 0o600 })
    chmodSync(file, 0o600)
    return file
  } catch {
    return undefined
  }
}

function renderTunnel(tunnel) {
  return `${tunnel.id} ${tunnel.alias} 127.0.0.1:${tunnel.localPort} -> ${tunnel.remoteHost}:${tunnel.remotePort} [${tunnel.state}]`
}

function hasSelector(args) {
  return (
    (Array.isArray(args.aliases) && args.aliases.length > 0) ||
    (typeof args.environment === 'string' && args.environment !== '') ||
    (Array.isArray(args.tags) && args.tags.length > 0)
  )
}

async function execOn(host, command, timeoutMs, signal, maxBytes) {
  return runRemoteCommand(host, command, { timeoutMs, signal, maxBytes, connection: connectionFor(host) })
}

function hostListTool() {
  return {
    name: 'ssh_list',
    description:
      'List configured SSH hosts (alias, host, user, auth, agent forwarding, environment, tags, description). Hosts come from the plugin registry and from the OpenSSH client configuration. Use the alias with ssh_exec, ssh_upload, ssh_download, ssh_tunnel and ssh_cluster.',
    parameters: obj({ query: optStr({ description: 'Optional fuzzy match against alias, description, host, environment and tags.' }) }),
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
      replay: 'safe',
      deferLoading: true,
      discoveryGroup: 'SSH remote',
    },
    async execute(args) {
      try {
        const hosts = listHosts(args?.query).map(publicRow)
        const parts = [renderHosts(hosts), `registry: ${registryPath()}`]
        const skipped = sshConfigDiagnostics()
        if (skipped.length > 0) {
          const reasons = [...new Set(skipped.map((entry) => entry.reason))]
          parts.push(`skipped OpenSSH configuration blocks: ${reasons.join(', ')} (${skipped.length}); the source reported these rather than dropping them silently`)
        }
        return text(parts.join('\n'))
      } catch (error) {
        return failed(`could not read SSH hosts: ${message(error)}`)
      }
    },
  }
}

function execTool() {
  return {
    name: 'ssh_exec',
    description:
      'Execute a shell command on a configured REMOTE SSH host by alias. The command runs on the remote host, never on this machine; use the local bash tool for local commands. Combine independent read-only queries into one command. Long output is tail-truncated for the model. Authentication uses keys or the SSH agent, never an interactive prompt.',
    parameters: obj(
      {
        alias: str({ description: 'Host alias from ssh_list.' }),
        command: str({ description: 'Shell command to run on the remote host.' }),
        timeoutMs: optInt({ minimum: 1000, maximum: 900000, description: 'Remote command timeout in milliseconds (default 60000).' }),
      },
      ['alias', 'command'],
    ),
    meta: {
      isReadOnly: false,
      isDestructive: true,
      isConcurrencySafe: false,
      isOpenWorld: true,
      replay: 'never',
      commandArg: 'command',
    },
    async execute(args, context) {
      try {
        const host = getHost(args.alias)
        const result = await execOn(host, args.command, args.timeoutMs ?? 60_000, context?.signal, 4 * 1024 * 1024)
        const stdout = tailBoundUtf8(result.stdout, INLINE_MAX_BYTES)
        const stderr = tailBoundUtf8(result.stderr, INLINE_MAX_BYTES)
        const truncated = result.truncated || stdout.truncated || stderr.truncated
        const overflowPath = truncated
          ? saveOverflow('ssh-exec-' + host.alias, `--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}\n`)
          : undefined
        const rendered = renderExec({ ...result, stdout: stdout.text, stderr: stderr.text, truncated })
        const parts = [rendered]
        if (overflowPath !== undefined) parts.push(`[full captured output saved on the Agnes host: ${overflowPath}]`)
        const hint = sshFailureHint(result.stderr) ?? (result.error !== undefined ? String(result.error) : undefined)
        if (hint !== undefined) parts.push(`hint: ${hint}`)
        return text(parts.join('\n'))
      } catch (error) {
        return failed(`ssh_exec failed: ${message(error)}`)
      }
    },
  }
}

function transferTool(name, direction) {
  const upload = direction === 'upload'
  return {
    name,
    description: upload
      ? 'Transfer a file FROM this machine TO a remote SSH host with the system OpenSSH client. Use it only when the file must reach the remote host; files that stay on this machine use the local file tools. Missing remote parent directories are created. Remote paths must be absolute.'
      : 'Copy a remote FILE from a configured SSH host to this machine. Use it only when the source is on the remote host; files already here use the local file tools. Directory download is not supported — download files individually. Missing local parent directories are created and remote paths must be absolute.',
    parameters: obj(
      upload
        ? {
            alias: str({ description: 'Host alias from ssh_list.' }),
            localPath: str({ description: 'Absolute path of the source file on THIS machine.' }),
            remotePath: str({ description: 'Absolute destination path on the remote SSH host.' }),
          }
        : {
            alias: str({ description: 'Host alias from ssh_list.' }),
            remotePath: str({ description: 'Absolute path of the source file on the remote SSH host.' }),
            localPath: str({ description: 'Absolute destination path on THIS machine.' }),
          },
      ['alias', 'localPath', 'remotePath'],
    ),
    meta: {
      isReadOnly: false,
      isDestructive: upload,
      isConcurrencySafe: false,
      isOpenWorld: true,
      replay: 'never',
    },
    async execute(args, context) {
      try {
        const host = getHost(args.alias)
        const result = await runTransfer(host, connectionFor(host), {
          localPath: args.localPath,
          remotePath: args.remotePath,
          direction,
          signal: context?.signal,
          timeoutMs: 180_000,
        })
        if (result.timedOut) return failed(`${name} timed out after 180000 ms${result.stderr.trim() !== '' ? `\n${result.stderr.trim()}` : ''}`)
        if (result.exitCode !== 0 || result.error !== undefined) {
          const hint = sshFailureHint(result.stderr) ?? result.error
          return failed(`${name} failed${hint !== undefined ? `: ${hint}` : ''}${result.stderr.trim() !== '' ? `\n${result.stderr.trim()}` : ''}`)
        }
        return text(upload ? `uploaded ${args.localPath} -> ${host.alias}:${args.remotePath}` : `downloaded ${host.alias}:${args.remotePath} -> ${args.localPath}`)
      } catch (error) {
        return failed(`${name} failed: ${message(error)}`)
      }
    },
  }
}

function tunnelTool() {
  return {
    name: 'ssh_tunnel',
    description:
      'Manage local port-forward tunnels to a configured SSH host: start a forward so a remote internal service (database, web UI, API) is reachable on 127.0.0.1 on this machine, then list or stop tunnels. Tunnels live until stopped or the plugin unloads.',
    parameters: obj(
      {
        action: pick('start', 'list', 'stop', 'stop-all'),
        alias: optStr({ description: 'Host alias (required for start, optional for stop-all).' }),
        remotePort: optInt({ minimum: 1, maximum: 65535, description: 'Port on the remote side (required for start).' }),
        remoteHost: optStr({ description: 'Remote host to forward to (default 127.0.0.1 — the server itself).' }),
        localPort: optInt({ minimum: 1, maximum: 65535, description: 'Local listening port (default: auto-assigned).' }),
        tunnelId: optStr({ description: 'Tunnel id (required for stop).' }),
      },
      ['action'],
    ),
    meta: {
      isReadOnly: false,
      isDestructive: false,
      isConcurrencySafe: false,
      isOpenWorld: true,
      replay: 'never',
    },
    async execute(args) {
      try {
        if (args.action === 'list') {
          const tunnels = listTunnels()
          return text(tunnels.length === 0 ? 'no active tunnels' : tunnels.map(renderTunnel).join('\n'))
        }
        if (args.action === 'start') {
          if (args.alias === undefined || args.remotePort === undefined) return failed('alias and remotePort are required for start')
          const tunnel = await startTunnel(getHost(args.alias), {
            remotePort: args.remotePort,
            remoteHost: args.remoteHost,
            localPort: args.localPort,
          })
          if (tunnel.state === 'failed') return failed(`tunnel failed: ${tunnel.error ?? 'unknown error'}`)
          return text(`tunnel started: ${renderTunnel(tunnel)}`)
        }
        if (args.action === 'stop') {
          if (args.tunnelId === undefined) return failed('tunnelId is required for stop')
          return stopTunnel(args.tunnelId) ? text('stopped 1 tunnel(s)') : failed(`tunnel '${args.tunnelId}' not found`)
        }
        if (args.action === 'stop-all') return text(`stopped ${stopAllTunnels(args.alias)} tunnel(s)`)
        return failed(`unknown action '${String(args.action)}'`)
      } catch (error) {
        return failed(`ssh_tunnel failed: ${message(error)}`)
      }
    },
  }
}

function clusterTool() {
  return {
    name: 'ssh_cluster',
    description:
      'Run one command concurrently across selected SSH hosts. At least one of aliases, environment or tags is required so the target set is always explicit. Per-host output is summarized with exit codes; failures are reported per host.',
    parameters: obj(
      {
        command: str({ description: 'Shell command to run on every matched host.' }),
        aliases: optStrList({ description: 'Alias filter; at least one of aliases, environment or tags is required.' }),
        environment: optStr({ description: 'Environment filter; at least one selector is required.' }),
        tags: optStrList({ description: 'ALL-tags filter; at least one selector is required.' }),
        timeoutMs: optInt({ minimum: 1000, maximum: 900000, description: 'Per-host timeout in milliseconds (default 60000).' }),
        maxWorkers: optInt({ minimum: 1, maximum: 32, description: 'Concurrency cap (default 8).' }),
      },
      ['command'],
    ),
    meta: {
      isReadOnly: false,
      isDestructive: true,
      isConcurrencySafe: false,
      isOpenWorld: true,
      replay: 'never',
      commandArg: 'command',
    },
    async execute(args, context) {
      try {
        if (!hasSelector(args)) return failed('ssh_cluster requires aliases, environment, or tags to limit the target set')
        const hosts = listHosts().filter((host) => {
          if (Array.isArray(args.aliases) && args.aliases.length > 0 && !args.aliases.includes(host.alias)) return false
          if (typeof args.environment === 'string' && args.environment !== '' && host.environment !== args.environment) return false
          if (Array.isArray(args.tags) && args.tags.length > 0 && !args.tags.every((tag) => host.tags.includes(tag))) return false
          return true
        })
        if (hosts.length === 0) return text('no hosts matched')
        const limit = Math.max(1, Math.min(32, args.maxWorkers ?? 8))
        const timeoutMs = args.timeoutMs ?? 60_000
        const results = new Array(hosts.length)
        let next = 0
        const worker = async () => {
          while (next < hosts.length) {
            const index = next++
            const host = hosts[index]
            try {
              const result = await execOn(host, args.command, timeoutMs, context?.signal, 256 * 1024)
              const status = result.timedOut ? 'timed out' : result.exitCode === 0 ? 'ok' : 'failed'
              const stdout = tailBoundUtf8(result.stdout, 4096).text.trim()
              const stderr = tailBoundUtf8(result.stderr, 2048).text.trim()
              results[index] = [
                `${host.alias}: ${status} [exit code: ${result.exitCode ?? 'null'}]${result.error !== undefined ? ` (${result.error})` : ''}`,
                stdout !== '' ? `stdout:\n${stdout}` : '',
                stderr !== '' ? `stderr:\n${stderr}` : '',
              ]
                .filter((part) => part !== '')
                .join('\n')
            } catch (error) {
              results[index] = `${host.alias}: failed [exit code: null] (${message(error)})`
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(limit, hosts.length) }, () => worker()))
        return text(results.join('\n'))
      } catch (error) {
        return failed(`ssh_cluster failed: ${message(error)}`)
      }
    },
  }
}


function lsTool() {
  return {
    name: 'ssh_ls',
    description:
      'List a directory on a configured SSH host (long format, one entry per line). Use it to inspect a remote tree before deciding on exec, upload or download; it does not change the remote host.',
    parameters: obj(
      {
        alias: str({ description: 'Host alias from ssh_list.' }),
        path: optStr({ description: 'Absolute remote directory (default: the remote home directory).' }),
        all: { [Kind]: 'Boolean', type: 'boolean', [Optional]: 'Optional', description: 'Include hidden entries (default false).' },
      },
      ['alias'],
    ),
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: true,
      replay: 'safe',
    },
    async execute(args, context) {
      try {
        const host = getHost(args.alias)
        const target = typeof args.path === 'string' && args.path !== '' ? args.path : '.'
        if (/[\n\r]/.test(target)) return failed('path must not contain a newline')
        const command = `ls -l${args.all === true ? 'a' : ''} -- ${shellQuote(target)}`
        const result = await execOn(host, command, 30_000, context?.signal, 512 * 1024)
        if (result.exitCode !== 0 || result.error !== undefined) {
          const hint = sshFailureHint(result.stderr) ?? result.error
          return failed(`ssh_ls failed${hint !== undefined ? `: ${hint}` : ''}${result.stderr.trim() !== '' ? `\n${result.stderr.trim()}` : ''}`)
        }
        const listing = tailBoundUtf8(result.stdout, INLINE_MAX_BYTES)
        return text(`${host.alias}:${target}\n${listing.text}${listing.truncated ? '\n[truncated; narrow the path]' : ''}`)
      } catch (error) {
        return failed(`ssh_ls failed: ${message(error)}`)
      }
    },
  }
}


function testTool() {
  return {
    name: 'ssh_test',
    description:
      'Check that a configured host is reachable and that authentication succeeds, without running a command on it. Reports exit status, duration and a readable reason on failure. Use it before a batch of ssh_exec or ssh_cluster calls.',
    parameters: obj(
      {
        alias: str({ description: 'Host alias from ssh_list.' }),
        timeoutMs: optInt({ minimum: 1000, maximum: 60000, description: 'Connection timeout in milliseconds (default 15000).' }),
      },
      ['alias'],
    ),
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: true,
      replay: 'safe',
    },
    async execute(args, context) {
      try {
        const host = getHost(args.alias)
        const result = await execOn(host, 'true', args.timeoutMs ?? 15_000, context?.signal, 32 * 1024)
        if (result.exitCode === 0 && result.error === undefined) {
          return text(`ok: ${host.alias} reachable in ${result.durationMs} ms`)
        }
        const hint = sshFailureHint(result.stderr) ?? result.error ?? `exit code ${result.exitCode}`
        return failed(`ssh_test failed for '${host.alias}': ${hint}${result.stderr.trim() !== '' ? `\n${result.stderr.trim().slice(-400)}` : ''}`)
      } catch (error) {
        return failed(`ssh_test failed: ${message(error)}`)
      }
    },
  }
}

function keysTool() {
  return {
    name: 'ssh_keys',
    description:
      'List the public keys available on this machine for SSH authentication (files ending in .pub plus keys declared in the OpenSSH client configuration). Read-only: private key material is never read or returned. Use it to see which key a key-auth host can use.',
    parameters: obj({
      query: optStr({ description: 'Optional fuzzy match against file name or comment.' }),
    }),
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
      replay: 'safe',
    },
    async execute(args) {
      try {
        const sshDir = path.join(os.homedir(), '.ssh')
        let names = []
        try {
          names = readdirSync(sshDir).filter((name) => name.endsWith('.pub'))
        } catch {
          names = []
        }
        const rows = names.sort().map((name) => {
          const file = path.join(sshDir, name)
          let type = 'unknown'
          let comment = ''
          try {
            const [kind, , tail] = readFileSync(file, 'utf8').trim().split(/\s+/)
            type = kind ?? 'unknown'
            comment = tail ?? ''
          } catch {}
          return { file, type, comment }
        })
        const needle = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : ''
        const filtered = needle === '' ? rows : rows.filter((row) => `${row.file} ${row.comment}`.toLowerCase().includes(needle))
        const declared = listHosts()
          .map((host) => host.identityFile)
          .filter((value) => typeof value === 'string')
        const lines = filtered.length === 0
          ? ['no public keys found in ~/.ssh']
          : ['file | type | comment', '--- | --- | ---', ...filtered.map((row) => `${row.file} | ${row.type} | ${row.comment}`)]
        if (declared.length > 0) lines.push('declared identity files: ' + [...new Set(declared)].join(', '))
        return text(lines.join('\n'))
      } catch (error) {
        return failed(`ssh_keys failed: ${message(error)}`)
      }
    },
  }
}


function hostAdminTool() {
  return {
    name: 'ssh_hosts',
    description:
      'Manage the SSH host registry: add, update, remove or import a host, or list them. proxyCommand and proxyJump are deliberately not accepted — those stay a user decision in the registry file, so this tool cannot redirect connections through an arbitrary command.',
    parameters: obj(
      {
        action: pick('list', 'add', 'update', 'remove', 'import'),
        alias: optStr({ description: 'Host alias (required for add, update, remove).' }),
        host: optStr({ description: 'Host name or address.' }),
        port: optInt({ minimum: 1, maximum: 65535, description: 'SSH port (default 22).' }),
        user: optStr({ description: 'Remote user.' }),
        auth: { [Kind]: 'Union', anyOf: ['key', 'password', 'agent'].map((value) => ({ [Kind]: 'Literal', type: 'string', const: value })), [Optional]: 'Optional' },
        identityFile: optStr({ description: 'Private key path for key authentication.' }),
        forwardAgent: { [Kind]: 'Boolean', type: 'boolean', [Optional]: 'Optional' },
        description: optStr({ description: 'Free-form note.' }),
        environment: optStr({ description: 'Environment label used by ssh_cluster filters.' }),
        tags: optStrList({ description: 'Tags used by ssh_cluster filters.' }),
        location: optStr({ description: 'Location label.' }),
        passwordEnv: optStr({ description: 'Environment variable holding the password for password auth.' }),
        passphraseEnv: optStr({ description: 'Environment variable holding the passphrase of a protected key.' }),
        secretRef: optStr({ description: 'Name of a stored secret in the encrypted vault.' }),
      },
      ['action'],
    ),
    meta: {
      isReadOnly: false,
      isDestructive: true,
      isConcurrencySafe: false,
      isOpenWorld: false,
      replay: 'never',
      requiresApproval: 'always',
    },
    async execute(args) {
      try {
        if (args.action === 'list') {
          return text(renderHosts(listHosts(args.alias).map(publicRow)) + `\nregistry: ${registryPath()}`)
        }
        if (args.action === 'import') {
          const existing = new Set(loadRegistry().hosts.map((host) => host.alias))
          const imported = listHosts().filter((host) => host.origin === 'ssh-config' && !existing.has(host.alias))
          for (const host of imported) {
            upsertHost({
              alias: host.alias,
              host: host.host,
              port: host.port,
              user: host.user,
              auth: host.auth,
              identityFile: host.identityFile,
              description: host.description,
              environment: host.environment,
              tags: host.tags,
              location: host.location,
              forwardAgent: host.forwardAgent,
            })
          }
          return text(imported.length === 0
            ? 'nothing to import: every OpenSSH configuration host is already in the registry'
            : `imported ${imported.length} host(s): ${imported.map((host) => host.alias).join(', ')}`)
        }
        if (args.alias === undefined || args.alias.trim() === '') return failed(`alias is required for ${args.action}`)
        if (args.action === 'remove') {
          return removeHost(args.alias)
            ? text(`removed host '${args.alias}'`)
            : failed(`host '${args.alias}' is not in the registry; imported OpenSSH entries are read-only until imported`)
        }
        const patch = { alias: args.alias }
        for (const field of ['host', 'port', 'user', 'auth', 'identityFile', 'forwardAgent', 'description', 'environment', 'tags', 'location', 'passwordEnv', 'passphraseEnv', 'secretRef']) {
          if (args[field] !== undefined) patch[field] = args[field]
        }
        const saved = upsertHost(patch)
        return text(`${args.action === 'add' ? 'added' : 'updated'} host '${saved.alias}' (${saved.user}@${saved.host}:${saved.port}, auth ${saved.auth})`)
      } catch (error) {
        return failed(`ssh_hosts failed: ${message(error)}`)
      }
    },
  }
}


function secretTool() {
  return {
    name: 'ssh_secret',
    description:
      'Store, remove or list SSH secrets (a password or key passphrase) in the encrypted store beside the registry: AES-256-GCM under a 32-byte master key that is either AGH_SSH_MASTER_KEY or a 0600 key file. A host references a stored secret by secretRef; the value is never written to the registry, argv or tool output.',
    parameters: obj(
      {
        action: pick('set', 'remove', 'list'),
        name: optStr({ description: 'Secret name (letters, digits, dot, dash, underscore).' }),
        value: optStr({ description: 'Secret value; required for set and never echoed back.' }),
      },
      ['action'],
    ),
    meta: {
      isReadOnly: false,
      isDestructive: true,
      isConcurrencySafe: false,
      isOpenWorld: false,
      replay: 'never',
      requiresApproval: 'always',
    },
    async execute(args) {
      try {
        if (args.action === 'list') {
          const rows = listSecrets()
          return text(rows.length === 0 ? 'no stored secrets' : rows.map((row) => `${row.name} (updated ${new Date(row.updatedAt).toISOString()})`).join('\n'))
        }
        if (args.name === undefined || args.name === '') return failed(`name is required for ${args.action}`)
        if (args.action === 'remove') {
          return deleteSecret(args.name) ? text(`removed secret '${args.name}'`) : failed(`secret '${args.name}' not found`)
        }
        if (args.value === undefined || args.value === '') return failed('value is required for set')
        setSecret(args.name, args.value)
        return text(`stored secret '${args.name}'`)
      } catch (error) {
        return failed(`ssh_secret failed: ${message(error)}`)
      }
    },
  }
}

export const aghSsh = {
  inject: ['tools', 'skills'],
  apply(ctx, config) {
    const settings = config && typeof config === 'object' ? config : {}
    if (settings.enabled === false) return
    setConnectTimeoutMs(settings.connectTimeoutMs)
    ctx.tools.register(hostListTool())
    ctx.tools.register(hostAdminTool())
    ctx.tools.register(secretTool())
    ctx.tools.register(lsTool())
    ctx.tools.register(testTool())
    ctx.tools.register(keysTool())
    ctx.tools.register(execTool())
    ctx.tools.register(transferTool('ssh_upload', 'upload'))
    ctx.tools.register(transferTool('ssh_download', 'download'))
    ctx.tools.register(tunnelTool())
    ctx.tools.register(clusterTool())
    const teardown = () => stopAllTunnels()
    if (typeof ctx.effect === 'function') ctx.effect(() => teardown)
    process.once('exit', teardown)
    ctx.skills.register({
      name: 'ssh-remote',
      description:
        'Use when a task must run commands, transfer files or open tunnels on a remote machine over SSH. Covers host discovery, the registry format, key-based authentication limits and tool selection.',
      body: readFileSync(new URL('./skills/ssh-remote/SKILL.md', import.meta.url), 'utf8'),
    })
  },
}

export default aghSsh

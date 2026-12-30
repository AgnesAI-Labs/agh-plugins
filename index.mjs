import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { aghHome, loadHosts, publicHost, queryHosts } from './src/config.mjs'
import { SshEngine } from './src/engine.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const OptionalKind = Symbol.for('TypeBox.Optional')

const string = (extra = {}) => ({ [Kind]: 'String', type: 'string', ...extra })
const integer = (extra = {}) => ({ [Kind]: 'Integer', type: 'integer', ...extra })
const boolean = (extra = {}) => ({ [Kind]: 'Boolean', type: 'boolean', ...extra })
const optional = (schema) => ({ ...schema, [OptionalKind]: 'Optional' })
const array = (items, extra = {}) => ({ [Kind]: 'Array', type: 'array', items, ...extra })
const object = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false
})
const literals = (...values) => ({
  [Kind]: 'Union',
  anyOf: values.map((value) => ({ [Kind]: 'Literal', type: 'string', const: value }))
})

const READ_ONLY_META = Object.freeze({
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
  replay: 'safe',
  requiresApproval: 'never'
})

const REMOTE_READ_META = Object.freeze({
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  isOpenWorld: true,
  replay: 'never',
  requiresApproval: 'always'
})

const LOCAL_WRITE_META = Object.freeze({
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  isOpenWorld: true,
  replay: 'never',
  requiresApproval: 'always'
})

const TUNNEL_META = Object.freeze({
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: true,
  replay: 'never',
  requiresApproval: 'always'
})

const MAX_INLINE_BYTES = 64 * 1024

function text(value) {
  return { content: [{ type: 'text', text: value }] }
}

function failure(value) {
  return { content: [{ type: 'text', text: value }], isError: true }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function tailBytes(value, limit) {
  const textValue = typeof value === 'string' ? value : ''
  if (Buffer.byteLength(textValue, 'utf8') <= limit) return { text: textValue, truncated: false }
  let out = textValue
  while (Buffer.byteLength(out, 'utf8') > limit) out = out.slice(0, Math.max(0, out.length - Math.max(1, Math.ceil(out.length / 8))))
  return { text: out, truncated: true }
}

function overflowDirectory() {
  return path.join(aghHome(), 'agh-ssh-overflow')
}

function saveOverflow(label, body) {
  try {
    const dir = overflowDirectory()
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    try { fs.chmodSync(dir, 0o700) } catch {}
    const safe = String(label).replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 80)
    const file = path.join(dir, `${Date.now()}-${safe}-${Math.random().toString(16).slice(2, 8)}.log`)
    fs.writeFileSync(file, body, { mode: 0o600 })
    return file
  } catch {
    return undefined
  }
}

function renderHosts(hosts) {
  if (hosts.length === 0) return 'no SSH hosts configured; add Host blocks to ~/.ssh/config or a hosts array to agh-ssh.json'
  const rows = hosts.map((host) => [
    host.alias,
    host.host,
    String(host.port),
    host.user,
    host.auth,
    host.proxyJump?.length ? `jump:${host.proxyJump.join(',')}` : host.proxyCommandConfigured ? 'proxy-command' : '-',
    host.forwardAgent ? 'yes' : '-',
    host.environment || '-',
    host.tags?.length ? host.tags.join(',') : '-',
    host.description || ''
  ].join(' | '))
  return [
    'alias | host | port | user | auth | proxy | forward | environment | tags | description',
    '--- | --- | --- | --- | --- | --- | --- | --- | --- | ---',
    ...rows
  ].join('\n')
}

function renderExec(result) {
  const marker = result.timedOut ? '[timed out]' : `[exit code: ${result.exitCode ?? 'null'}]`
  const parts = [marker]
  if (result.stdout) parts.push('stdout:\n' + result.stdout)
  if (result.stderr) parts.push('stderr:\n' + result.stderr)
  if (result.truncated) {
    parts.push(result.overflowPath
      ? `[output truncated; full captured output saved on the AGH host: ${result.overflowPath}]`
      : '[output truncated; overflow file unavailable]')
  }
  if (result.engineTruncated) parts.push('[capture cap reached; later bytes were not retained]')
  if (result.error) parts.push('error: ' + result.error)
  parts.push(`duration: ${result.durationMs ?? 0} ms`)
  return parts.join('\n')
}

function renderTunnel(tunnel) {
  return `${tunnel.id} ${tunnel.alias} 127.0.0.1:${tunnel.localPort} -> ${tunnel.remoteHost}:${tunnel.remotePort} [${tunnel.state}]`
}

function readSkillBody() {
  try {
    return fs.readFileSync(new URL('./SKILL.md', import.meta.url), 'utf8')
  } catch {
    return '# SSH remote operations\n\nThe bundled skill text is missing; reinstall the plugin.'
  }
}

export function createTools(engine) {
  return [
    {
      name: 'ssh_list',
      description: 'List SSH hosts from the OpenSSH client config and the optional AGH host file. The table shows alias, address, port, user, authentication kind, jump or proxy command presence, agent forwarding, environment, tags and description. Host aliases are what ssh_exec, ssh_upload, ssh_download and ssh_tunnel accept. No credentials are returned.',
      parameters: object({
        query: optional(string({ description: 'Optional fuzzy match against alias, address, description, environment and tags.', maxLength: 256 }))
      }),
      meta: READ_ONLY_META,
      async execute(args) {
        try {
          return text(renderHosts(queryHosts(args?.query).map(publicHost)))
        } catch (error) {
          return failure(`ssh_list failed: ${messageOf(error)}`)
        }
      }
    },
    {
      name: 'ssh_exec',
      description: 'Run a shell command on a REMOTE SSH host by alias. The command runs on the remote host, never on this machine; use the local shell tool for local commands. Long output is tail-truncated with the full capture saved to an overflow file on the AGH host. Close over independent read-only queries in one command when possible.',
      parameters: object({
        alias: string({ description: 'Host alias from ssh_list.', maxLength: 128 }),
        command: string({ description: 'Shell command to run on the remote host.', maxLength: 65536 }),
        timeoutMs: optional(integer({ description: 'Remote command timeout in milliseconds; default 60000 and it starts after the connection is ready.', minimum: 1, maximum: 3600000 }))
      }, ['alias', 'command']),
      meta: REMOTE_READ_META,
      async execute(args, context) {
        try {
          const result = await engine.exec(args.alias, args.command, args.timeoutMs ?? 60_000, context?.signal)
          const stdout = tailBytes(result.stdout || '', MAX_INLINE_BYTES)
          const stderr = tailBytes(result.stderr || '', MAX_INLINE_BYTES)
          const truncated = stdout.truncated || stderr.truncated || result.engineTruncated === true
          let overflowPath
          if (truncated) {
            const full = '--- stdout ---\n' + (result.stdout || '') + '\n--- stderr ---\n' + (result.stderr || '') + '\n'
            overflowPath = saveOverflow(`ssh-exec-${args.alias}`, full)
          }
          return text(renderExec({ ...result, stdout: stdout.text, stderr: stderr.text, truncated, overflowPath }))
        } catch (error) {
          return failure(`ssh_exec failed: ${messageOf(error)}`)
        }
      }
    },
    {
      name: 'ssh_upload',
      description: 'Copy one local file from this AGH host to a remote SSH host over SFTP. The local path is on this machine; the remote path is on the selected host and its parent directories are created. Files that stay local are handled with the local file tools, never this tool.',
      parameters: object({
        alias: string({ description: 'Host alias from ssh_list.', maxLength: 128 }),
        localPath: string({ description: 'Absolute path of the source file on this AGH host.', maxLength: 4096 }),
        remotePath: string({ description: 'Absolute destination file path on the remote host.', maxLength: 4096 })
      }, ['alias', 'localPath', 'remotePath']),
      meta: LOCAL_WRITE_META,
      async execute(args) {
        try {
          const outcome = await engine.upload(args.alias, args.localPath, args.remotePath)
          return text(`uploaded ${outcome.files} file(s), ${outcome.bytes} bytes`)
        } catch (error) {
          return failure(`upload failed: ${messageOf(error)}`)
        }
      }
    },
    {
      name: 'ssh_download',
      description: 'Copy one remote file from a configured SSH host to this AGH host over SFTP. Directory download is not supported; download files individually. Files already on this machine are read with the local file tools, never this tool.',
      parameters: object({
        alias: string({ description: 'Host alias from ssh_list.', maxLength: 128 }),
        remotePath: string({ description: 'Absolute source file path on the remote host.', maxLength: 4096 }),
        localPath: string({ description: 'Absolute destination file path on this AGH host.', maxLength: 4096 })
      }, ['alias', 'remotePath', 'localPath']),
      meta: LOCAL_WRITE_META,
      async execute(args) {
        try {
          const outcome = await engine.download(args.alias, args.remotePath, args.localPath)
          return text(`downloaded ${outcome.bytes} bytes`)
        } catch (error) {
          return failure(`download failed: ${messageOf(error)}`)
        }
      }
    },
    {
      name: 'ssh_tunnel',
      description: 'Manage local port-forward tunnels to a configured SSH host. Start a listener on 127.0.0.1 that reaches a remote internal service (database, web UI, API) through the SSH connection; list active tunnels, stop one by id, or stop all tunnels for an alias. Tunnels only listen on loopback.',
      parameters: object({
        action: literals('start', 'list', 'stop', 'stop-all'),
        alias: optional(string({ description: 'Host alias; required for start, optional for stop-all.', maxLength: 128 })),
        remotePort: optional(integer({ description: 'Port on the remote side; required for start.', minimum: 1, maximum: 65535 })),
        remoteHost: optional(string({ description: 'Remote address to forward to; default 127.0.0.1, meaning the SSH server itself.', maxLength: 253 })),
        localPort: optional(integer({ description: 'Local listening port; default is an automatically assigned free port.', minimum: 1, maximum: 65535 })),
        tunnelId: optional(string({ description: 'Tunnel id; required for stop.', maxLength: 64 }))
      }, ['action']),
      meta: TUNNEL_META,
      async execute(args) {
        try {
          if (args.action === 'list') {
            const tunnels = engine.listTunnels()
            return text(tunnels.length === 0 ? 'no active tunnels' : tunnels.map(renderTunnel).join('\n'))
          }
          if (args.action === 'start') {
            if (!args.alias || !args.remotePort) return failure('ssh_tunnel start requires alias and remotePort')
            const tunnel = await engine.startTunnel(args.alias, {
              remotePort: args.remotePort,
              remoteHost: args.remoteHost,
              localPort: args.localPort
            })
            return tunnel.state === 'failed'
              ? failure(`tunnel failed: ${tunnel.error || 'unknown error'}`)
              : text(`tunnel started: ${renderTunnel(tunnel)}`)
          }
          if (args.action === 'stop') {
            if (!args.tunnelId) return failure('ssh_tunnel stop requires tunnelId')
            return engine.stopTunnel(args.tunnelId)
              ? text(`stopped ${args.tunnelId}`)
              : failure(`tunnel "${args.tunnelId}" not found`)
          }
          if (args.action === 'stop-all') {
            return text(`stopped ${engine.stopAllTunnels(args.alias)} tunnel(s)`)
          }
          return failure(`unknown action "${String(args.action)}"`)
        } catch (error) {
          return failure(`tunnel error: ${messageOf(error)}`)
        }
      }
    },
    {
      name: 'ssh_cluster',
      description: 'Run one command concurrently across selected SSH hosts. At least one of aliases, environment or tags must limit the target set; tags match all listed tags. Per-host output is tail-truncated and every failure is reported separately.',
      parameters: object({
        command: string({ description: 'Shell command to run on every matched host.', maxLength: 65536 }),
        aliases: optional(array(string({ maxLength: 128 }), { description: 'Alias filter; at least one selector is required.', maxItems: 64 })),
        environment: optional(string({ description: 'Environment filter; at least one selector is required.', maxLength: 64 })),
        tags: optional(array(string({ maxLength: 64 }), { description: 'ALL-tags filter; at least one selector is required.', maxItems: 16 })),
        timeoutMs: optional(integer({ description: 'Per-host command timeout in milliseconds; default 60000.', minimum: 1, maximum: 3600000 })),
        maxWorkers: optional(integer({ description: 'Concurrency cap; default 8.', minimum: 1, maximum: 32 }))
      }, ['command']),
      meta: REMOTE_READ_META,
      async execute(args, context) {
        try {
          const hasSelector = (args.aliases?.length || 0) > 0 || Boolean(args.environment) || (args.tags?.length || 0) > 0
          if (!hasSelector) return failure('ssh_cluster requires aliases, environment, or tags to limit the target set')
          const results = await engine.cluster({
            command: args.command,
            aliases: args.aliases,
            environment: args.environment,
            tags: args.tags,
            timeoutMs: args.timeoutMs ?? 60_000,
            maxWorkers: args.maxWorkers,
            signal: context?.signal
          })
          if (results.length === 0) return text('no hosts matched')
          const lines = results.map((result) => {
            const status = result.ok ? 'ok' : result.timedOut ? 'timed out' : 'failed'
            const header = `${result.alias}: ${status} [exit code: ${result.exitCode ?? 'null'}]${result.error ? ` (${result.error})` : ''}`
            const out = tailBytes(result.stdout || '', 4096)
            const err = tailBytes(result.stderr || '', 2048)
            const detail = [out.text ? `stdout:\n${out.text}` : '', err.text ? `stderr:\n${err.text}` : ''].filter(Boolean).join('\n')
            return detail ? `${header}\n${detail}` : header
          })
          return text(lines.join('\n'))
        } catch (error) {
          return failure(`ssh_cluster failed: ${messageOf(error)}`)
        }
      }
    }
  ]
}

export const main = {
  name: 'agh-ssh',
  inject: ['tools', 'skills'],
  apply(ctx, config = {}) {
    const engine = new SshEngine({ connectTimeoutMs: config?.connectTimeoutMs })
    ctx.effect?.(() => () => engine.dispose(), 'agh-ssh: connection pool')
    for (const tool of createTools(engine)) ctx.tools.register(tool)
    ctx.skills.register({
      name: 'ssh-operations',
      description: 'Choose a host, run remote commands safely, transfer files, open loopback tunnels and roll one command across a host group.',
      body: readSkillBody()
    })
  }
}

export default main

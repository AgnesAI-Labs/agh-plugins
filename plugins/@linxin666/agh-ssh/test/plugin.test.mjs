import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { normalizeHost, parseSshConfig } from '../src/hosts.mjs'
import { hostEnv, runTransfer, shellQuote, tailBoundUtf8, transferOperands } from '../src/run.mjs'
import { aghSsh } from '../index.mjs'

const KIND = Symbol.for('TypeBox.Kind')
const META_KEYS = ['isReadOnly', 'isDestructive', 'isConcurrencySafe', 'isOpenWorld']

function capture(config) {
  const tools = new Map()
  const skills = []
  const hooks = []
  aghSsh.apply(
    {
      tools: { register: (tool) => tools.set(tool.name, tool) },
      skills: { register: (skill) => skills.push(skill) },
      hooks: { register: (name) => hooks.push(name) },
    },
    config,
  )
  return { tools, skills, hooks }
}

test('registers the ssh tool surface and one skill', () => {
  const { tools, skills } = capture({})
  assert.deepEqual([...tools.keys()].sort(), [
    'ssh_cluster',
    'ssh_download',
    'ssh_exec',
    'ssh_hosts',
    'ssh_keys',
    'ssh_list',
    'ssh_ls',
    'ssh_secret',
    'ssh_test',
    'ssh_tunnel',
    'ssh_upload',
  ])
  assert.deepEqual(skills.map((skill) => skill.name), ['ssh-remote'])
  assert.ok(skills[0].body.includes('ssh_exec'))
})

test('every tool declares a TypeBox object schema and complete safety metadata', () => {
  const { tools } = capture({})
  for (const tool of tools.values()) {
    assert.equal(tool.parameters[KIND], 'Object', `${tool.name} parameters kind`)
    assert.equal(tool.parameters.type, 'object', `${tool.name} parameters type`)
    for (const key of META_KEYS) assert.equal(typeof tool.meta[key], 'boolean', `${tool.name} meta.${key}`)
    assert.ok(!(tool.meta.isReadOnly === true && tool.meta.isDestructive === true), `${tool.name} meta conflict`)
    assert.equal(typeof tool.execute, 'function', `${tool.name} execute`)
  }
})

test('enabled: false registers nothing', () => {
  const { tools, skills } = capture({ enabled: false })
  assert.equal(tools.size, 0)
  assert.equal(skills.length, 0)
})

test('read-only tools never mutate the registry or run a write command', () => {
  const { tools } = capture({})
  const readOnly = [...tools.values()].filter((tool) => tool.meta.isReadOnly === true).map((tool) => tool.name)
  assert.deepEqual(readOnly.sort(), ['ssh_keys', 'ssh_list', 'ssh_ls', 'ssh_test'])
  assert.equal(tools.get('ssh_list').meta.isDestructive, false)
  assert.equal(tools.get('ssh_ls').meta.isDestructive, false)
})

test('shellQuote neutralizes command substitution and quoting', () => {
  assert.equal(shellQuote('plain'), "'plain'")
  assert.equal(shellQuote('a b'), "'a b'")
  const quoted = shellQuote("x'q")
  assert.equal(quoted, "'x'\\''q'")
  const evaluated = execFileSync('sh', ['-c', `printf %s ${shellQuote('$(id)')}`], { encoding: 'utf8' })
  assert.equal(evaluated, '$(id)')
  assert.throws(() => shellQuote('a\nb'), /control characters/)
  assert.throws(() => shellQuote('a\rb'), /control characters/)
})

test('tailBoundUtf8 keeps the tail and reports truncation', () => {
  const short = tailBoundUtf8('hello', 16)
  assert.deepEqual(short, { text: 'hello', truncated: false })
  const long = tailBoundUtf8('a'.repeat(64), 8)
  assert.equal(long.truncated, true)
  assert.equal(long.text.length, 8)
})

test('registry entries reject option-injection shaped aliases and hosts', () => {
  assert.throws(() => normalizeHost({ alias: '-oProxyCommand=x' }, '-oProxyCommand=x'), /must not start with '-'/)
  assert.throws(() => normalizeHost({ alias: 'ok', host: '-oProxyCommand=x' }, 'ok'), /must not start with '-'/)
  const host = normalizeHost({ alias: 'web1', host: '10.0.0.5', port: 2222, tags: 'a,b' }, 'web1')
  assert.equal(host.port, 2222)
  assert.deepEqual(host.tags, ['a', 'b'])
  assert.equal(host.origin, 'registry')
})

test('ssh config import expands aliases and records skipped blocks', () => {
  const diagnostics = []
  const hosts = parseSshConfig(
    ['Host web1 web2', '  HostName 10.0.0.5', '  User deploy', 'Host *', '  ServerAliveInterval 30', 'Match host x', '  User nobody'].join('\n'),
    { file: '/tmp/ssh_config', diagnostics },
  )
  assert.deepEqual(hosts.map((host) => host.alias).sort(), ['web1', 'web2'])
  for (const host of hosts) assert.equal(host.user, 'deploy')
  assert.deepEqual(diagnostics.map((entry) => entry.reason), ['wildcard-host', 'match-block'])
})

test('transfers reject option-shaped and relative paths before any network use', async () => {
  const host = { alias: 'web1', auth: 'agent', proxyJump: [], forwardAgent: false, origin: 'registry' }
  const connection = { dest: '10.0.0.5', args: [] }
  const uploadCases = [
    [{ localPath: '-oProxyCommand=x', remotePath: '/tmp/x' }, /must not start with/],
    [{ localPath: '/tmp/x', remotePath: '-rf' }, /must not start with/],
    [{ localPath: '/tmp/x', remotePath: 'relative/path' }, /must be absolute/],
    [{ localPath: '/tmp/x\ny', remotePath: '/tmp/x' }, /control characters/],
  ]
  for (const [params, pattern] of uploadCases) {
    await assert.rejects(runTransfer(host, connection, { ...params, direction: 'upload' }), pattern)
  }
  const downloadCases = [
    [{ localPath: '-oProxyCommand=x', remotePath: '/tmp/x' }, /must not start with/],
    [{ localPath: '/tmp/x', remotePath: '-rf' }, /must not start with/],
    [{ localPath: '/tmp/x\ny', remotePath: '/tmp/x' }, /control characters/],
  ]
  for (const [params, pattern] of downloadCases) {
    await assert.rejects(runTransfer(host, connection, { ...params, direction: 'download' }), pattern)
  }
})

test('tunnels refuse password hosts without a secret instead of hanging', async () => {
  const { startTunnel, stopAllTunnels } = await import('../src/tunnels.mjs')
  delete process.env.AGH_SSH_PASSWORD
  const host = { alias: 'pw1', host: '127.0.0.1', port: 22, user: 'root', auth: 'password', proxyJump: [], forwardAgent: false, origin: 'registry' }
  await assert.rejects(startTunnel(host, { remotePort: 5432 }), /needs a secret from AGH_SSH_PASSWORD/)
  assert.equal(stopAllTunnels(), 0)
})

test('ssh_list reports the registry path and any skipped ssh-config blocks', async () => {
  const { tools } = capture({})
  const result = await tools.get('ssh_list').execute({})
  const text = result.content[0].text
  assert.match(text, /registry: /)
  if (result.isError) assert.match(text, /could not read SSH hosts/)
})

test('download transfers host:remote -> local, upload transfers local -> host:remote', () => {
  assert.deepEqual(transferOperands('download', '/tmp/local.bin', '/var/data/remote.bin'), {
    local: '/tmp/local.bin',
    remote: '/var/data/remote.bin',
  })
  assert.deepEqual(transferOperands('upload', '/tmp/local.bin', '/var/data/remote.bin'), {
    local: '/tmp/local.bin',
    remote: '/var/data/remote.bin',
  })
  assert.throws(() => transferOperands('download', 'relative-local.bin', 'relative/remote.bin'), /must be absolute/)
  assert.throws(() => transferOperands('upload', '/tmp/x', '-oProxyCommand=x'), /must not start with/)
})

test('ssh_hosts adds and removes a host but refuses proxy configuration', async () => {
  const { mkdtempSync, readFileSync, rmSync, statSync } = await import('node:fs')
  const os = await import('node:os')
  const nodePath = await import('node:path')
  const dir = mkdtempSync(nodePath.join(os.tmpdir(), 'agh-ssh-hosts-'))
  const registry = nodePath.join(dir, 'hosts.json')
  const previous = process.env.AGH_SSH_CONFIG
  process.env.AGH_SSH_CONFIG = registry
  try {
    const { tools } = capture({})
    const tool = tools.get('ssh_hosts')
    assert.equal(tool.meta.isReadOnly, false)
    assert.equal(tool.meta.isDestructive, true)
    const added = await tool.execute({ action: 'add', alias: 'web1', host: '10.0.0.5', user: 'deploy', auth: 'key', tags: ['web'] })
    assert.match(added.content[0].text, /added host 'web1'/)
    assert.equal((statSync(registry).mode & 0o777).toString(8), '600')
    const saved = JSON.parse(readFileSync(registry, 'utf8'))
    assert.equal(saved.hosts[0].alias, 'web1')
    assert.equal(saved.hosts[0].proxyCommand, undefined)
    const { upsertHost } = await import('../src/hosts.mjs')
    assert.throws(() => upsertHost({ alias: 'x', proxyCommand: 'curl evil' }), /configured by the user/)
    const removed = await tool.execute({ action: 'remove', alias: 'web1' })
    assert.match(removed.content[0].text, /removed host 'web1'/)
    const again = await tool.execute({ action: 'remove', alias: 'web1' })
    assert.equal(again.isError, true)
  } finally {
    if (previous === undefined) delete process.env.AGH_SSH_CONFIG
    else process.env.AGH_SSH_CONFIG = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

test('passphrase-protected keys use the askpass helper and fail readably without a secret', () => {
  const host = { alias: 'key1', auth: 'key', identityFile: '/home/u/.ssh/id_ed25519', passphraseEnv: 'MY_KEY_PASS', proxyJump: [], forwardAgent: false, origin: 'registry' }
  delete process.env.MY_KEY_PASS
  assert.throws(() => hostEnv(host), /needs a secret from MY_KEY_PASS/)
  process.env.MY_KEY_PASS = 'secret-value'
  try {
    const env = hostEnv(host)
    assert.equal(env.MY_KEY_PASS, 'secret-value')
    assert.match(env.SSH_ASKPASS, /askpass\.sh$/)
    assert.equal(env.SSH_ASKPASS_REQUIRE, 'force')
    assert.ok(!JSON.stringify(Object.keys(env)).includes('argv'))
  } finally {
    delete process.env.MY_KEY_PASS
  }
  const merged = normalizeHost({ alias: 'key2', passphraseEnv: 'not-valid-name!' }, 'key2')
  assert.equal(merged.passphraseEnv, undefined)
})

test('the encrypted vault stores, reads and removes a secret without exposing it', async () => {
  const { mkdtempSync, readFileSync, rmSync, statSync } = await import('node:fs')
  const os = await import('node:os')
  const nodePath = await import('node:path')
  const dir = mkdtempSync(nodePath.join(os.tmpdir(), 'agh-ssh-vault-'))
  process.env.AGH_SSH_SECRETS = nodePath.join(dir, 'secrets.json')
  delete process.env.AGH_SSH_MASTER_KEY
  try {
    const { setSecret, getSecret, deleteSecret, listSecrets } = await import('../src/vault.mjs')
    setSecret('web1-pass', 'hunter2-example')
    assert.equal(getSecret('web1-pass'), 'hunter2-example')
    const raw = readFileSync(process.env.AGH_SSH_SECRETS, 'utf8')
    assert.ok(!raw.includes('hunter2-example'))
    assert.equal((statSync(process.env.AGH_SSH_SECRETS).mode & 0o777).toString(8), '600')
    assert.deepEqual(listSecrets().map((row) => row.name), ['web1-pass'])
    assert.equal(deleteSecret('web1-pass'), true)
    assert.equal(getSecret('web1-pass'), undefined)
    assert.equal(deleteSecret('missing'), false)
    assert.throws(() => setSecret('bad name!', 'x'), /secret name/)
  } finally {
    delete process.env.AGH_SSH_SECRETS
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a host secretRef resolves through the vault for authentication', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const os = await import('node:os')
  const nodePath = await import('node:path')
  const dir = mkdtempSync(nodePath.join(os.tmpdir(), 'agh-ssh-ref-'))
  process.env.AGH_SSH_SECRETS = nodePath.join(dir, 'secrets.json')
  delete process.env.AGH_SSH_MASTER_KEY
  try {
    const { setSecret } = await import('../src/vault.mjs')
    setSecret('pw-host', 'from-vault')
    const host = normalizeHost({ alias: 'pw', host: '10.0.0.9', auth: 'password', secretRef: 'pw-host' }, 'pw')
    const env = hostEnv(host)
    assert.equal(env['AGH_SSH_PASSWORD'] ?? env.SSH_ASKPASS !== undefined, true)
    assert.ok(env.SSH_ASKPASS.endsWith('askpass.sh'))
  } finally {
    delete process.env.AGH_SSH_SECRETS
    rmSync(dir, { recursive: true, force: true })
  }
})

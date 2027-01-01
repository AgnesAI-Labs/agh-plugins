import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { OpenPetsError, getDiscoveryFile, parseEndpoint, parseResponse, validateDiscovery } from '../src/client.mjs'
import {
  isReaction,
  pickErrorSpeech,
  reactionForToolActivity,
  reactionForTurnEnd,
  reactionTable,
  shouldIgnoreTool,
  validateSpeech,
} from '../src/reactions.mjs'

const discovery = {
  protocol: 'openpets-ipc',
  protocolVersion: 1,
  endpoint: '/tmp/openpets-test.sock',
  token: 'test-token-0123456789',
  appVersion: '5.0.0',
  pid: 42,
  platform: process.platform,
}

test('classifies tool activity from names and shell commands', () => {
  assert.equal(reactionForToolActivity('edit', {}), 'editing')
  assert.equal(reactionForToolActivity('apply_patch', {}), 'editing')
  assert.equal(reactionForToolActivity('bash', { command: 'pnpm test -- --secret token=abc' }), 'testing')
  assert.equal(reactionForToolActivity('bash', { command: 'ls' }), 'running')
  assert.equal(reactionForToolActivity('read', {}), 'working')
  assert.equal(reactionForToolActivity('openpets_status', {}), undefined)
  assert.equal(reactionForToolActivity('openpets_help', {}), undefined)
  assert.equal(reactionForToolActivity('', {}), undefined)
  assert.equal(shouldIgnoreTool('openpets_openpets_say'), true)
  assert.equal(shouldIgnoreTool('bash'), false)
})

test('maps turn end reasons without celebrating failures', () => {
  assert.equal(reactionForTurnEnd('completed'), 'success')
  assert.equal(reactionForTurnEnd('error'), 'error')
  assert.equal(reactionForTurnEnd('aborted'), 'idle')
  assert.equal(reactionForTurnEnd('budget'), undefined)
})

test('validates speech length, single line and secrets', () => {
  assert.equal(validateSpeech('  Ready  '), 'Ready')
  assert.equal(validateSpeech('Tests pass, let me know'), 'Tests pass, let me know')
  for (const invalid of ['', '   ', 'line one\nline two', 'x'.repeat(141), '-----BEGIN PRIVATE KEY-----']) {
    assert.throws(() => validateSpeech(invalid), /OpenPets speech/)
  }
  assert.throws(() => validateSpeech(null), /OpenPets speech/)
})

test('reaction list stays closed', () => {
  assert.equal(isReaction('testing'), true)
  assert.equal(isReaction('dancing'), false)
  assert.equal(isReaction(undefined), false)
  const pool = pickErrorSpeech(() => 0.99)
  assert.ok(typeof pool === 'string' && pool.length > 0)
  const table = reactionTable()
  assert.equal(table.split('\n').length, 13)
  assert.ok(table.includes('| celebrating |'))
})

test('rejects non OpenPets discovery data and unsafe endpoints', () => {
  assert.equal(validateDiscovery(discovery).token, discovery.token)
  assert.throws(() => validateDiscovery({ ...discovery, protocol: 'other' }), /protocol/)
  assert.throws(() => validateDiscovery({ ...discovery, protocolVersion: 2 }), /version/)
  assert.throws(() => validateDiscovery({ ...discovery, token: 'short' }), /token/)
  assert.throws(() => validateDiscovery({ ...discovery, endpoint: 'relative.sock' }), /socket path/)
  assert.throws(() => parseEndpoint('tcp://8.8.8.8:1'), /local or private/)
  assert.throws(() => parseEndpoint('tcp://127.0.0.1:0'), /port is invalid/)
  assert.deepEqual(parseEndpoint('tcp://127.0.0.1:9310'), { kind: 'tcp', host: '127.0.0.1', port: 9310 })
  assert.deepEqual(parseEndpoint('tcp://pet-host.local:9310'), { kind: 'tcp', host: 'pet-host.local', port: 9310 })
  assert.deepEqual(parseEndpoint('/tmp/openpets-a.sock'), { kind: 'path', path: '/tmp/openpets-a.sock' })
})

test('parses protocol responses and rejects malformed ones', () => {  assert.deepEqual(parseResponse({ id: 'a', ok: true, result: { ok: true } }), {
    id: 'a',
    ok: true,
    result: { ok: true },
  })
  assert.deepEqual(parseResponse({ id: 'a', ok: false, error: { code: 'busy', message: 'busy' } }), {
    id: 'a',
    ok: false,
    error: { code: 'busy', message: 'busy' },
  })
  assert.throws(() => parseResponse({ ok: true }), OpenPetsError)
  assert.throws(() => parseResponse({ id: 'a', ok: false, error: {} }), OpenPetsError)
})

test('accepts win32 named pipe endpoints and rejects other pipes', () => {
  assert.deepEqual(parseEndpoint('\\\\.\\pipe\\openpets-ipc-1234'), {
    kind: 'path',
    path: '\\\\.\\pipe\\openpets-ipc-1234',
  })
  assert.throws(() => parseEndpoint('\\\\.\\pipe\\other-service'), /named pipe/)
  assert.throws(() => parseEndpoint('\\\\.\\pipe\\openpets-a/b'), /named pipe/)
})

test('prefers the secure XDG runtime directory for the Linux discovery file', () => {
  const saved = {
    runtime: process.env.XDG_RUNTIME_DIR,
    config: process.env.XDG_CONFIG_HOME,
    override: process.env.OPENPETS_DISCOVERY_FILE,
  }
  const runtimeDirectory = mkdtempSync(join(tmpdir(), 'openpets-runtime-'))
  const configDirectory = mkdtempSync(join(tmpdir(), 'openpets-config-'))
  try {
    delete process.env.OPENPETS_DISCOVERY_FILE
    process.env.XDG_CONFIG_HOME = configDirectory
    if (process.platform !== 'darwin' && process.platform !== 'win32') {
      chmodSync(runtimeDirectory, 0o700)
      process.env.XDG_RUNTIME_DIR = runtimeDirectory
      assert.equal(getDiscoveryFile(), join(runtimeDirectory, 'openpets', 'ipc.json'))

      chmodSync(runtimeDirectory, 0o755)
      assert.equal(getDiscoveryFile(), join(configDirectory, 'OpenPets', 'runtime', 'ipc.json'))

      delete process.env.XDG_RUNTIME_DIR
      assert.equal(getDiscoveryFile(), join(configDirectory, 'OpenPets', 'runtime', 'ipc.json'))
    }
    process.env.OPENPETS_DISCOVERY_FILE = join(configDirectory, 'custom.json')
    assert.equal(getDiscoveryFile(), join(configDirectory, 'custom.json'))
  } finally {
    for (const [key, value] of [
      ['XDG_RUNTIME_DIR', saved.runtime],
      ['XDG_CONFIG_HOME', saved.config],
      ['OPENPETS_DISCOVERY_FILE', saved.override],
    ]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(runtimeDirectory, { recursive: true, force: true })
    rmSync(configDirectory, { recursive: true, force: true })
  }
})

import assert from 'node:assert/strict'
import net from 'node:net'
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import openPetsPi from '../index.mjs'

const directory = mkdtempSync(join(tmpdir(), 'openpets-ach-'))
const socketPath = join(directory, 'openpets-test.sock')
const discoveryPath = join(directory, 'ipc.json')
const requests = []
let server

function respond(request) {
  if (request.method === 'status') return { id: request.id, ok: true, result: { ok: true } }
  if (request.method === 'pet.react') return { id: request.id, ok: true, result: { ok: true } }
  if (request.method === 'pet.say') return { id: request.id, ok: true, result: { ok: true } }
  return { id: request.id, ok: false, error: { code: 'unknown_method', message: 'unknown method' } }
}

function writeDiscovery(endpoint) {
  writeFileSync(
    discoveryPath,
    JSON.stringify({
      protocol: 'openpets-ipc',
      protocolVersion: 1,
      endpoint,
      token: 'test-token-0123456789',
      appVersion: '5.0.0',
      pid: process.pid,
      platform: process.platform,
    }),
  )
}

function createContext() {
  const tools = []
  const hooks = new Map()
  const skills = []
  const context = {
    tools: { register: (tool) => tools.push(tool) },
    hooks: { register: (event, handler) => hooks.set(event, handler) },
    skills: { register: (skill) => skills.push(skill) },
  }
  openPetsPi.apply(context)
  return { tools, hooks, skills }
}

async function waitFor(predicate, label) {
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail(`timed out waiting for ${label}`)
}

before(async () => {
  server = net.createServer((socket) => {
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const request = JSON.parse(buffer.slice(0, newline))
      requests.push(request)
      socket.write(`${JSON.stringify(respond(request))}\n`)
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, resolve)
  })
  writeDiscovery(socketPath)
  process.env.OPENPETS_DISCOVERY_FILE = discoveryPath
})

after(async () => {
  await new Promise((resolve) => server.close(resolve))
  delete process.env.OPENPETS_DISCOVERY_FILE
  rmSync(directory, { recursive: true, force: true })
})

test('registers tools, hooks and a bundled skill', () => {
  const { tools, hooks, skills } = createContext()
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ['openpets_help', 'openpets_react', 'openpets_say', 'openpets_status'],
  )
  assert.deepEqual(
    [...hooks.keys()].sort(),
    ['session_start', 'shutdown', 'tool_call', 'tool_result', 'turn_end'],
  )
  assert.equal(skills.length, 1)
  assert.equal(skills[0].name, 'openpets-pet-control')
  assert.ok(skills[0].body.length > 200)
  assert.ok(!skills[0].body.startsWith('---'))
  for (const tool of tools) {
    for (const key of ['isReadOnly', 'isDestructive', 'isConcurrencySafe', 'isOpenWorld']) {
      assert.equal(typeof tool.meta[key], 'boolean', `${tool.name}.meta.${key}`)
    }
    assert.ok(!(tool.meta.isReadOnly && tool.meta.isDestructive), `${tool.name} meta conflict`)
    assert.equal(tool.parameters[Symbol.for('TypeBox.Kind')], 'Object')
  }
})

test('help lists every reaction as a markdown table without touching the socket', async () => {
  const { tools } = createContext()
  const help = tools.find((tool) => tool.name === 'openpets_help')
  const result = await help.execute({}, {})
  assert.equal(result.isError, undefined)
  const lines = result.content[0].text.split('\n')
  assert.equal(lines[0], '| Reaction | When to use |')
  const table = []
  for (const line of lines) {
    if (!line.startsWith('|')) break
    table.push(line)
  }
  assert.equal(table.length, 13)
  assert.ok(table.some((line) => line.startsWith('| testing |')))
  assert.match(result.content[0].text, /1 to 140 characters/)
})

test('status, react and say speak the documented IPC protocol', async () => {
  const { tools } = createContext()
  const before = requests.length
  const status = await tools.find((tool) => tool.name === 'openpets_status').execute({}, {})
  assert.equal(status.isError, undefined)
  assert.match(status.content[0].text, /OpenPets is connected/)

  const react = await tools.find((tool) => tool.name === 'openpets_react').execute({ reaction: 'testing' }, {})
  assert.equal(react.content[0].text, 'OpenPets reaction set: testing.')

  const say = await tools.find((tool) => tool.name === 'openpets_say').execute({ message: '  Tests pass  ' }, {})
  assert.equal(say.content[0].text, 'OpenPets said: Tests pass')

  const sayWithReaction = await tools
    .find((tool) => tool.name === 'openpets_say')
    .execute({ message: 'All green', reaction: 'success' }, {})
  assert.equal(sayWithReaction.isError, undefined)
  assert.equal(sayWithReaction.content[0].text, 'OpenPets said: All green (reaction success)')

  const seen = requests.slice(before)
  assert.deepEqual(
    seen.map((request) => request.method),
    ['status', 'pet.react', 'pet.say', 'pet.say'],
  )
  for (const request of seen) {
    assert.equal(request.version, 1)
    assert.equal(request.token, 'test-token-0123456789')
    assert.equal(typeof request.id, 'string')
  }
  assert.deepEqual(seen[1].params, { reaction: 'testing' })
  assert.deepEqual(seen[2].params, { message: 'Tests pass' })
  assert.deepEqual(seen[3].params, { message: 'All green', reaction: 'success' })
})

test('rejects unknown reactions and unsafe speech before sending', async () => {
  const { tools } = createContext()
  const before = requests.length
  const badReaction = await tools.find((tool) => tool.name === 'openpets_react').execute({ reaction: 'dancing' }, {})
  assert.equal(badReaction.isError, true)
  assert.match(badReaction.content[0].text, /openpets_help/)

  const badSayReaction = await tools
    .find((tool) => tool.name === 'openpets_say')
    .execute({ message: 'Hello', reaction: 'dancing' }, {})
  assert.equal(badSayReaction.isError, true)
  assert.match(badSayReaction.content[0].text, /openpets_help/)

  for (const message of ['', 'line one\nline two', 'x'.repeat(141), '-----BEGIN PRIVATE KEY-----']) {
    const result = await tools.find((tool) => tool.name === 'openpets_say').execute({ message }, {})
    assert.equal(result.isError, true, message)
    assert.ok(result.content[0].text.length > 0)
  }
  assert.equal(requests.length, before)
})

test('automatic hooks map activity to reactions without blocking', async () => {
  const { hooks } = createContext()
  const before = requests.length
  assert.equal(hooks.get('session_start')({ reason: 'new' }), undefined)
  assert.deepEqual(hooks.get('tool_call')({ name: 'bash', args: { command: 'pnpm test --silent' } }), { allow: true })
  assert.deepEqual(hooks.get('tool_call')({ name: 'apply_patch', args: {} }), { allow: true })
  assert.deepEqual(hooks.get('tool_call')({ name: 'openpets_react', args: {} }), { allow: true })
  assert.deepEqual(hooks.get('tool_result')({ name: 'bash', result: { isError: false } }), {})
  await waitFor(() => requests.length >= before + 3, 'automatic reactions')
  const reactions = requests.slice(before).map((request) => request.params.reaction)
  assert.deepEqual(reactions, ['waving', 'testing', 'editing'])
})

test('a failed tool sets error reaction with rate-limited speech', async () => {
  const { hooks } = createContext()
  const before = requests.length
  assert.deepEqual(hooks.get('tool_result')({ name: 'bash', result: { isError: true } }), {})
  await waitFor(() => requests.length >= before + 1, 'error speech')
  const [request] = requests.slice(before)
  assert.equal(request.method, 'pet.say')
  assert.equal(request.params.reaction, 'error')
  assert.ok(['Something failed', 'Needs another look', 'Hit a snag', 'Not quite there'].includes(request.params.message))
})

test('a completed turn is suppressed right after an error', async () => {
  const { hooks } = createContext()
  const before = requests.length
  hooks.get('tool_result')({ name: 'bash', result: { isError: true } })
  await waitFor(() => requests.length >= before + 1, 'error reaction')
  hooks.get('turn_end')({ reason: 'completed' })
  hooks.get('shutdown')({})
  await waitFor(() => requests.length >= before + 2, 'idle reaction')
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.deepEqual(
    requests.slice(before).map((request) => request.params.reaction),
    ['error', 'idle'],
  )
})

test('an unavailable desktop app returns readable text instead of throwing', async () => {
  const { tools, hooks } = createContext()
  unlinkSync(discoveryPath)
  try {
    const status = await tools.find((tool) => tool.name === 'openpets_status').execute({}, {})
    assert.equal(status.isError, true)
    assert.match(status.content[0].text, /OpenPets is not connected: the desktop app is not running/)
    assert.ok(!status.content[0].text.includes(directory))

    const say = await tools.find((tool) => tool.name === 'openpets_say').execute({ message: 'Hello' }, {})
    assert.equal(say.isError, true)
    assert.match(say.content[0].text, /OpenPets speech failed/)

    assert.equal(hooks.get('session_start')({ reason: 'new' }), undefined)
    await new Promise((resolve) => setTimeout(resolve, 60))
  } finally {
    writeDiscovery(socketPath)
  }
})

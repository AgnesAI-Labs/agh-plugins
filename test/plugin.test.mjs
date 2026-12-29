import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { main } from '../index.mjs'

const b64url = (buffer) => Buffer.from(buffer).toString('base64url')

function fakeContext() {
  const tools = new Map()
  const skills = []
  const slots = new Map()
  const values = new Map()
  const ctx = {
    store: { get: (key) => values.get(key), set: (key, value) => values.set(key, value), transaction: (fn) => fn() },
    tools: { register: (tool) => tools.set(tool.name, tool) },
    skills: { register: (skill) => skills.push(skill) },
    slots: { register: (slot, fill) => slots.set(slot, fill) },
  }
  return { ctx, tools, skills, slots }
}

const parse = (result) => JSON.parse(result.content[0].text)

function keyMaterial() {
  const device = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spki = b64url(device.publicKey.export({ format: 'der', type: 'spki' }))
  return { spki, sign: (nonce) => b64url(crypto.sign('sha256', Buffer.from(nonce, 'base64url'), { key: device.privateKey, dsaEncoding: 'ieee-p1363' })) }
}

test('the plugin registers eight tools, the bundled skill and the settings slot payload', () => {
  const { ctx, tools, skills, slots } = fakeContext()
  main.apply(ctx)
  assert.deepEqual([...tools.keys()].sort(), [
    'remote_bridge_devices',
    'remote_bridge_pair_complete',
    'remote_bridge_pair_start',
    'remote_bridge_protocol',
    'remote_bridge_revoke',
    'remote_bridge_serve',
    'remote_bridge_status',
    'ui_present',
  ])
  for (const tool of tools.values()) {
    for (const key of ['isReadOnly', 'isDestructive', 'isConcurrencySafe', 'isOpenWorld']) {
      assert.equal(typeof tool.meta[key], 'boolean', `${tool.name}.${key}`)
    }
    assert.ok(!(tool.meta.isReadOnly && tool.meta.isDestructive), `${tool.name} meta`)
  }
  assert.equal(skills.length, 1)
  assert.equal(slots.size, 0)
  assert.equal(skills[0].name, 'remote-bridge-protocol')
  assert.ok(skills[0].body.includes('remote_bridge_pair_start'))
})

test('status and the protocol directory report served versus unavailable surfaces honestly', async () => {
  const { ctx, tools } = fakeContext()
  main.apply(ctx)
  const status = parse(await tools.get('remote_bridge_status').execute({}))
  assert.equal(status.protocol.version, 1)
  assert.equal(status.protocol.minor, 23)
  assert.equal(status.protocol.path, '/ios/v1')
  assert.equal(status.protocol.methods, 82)
  assert.equal(status.protocol.capabilities, 3)
  assert.equal(status.protocol.protocolCapabilities, 39)
  assert.equal(status.ingress.listening, false)
  assert.equal(status.pairing.beginResponse.join(','), 'nonce,expiresAt')
  assert.equal(status.aead.onWire, true)
  assert.equal(status.integrations.approvals.state, 'unavailable')
  assert.equal(status.integrations.sessionRpc.state, 'unavailable')
  const protocol = parse(await tools.get('remote_bridge_protocol').execute({}))
  assert.equal(protocol.methods.length, 82)
  assert.equal(protocol.servedMethods.length, 8)
  assert.equal(protocol.unavailableMethods.length, 74)
  assert.deepEqual(protocol.capabilities.slice().sort(), ['host.ops.v1', 'ui.list.v1', 'ui.v1'])
  assert.equal(protocol.protocolCapabilities.length, 39)
  assert.equal(protocol.maxFrameBytes, 10485760)
})

test('the pair_complete schema and executor agree on the token field', () => {
  const { ctx, tools } = fakeContext()
  main.apply(ctx)
  const parameters = tools.get('remote_bridge_pair_complete').parameters
  assert.deepEqual([...parameters.required].sort(), ['devicePubKey', 'signature', 'token'])
  assert.ok(Object.keys(parameters.properties).includes('token'))
  assert.equal(parameters.additionalProperties, false)
})

test('pairing mints a nonce, enrolls the SPKI key once and revokes the device', async () => {
  const { ctx, tools } = fakeContext()
  main.apply(ctx)
  const started = parse(await tools.get('remote_bridge_pair_start').execute({ label: 'phone' }))
  assert.equal(started.singleUse, true)
  assert.equal(started.ttlMs, 30000)
  assert.equal(typeof started.token, 'string')
  assert.equal(typeof started.nonce, 'string')

  const keys = keyMaterial()
  const refused = await tools.get('remote_bridge_pair_complete').execute({ token: started.token, devicePubKey: keys.spki, signature: 'AA' })
  assert.equal(refused.isError, true)
  assert.match(refused.content[0].text, /pairing refused/)

  const replay = await tools.get('remote_bridge_pair_complete').execute({ token: started.token, devicePubKey: keys.spki, signature: keys.sign(started.nonce) })
  assert.equal(replay.isError, true)
  assert.match(replay.content[0].text, /pairing-token-invalid/)

  const fresh = parse(await tools.get('remote_bridge_pair_start').execute({}))
  const completed = parse(await tools.get('remote_bridge_pair_complete').execute({ token: fresh.token, devicePubKey: keys.spki, signature: keys.sign(fresh.nonce), label: 'tablet' }))
  assert.equal(completed.paired, true)
  assert.match(completed.device.deviceId, /^dev_/)
  assert.equal(typeof completed.deviceToken, 'string')

  const listed = parse(await tools.get('remote_bridge_devices').execute({}))
  assert.equal(listed.active, 1)
  assert.equal(listed.devices[0].deviceId, completed.device.deviceId)

  const revoked = parse(await tools.get('remote_bridge_revoke').execute({ deviceId: completed.device.deviceId }))
  assert.equal(revoked.revoked, true)
  assert.equal(parse(await tools.get('remote_bridge_devices').execute({})).active, 0)
  const missing = await tools.get('remote_bridge_revoke').execute({ deviceId: 'nope' })
  assert.equal(missing.isError, true)
  assert.match(missing.content[0].text, /device-not-found/)
})

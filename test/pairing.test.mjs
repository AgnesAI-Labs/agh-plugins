import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { createPairingService, mintDeviceToken, verifyDeviceProof, fingerprintOfSpki, isP256Spki } from '../lib/pairing.mjs'
import { DeviceRoster, MAX_DEVICES } from '../lib/roster.mjs'

const b64url = (buffer) => Buffer.from(buffer).toString('base64url')

function keyMaterial() {
  const device = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spki = b64url(device.publicKey.export({ format: 'der', type: 'spki' }))
  return { device, spki }
}

function prove({ device, spki }, nonce) {
  const signature = crypto.sign('sha256', Buffer.from(nonce, 'base64url'), { key: device.privateKey, dsaEncoding: 'ieee-p1363' })
  return { devicePubKey: spki, signature: b64url(signature) }
}

test('a pairing nonce is single use, expires after 30 s and proves over its bytes', () => {
  let clock = 1000
  const pairing = createPairingService({ now: () => clock })
  const issued = pairing.issueNonce()
  assert.equal(issued.expiresAt - issued.issuedAt, 30000)
  assert.equal(pairing.pendingCount, 1)

  const keys = keyMaterial()
  assert.equal(verifyDeviceProof({ ...prove(keys, issued.value), nonce: issued.value }).ok, true)
  assert.equal(pairing.consumeNonce(issued.value), true)
  assert.equal(pairing.consumeNonce(issued.value), false)

  const second = pairing.issueNonce()
  clock += 30001
  assert.equal(pairing.consumeNonce(second.value), false)
})

test('a proof over another nonce, another key or a non-SPKI key is refused', () => {
  const pairing = createPairingService()
  const issued = pairing.issueNonce()
  const keys = keyMaterial()
  assert.equal(verifyDeviceProof({ ...prove(keys, issued.value), nonce: pairing.issueNonce().value }).code, 'nonce-invalid')
  const other = pairing.issueNonce()
  assert.equal(verifyDeviceProof({ ...prove(keys, other.value), nonce: issued.value }).code, 'nonce-invalid')
  assert.equal(verifyDeviceProof({ devicePubKey: 'not-a-key', signature: 'AA', nonce: issued.value }).code, 'invalid-args')
  assert.equal(isP256Spki(keys.spki), true)
  assert.equal(fingerprintOfSpki(keys.spki).length, 64)
})

test('the roster enrolls a SPKI key, rotates on re-pairing and revokes immediately', () => {
  const values = new Map()
  const store = {
    get: (key) => values.get(key),
    set: (key, value) => values.set(key, value),
    transaction: (fn) => fn(),
  }
  const roster = new DeviceRoster({ store, now: () => 42 })
  const keys = keyMaterial()
  const first = roster.enroll(keys.spki, ' iPhone 15 ')
  assert.match(first.deviceId, /^dev_/)
  assert.equal(roster.authenticate(first.deviceToken).deviceId, first.deviceId)
  const stored = values.get('remote-bridge/devices')
  assert.equal(stored.devices[0].tokenHash.length, 64)
  assert.ok(!JSON.stringify(stored).includes(first.deviceToken))

  const second = roster.enroll(keys.spki, 'again')
  assert.equal(second.deviceId, first.deviceId)
  assert.equal(roster.authenticate(first.deviceToken), null)
  assert.equal(roster.authenticate(second.deviceToken).deviceId, first.deviceId)
  assert.equal(roster.list().length, 1)

  const revoked = roster.revoke(first.deviceId)
  assert.equal(revoked.revokedAt, 42)
  assert.equal(roster.authenticate(second.deviceToken), null)
  assert.equal(roster.activeCount, 0)
  assert.equal(roster.revoke(first.deviceId).alreadyRevoked, true)
  assert.throws(() => roster.revoke('missing'), (error) => error.code === 'device-not-found')
})

test('a host without a store keeps a volatile roster and refuses non-P256 keys', () => {
  const roster = new DeviceRoster({ store: null })
  assert.equal(roster.durable, false)
  assert.equal(roster.enroll('not-a-key'), undefined)
  const keys = keyMaterial()
  const enrolled = roster.enroll(keys.spki)
  assert.equal(roster.authenticate(enrolled.deviceToken).deviceId, enrolled.deviceId)
  assert.equal(roster.list()[0].active, true)
  assert.equal(MAX_DEVICES, 64)
  assert.equal(mintDeviceToken().tokenHash.length, 64)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  AeadError,
  ReplayWindow,
  acceptHandshake,
  createSession,
  initiateHandshake,
  verifyInitiatorConfirm,
} from '../lib/aead.mjs'

const b64url = (buffer) => Buffer.from(buffer).toString('base64url')

function pair() {
  const client = crypto.createECDH('prime256v1')
  client.generateKeys()
  const host = crypto.createECDH('prime256v1')
  const initiatorNonce = crypto.randomBytes(32)
  const accepted = acceptHandshake({
    initiatorEpk: b64url(client.getPublicKey()),
    initiatorNonce: b64url(initiatorNonce),
    hostEcdh: host,
  })
  const confirmed = initiateHandshake({
    hostEpk: accepted.accept.epk,
    hostNonce: accepted.accept.n,
    hostConfirm: accepted.accept.cr,
    initiatorEcdh: client,
    initiatorNonce,
  })
  assert.ok(verifyInitiatorConfirm(accepted.keys, accepted.transcript, confirmed.confirm.ci))
  return { host: createSession({ ...accepted, role: 'host' }), client: createSession({ ...confirmed, role: 'initiator' }) }
}

test('both halves derive the same per-direction keys and exchange sealed frames', () => {
  const { host, client } = pair()
  const sealed = client.send.seal('{"t":"req","id":1,"m":"hello","p":{}}')
  assert.equal(JSON.parse(sealed).t, 'aead')
  assert.equal(host.receive.open(sealed), '{"t":"req","id":1,"m":"hello","p":{}}')
  const answer = host.send.seal('{"t":"res","id":1,"ok":true,"r":{}}')
  assert.equal(client.receive.open(answer), '{"t":"res","id":1,"ok":true,"r":{}}')
})

test('a replayed counter is dropped without closing the session', () => {
  const { host, client } = pair()
  const sealed = client.send.seal('one')
  assert.equal(host.receive.open(sealed), 'one')
  assert.throws(() => host.receive.open(sealed), (error) => error instanceof AeadError && error.code === 'replayed')
  assert.equal(host.receive.open(client.send.seal('two')), 'two')
})

test('a tampered envelope and a wrong confirmation tag are refused', () => {
  const { host, client } = pair()
  const sealed = JSON.parse(client.send.seal('payload'))
  const bytes = Buffer.from(sealed.d, 'base64url')
  bytes[bytes.length - 1] ^= 0xff
  assert.throws(
    () => host.receive.open(JSON.stringify({ t: 'aead', d: b64url(bytes) })),
    (error) => error instanceof AeadError && error.code === 'tampered',
  )
  const otherClient = crypto.createECDH('prime256v1')
  otherClient.generateKeys()
  const hostSide = acceptHandshake({ initiatorEpk: b64url(otherClient.getPublicKey()), initiatorNonce: b64url(crypto.randomBytes(32)) })
  assert.throws(
    () => initiateHandshake({ hostEpk: hostSide.accept.epk, hostNonce: hostSide.accept.n, hostConfirm: hostSide.accept.cr, initiatorNonce: crypto.randomBytes(32) }),
    (error) => error instanceof AeadError && error.code === 'handshake-failed',
  )
})

test('the replay window forgets counters older than 1024 and keeps fresh ones', () => {
  const window = new ReplayWindow()
  window.accept(1)
  assert.throws(() => window.check(1), (error) => error.code === 'replayed')
  window.accept(1025)
  assert.throws(() => window.check(1), (error) => error.code === 'stale')
  assert.doesNotThrow(() => window.check(1026))
})

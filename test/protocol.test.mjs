import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_FRAME_BYTES,
  WS_PATH,
  FrameError,
  createEventSequencer,
  decodeFrame,
  encodeErrorResponse,
  encodeEvent,
  encodePing,
  encodeRequest,
  encodeResponse,
  helloFrame,
  isMethodKnown,
  isMethodUnpaired,
} from '../lib/frames.mjs'

test('a request, a response and an event round-trip as one JSON object each', () => {
  assert.equal(decodeFrame(encodeRequest({ id: 1, method: 'hello', params: { proto: 1 } })).kind, 'request')
  assert.deepEqual(decodeFrame(encodeResponse({ id: 2, result: { ok: true } })), {
    kind: 'response',
    id: 2,
    ok: true,
    result: { ok: true },
  })
  assert.deepEqual(decodeFrame(encodeEvent({ seq: 3, method: 'session.delta', payload: { a: 1 } })), {
    kind: 'event',
    seq: 3,
    method: 'session.delta',
    payload: { a: 1 },
  })
  assert.equal(decodeFrame(encodePing(5)).kind, 'ping')
  const error = decodeFrame(encodeErrorResponse({ id: 4, code: 'not-found', msg: 'gone' }))
  assert.deepEqual(error.error, { code: 'not-found', msg: 'gone' })
})

test('frame decoding refuses oversized, non-JSON and malformed frames', () => {
  const big = JSON.stringify({ t: 'req', id: 1, m: 'hello', p: { pad: 'x'.repeat(MAX_FRAME_BYTES) } })
  assert.throws(() => decodeFrame(big), (error) => error instanceof FrameError && error.code === 'frame-too-large')
  assert.throws(() => decodeFrame('not json'), (error) => error.code === 'frame-not-json')
  assert.throws(() => decodeFrame('[]'), (error) => error.code === 'frame-invalid')
  assert.throws(() => decodeFrame('{"t":"req","id":-1,"m":"hello"}'), (error) => error.code === 'frame-invalid')
  assert.throws(() => decodeFrame('{"t":"ev","seq":0,"m":"x"}'), (error) => error.code === 'frame-invalid')
  assert.throws(() => decodeFrame('{"t":"nope"}'), (error) => error.code === 'frame-invalid')
})

test('seq counts the events one connection received from 1', () => {
  const seq = createEventSequencer()
  assert.equal(seq.next(), 1)
  assert.equal(seq.next(), 2)
  assert.equal(seq.last, 2)
  assert.equal(decodeFrame(encodeEvent({ seq: seq.next(), method: 'x', payload: {} })).seq, 3)
})

test('the protocol directory keeps the published path, limits and method sets', () => {
  assert.equal(WS_PATH, '/ios/v1')
  assert.equal(MAX_FRAME_BYTES, 10485760)
  assert.ok(isMethodKnown('session.prompt'))
  assert.ok(!isMethodKnown('session.nope'))
  assert.ok(isMethodUnpaired('pair.begin'))
  assert.ok(!isMethodUnpaired('session.list'))
  const hello = helloFrame()
  assert.equal(hello.proto, 1)
  assert.equal(hello.minor, 23)
  assert.equal(hello.server, 'agh-remote-bridge')
  assert.ok(hello.capabilities.includes('ui.v1'))
  assert.ok(!hello.capabilities.includes('invented.v1'))
  assert.deepEqual(helloFrame({ capabilities: ['ui.v1', 'invented.v1'] }).extensions, ['invented.v1'])
})

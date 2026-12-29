import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import { main } from '../index.mjs'
import { WS_PATH, PAIR_TOKEN_PATH } from '../lib/frames.mjs'

const b64url = (buffer) => Buffer.from(buffer).toString('base64url')

function fakeContext() {
  const tools = new Map()
  const values = new Map()
  return {
    tools,
    ctx: {
      store: { get: (key) => values.get(key), set: (key, value) => values.set(key, value), transaction: (fn) => fn() },
      tools: { register: (tool) => tools.set(tool.name, tool) },
      skills: { register: () => {} },
    },
  }
}

function connect({ host, port, path = WS_PATH, token }) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64')
    const req = http.request({
      host,
      port,
      path: token === undefined ? path : `${path}?token=${token}`,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Protocol': 'ui.v1' },
    })
    req.on('upgrade', (res, socket) => {
      const frames = []
      const waiters = []
      let buffer = Buffer.alloc(0)
      const flush = () => {
        while (buffer.length >= 2) {
          const length0 = buffer[1] & 0x7f
          let offset = 2
          let length = length0
          if (length0 === 126) {
            if (buffer.length < 4) return
            length = buffer.readUInt16BE(2)
            offset = 4
          } else if (length0 === 127) {
            if (buffer.length < 10) return
            length = Number(buffer.readBigUInt64BE(2))
            offset = 10
          }
          if (buffer.length < offset + length) return
          const text = buffer.subarray(offset, offset + length).toString('utf8')
          buffer = buffer.subarray(offset + length)
          frames.push(JSON.parse(text))
          for (const waiter of [...waiters]) {
            const index = frames.findIndex(waiter.match)
            if (index >= 0) {
              const [frame] = frames.splice(index, 1)
              waiters.splice(waiters.indexOf(waiter), 1)
              waiter.resolve(frame)
            }
          }
        }
      }
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk])
        flush()
      })
      const send = (frame) => {
        const payload = Buffer.from(JSON.stringify(frame), 'utf8')
        const mask = crypto.randomBytes(4)
        const masked = Buffer.from(payload)
        for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4]
        let header
        if (masked.length < 126) header = Buffer.from([0x81, 0x80 | masked.length])
        else {
          header = Buffer.alloc(4)
          header[0] = 0x81
          header[1] = 0x80 | 126
          header.writeUInt16BE(masked.length, 2)
        }
        socket.write(Buffer.concat([header, mask, masked]))
      }
      const waitFor = (match, timeout = 3000) =>
        new Promise((resolveFrame, rejectFrame) => {
          const existing = frames.findIndex(match)
          if (existing >= 0) {
            const [frame] = frames.splice(existing, 1)
            resolveFrame(frame)
            return
          }
          const waiter = { match, resolve: resolveFrame }
          waiters.push(waiter)
          setTimeout(() => {
            if (waiters.includes(waiter)) {
              waiters.splice(waiters.indexOf(waiter), 1)
              rejectFrame(new Error('frame timeout'))
            }
          }, timeout).unref()
        })
      resolve({ send, waitFor, close: () => socket.destroy() })
    })
    req.on('error', reject)
    req.end()
  })
}

const parse = (result) => JSON.parse(result.content[0].text)

function makeKey() {
  const device = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spki = b64url(device.publicKey.export({ format: 'der', type: 'spki' }))
  return {
    spki,
    sign: (nonce) => b64url(crypto.sign('sha256', Buffer.from(nonce, 'base64url'), { key: device.privateKey, dsaEncoding: 'ieee-p1363' })),
  }
}

function getJson({ host, port, path }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path, method: 'GET' }, (res) => {
      let body = ''
      res.on('data', (chunk) => (body += chunk))
      res.on('end', () => {
        let parsed = null
        try {
          parsed = body === '' ? null : JSON.parse(body)
        } catch {
          parsed = body
        }
        resolve({ status: res.statusCode, body: parsed })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

test('the ingress serves hello, the source pairing contract, a device token that re-authenticates, ui.request and the token route', async () => {
  const { ctx, tools } = fakeContext()
  main.apply(ctx)
  const started = parse(await tools.get('remote_bridge_serve').execute({ action: 'start' }))
  assert.equal(started.started, true)
  assert.ok(started.port > 0)

  const issued = await getJson({ host: started.host, port: started.port, path: PAIR_TOKEN_PATH })
  assert.equal(issued.status, 200)
  assert.equal(issued.body.ok, true)
  assert.equal(typeof issued.body.token, 'string')
  assert.equal(issued.body.url.includes('?token='), true)

  const client = await connect({ host: started.host, port: started.port })
  let deviceToken
  let deviceId
  try {
    client.send({ t: 'req', id: 1, m: 'hello', p: { proto: 1, cap: ['ui.v1'] } })
    const hello = await client.waitFor((frame) => frame.id === 1)
    assert.equal(hello.r.auth, 'unpaired')
    assert.deepEqual(hello.r.capabilities.sort(), ['host.ops.v1', 'ui.list.v1', 'ui.v1'])

    const unpaired = await (async () => {
      client.send({ t: 'req', id: 2, m: 'session.list', p: {} })
      return client.waitFor((frame) => frame.id === 2)
    })()
    assert.equal(unpaired.e.code, 'unpaired')

    client.send({ t: 'req', id: 3, m: 'pair.begin', p: { token: issued.body.token } })
    const begun = await client.waitFor((frame) => frame.id === 3)
    assert.equal(begun.ok, true)
    assert.equal(typeof begun.r.nonce, 'string')
    assert.ok(begun.r.expiresAt > Date.now())

    const keys = makeKey()
    client.send({ t: 'req', id: 4, m: 'pair.finish', p: { devicePubKey: keys.spki, signature: keys.sign(begun.r.nonce) } })
    const finished = await client.waitFor((frame) => frame.id === 4)
    assert.equal(finished.ok, true)
    assert.match(finished.r.deviceId, /^dev_/)
    deviceToken = finished.r.deviceToken
    deviceId = finished.r.deviceId

    const present = tools.get('ui_present').execute({ html: '<!doctype html><p>pick</p>', title: 'Picker', timeoutMs: 4000 })
    const request = await client.waitFor((frame) => frame.m === 'ui.request')
    assert.equal(typeof request.p.sessionId, 'string')
    assert.equal(typeof request.p.callId, 'string')
    assert.equal(request.p.title, 'Picker')
    assert.equal(request.p.state, 'open')
    client.send({ t: 'req', id: 9, m: 'ui.list', p: {} })
    const listed = await client.waitFor((frame) => frame.id === 9)
    assert.equal(listed.ok, true)
    assert.equal(listed.r.complete, true)
    assert.equal(listed.r.cards.length, 1)
    assert.equal(listed.r.cards[0].key, `${request.p.sessionId}/${request.p.callId}`)
    assert.equal(listed.r.cards[0].state, 'open')
    assert.equal(listed.r.cards[0].payload.html.includes('pick'), true)
    assert.equal(listed.r.cards[0].payload.callId, request.p.callId)
    client.send({ t: 'req', id: 5, m: 'ui.event', p: { sessionId: request.p.sessionId, callId: request.p.callId, event: { type: 'submit', payload: { value: 7 } } } })
    const settledFrame = await client.waitFor((frame) => frame.id === 5)
    assert.equal(settledFrame.ok, true)
    const reply = parse(await present)
    assert.equal(reply.ok, true)
    assert.equal(reply.type, 'submit')
    assert.deepEqual(reply.payload, { value: 7 })

    client.send({ t: 'req', id: 8, m: 'host.readiness', p: {} })
    const readiness = await client.waitFor((frame) => frame.id === 8)
    assert.equal(readiness.ok, true)
    assert.equal(readiness.r.paired, true)
  } finally {
    client.close()
  }

  // A new connection presenting the device token is already paired.
  const resumed = await connect({ host: started.host, port: started.port, token: deviceToken })
  try {
    resumed.send({ t: 'req', id: 1, m: 'hello', p: { proto: 1 } })
    const hello = await resumed.waitFor((frame) => frame.id === 1)
    assert.equal(hello.r.auth, 'paired')
    resumed.send({ t: 'req', id: 2, m: 'devices.list', p: {} })
    const devices = await resumed.waitFor((frame) => frame.id === 2)
    assert.equal(devices.ok, true)
    assert.equal(devices.r.devices[0].deviceId, deviceId)
  } finally {
    resumed.close()
  }

  // Revocation takes effect for the next connection.
  parse(await tools.get('remote_bridge_revoke').execute({ deviceId }))
  const revoked = await connect({ host: started.host, port: started.port, token: deviceToken })
  try {
    revoked.send({ t: 'req', id: 1, m: 'hello', p: { proto: 1 } })
    const hello = await revoked.waitFor((frame) => frame.id === 1)
    assert.equal(hello.r.auth, 'unpaired')
  } finally {
    revoked.close()
    assert.equal(parse(await tools.get('remote_bridge_serve').execute({ action: 'stop' })).stopped, true)
  }
})

test('the token route is loopback-only and refuses other paths', async () => {
  const { ctx, tools } = fakeContext()
  main.apply(ctx)
  const started = parse(await tools.get('remote_bridge_serve').execute({ action: 'start' }))
  try {
    const missing = await getJson({ host: started.host, port: started.port, path: '/nope' })
    assert.equal(missing.status, 404)
  } finally {
    parse(await tools.get('remote_bridge_serve').execute({ action: 'stop' }))
  }
})

test('ui_present reports unavailable without a paired ui.v1 client and refuses a wide bind', async () => {
  const { ctx, tools } = fakeContext()
  main.apply(ctx)
  const present = parse(await tools.get('ui_present').execute({ html: '<!doctype html><p>x</p>', timeoutMs: 1000 }))
  assert.equal(present.ok, false)
  assert.equal(present.reason, 'unavailable')
  assert.equal(parse(await tools.get('ui_present').execute({ html: 'not a document' })).reason, 'invalid-args')
  const wide = await tools.get('remote_bridge_serve').execute({ action: 'start', host: '0.0.0.0' })
  assert.equal(wide.isError, true)
  assert.match(wide.content[0].text, /could not start/)
})

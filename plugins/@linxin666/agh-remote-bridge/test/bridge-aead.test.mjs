import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import { main } from '../index.mjs'
import { WS_PATH } from '../lib/frames.mjs'
import { createSession, initiateHandshake } from '../lib/aead.mjs'

function fakeContext() {
  const tools = new Map()
  const values = new Map()
  return {
    ctx: {
      store: { get: (key) => values.get(key), set: (key, value) => values.set(key, value), transaction: (fn) => fn() },
      tools: { register: (tool) => tools.set(tool.name, tool) },
      skills: { register: () => {} },
    },
    tools,
  }
}

function rawClient({ host, port }) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64')
    const req = http.request({
      host,
      port,
      path: `${WS_PATH}?aead=1`,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' },
    })
    req.on('upgrade', (res, socket) => {
      const waiters = []
      let buffer = Buffer.alloc(0)
      const deliver = (text) => {
        for (const waiter of [...waiters]) {
          waiter.resolve(text)
          waiters.splice(waiters.indexOf(waiter), 1)
        }
      }
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk])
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
          deliver(text)
        }
      })
      const sendText = (text) => {
        const payload = Buffer.from(text, 'utf8')
        const mask = crypto.randomBytes(4)
        const masked = Buffer.from(payload)
        for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4]
        const header = masked.length < 126
          ? Buffer.from([0x81, 0x80 | masked.length])
          : Buffer.from([0x81, 0x80 | 126, masked.length >> 8, masked.length & 0xff])
        socket.write(Buffer.concat([header, mask, masked]))
      }
      const next = (timeout = 3000) =>
        new Promise((resolveText, rejectText) => {
          const waiter = { resolve: resolveText }
          waiters.push(waiter)
          setTimeout(() => {
            if (waiters.includes(waiter)) {
              waiters.splice(waiters.indexOf(waiter), 1)
              rejectText(new Error('frame timeout'))
            }
          }, timeout).unref()
        })
      resolve({ sendText, next, close: () => socket.destroy() })
    })
    req.on('error', reject)
    req.end()
  })
}

test('a connection that negotiates aead=1 exchanges sealed protocol frames only', async () => {
  const { ctx, tools } = fakeContext()
  main.apply(ctx)
  const started = JSON.parse((await tools.get('remote_bridge_serve').execute({ action: 'start' })).content[0].text)
  const client = await rawClient({ host: started.host, port: started.port })
  try {
    const initiatorEcdh = crypto.createECDH('prime256v1')
    initiatorEcdh.generateKeys()
    const initiatorNonce = crypto.randomBytes(32)
    const b64 = (buffer) => Buffer.from(buffer).toString('base64url')
    client.sendText(JSON.stringify({ t: 'aead.hi', v: 1, epk: b64(initiatorEcdh.getPublicKey()), n: b64(initiatorNonce) }))
    const accept = JSON.parse(await client.next())
    assert.equal(accept.t, 'aead.accept')
    const confirmed = initiateHandshake({
      hostEpk: accept.epk,
      hostNonce: accept.n,
      hostConfirm: accept.cr,
      initiatorEcdh,
      initiatorNonce,
    })
    client.sendText(JSON.stringify(confirmed.confirm))
    const session = createSession({ keys: confirmed.keys, transcript: confirmed.transcript, role: 'initiator' })

    client.sendText(session.send.seal(JSON.stringify({ t: 'req', id: 1, m: 'hello', p: { proto: 1 } })))
    const sealed = await client.next()
    assert.equal(JSON.parse(sealed).t, 'aead')
    const hello = JSON.parse(session.receive.open(sealed))
    assert.equal(hello.id, 1)
    assert.equal(hello.ok, true)
    assert.equal(hello.r.auth, 'unpaired')

    client.sendText(session.send.seal(JSON.stringify({ t: 'req', id: 2, m: 'pair.begin', p: {} })))
    const sealedBegin = JSON.parse(session.receive.open(await client.next()))
    assert.equal(sealedBegin.ok, false)
    assert.equal(sealedBegin.e.code, 'invalid-args')
  } finally {
    client.close()
    const stopped = JSON.parse((await tools.get('remote_bridge_serve').execute({ action: 'stop' })).content[0].text)
    assert.equal(stopped.stopped, true)
  }
})

// Remote bridge ingress: one exact /ios/v1 WebSocket route on a loopback-only
// listener, protocol v1 request dispatch, pairing over the one-shot token and
// the ui.request/ui.event card channel the ui_present tool waits on.

import crypto from 'node:crypto'
import http from 'node:http'
import { DeviceRoster, RosterError } from './roster.mjs'
import { PairingError, base64UrlDecode, createPairingService, verifyDeviceProof } from './pairing.mjs'
import { KNOWN_METHODS, MAX_FRAME_BYTES, PAIR_TOKEN_PATH, UNPAIRED_METHODS, WS_PATH, helloFrame, decodeFrame, encodeErrorResponse, encodeEvent, encodeResponse } from './frames.mjs'
import { isWebSocketUpgrade, readSecWebSocketKey, refuseUpgrade, serveUpgrade } from './ws.mjs'
import { AeadError, acceptHandshake, createSession, verifyInitiatorConfirm } from './aead.mjs'

export const UI_HTML_MAX_BYTES = 262144
export const UI_PAYLOAD_MAX_BYTES = 8192
export const UI_HEIGHT_MIN = 120
export const UI_HEIGHT_MAX = 4096
export const UI_DEFAULT_TIMEOUT_MS = 300000
export const HOST_SURFACE_UNAVAILABLE = 'host-surface-unavailable'

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

export class RemoteBridge {
  constructor({ store = null, now = Date.now, log = () => {}, defaultHost = '127.0.0.1' } = {}) {
    this.roster = new DeviceRoster({ store, now })
    this.pairing = createPairingService({ now })
    this.now = now
    this.log = log
    this.defaultHost = defaultHost
    this.server = null
    this.address = null
    this.connections = new Set()
    this.cards = new Map()
    this.waiters = new Map()
    this.startedAt = null
  }

  get listening() {
    return this.server !== null && this.address !== null
  }

  get state() {
    return {
      listening: this.listening,
      host: this.address?.host ?? null,
      port: this.address?.port ?? null,
      path: WS_PATH,
      wsUrl: this.address === null ? null : `ws://${this.address.host}:${this.address.port}${WS_PATH}`,
      connections: this.connections.size,
      pairedConnections: [...this.connections].filter((connection) => connection.deviceId !== undefined).length,
      declaredCapabilities: [...new Set([...this.connections].flatMap((connection) => [...connection.declares]))].sort(),
      pendingCards: this.cards.size,
      startedAt: this.startedAt,
      rosterStorage: this.roster.durable ? 'host-store' : 'memory-only',
      maxFrameBytes: MAX_FRAME_BYTES,
    }
  }

  async start({ host = this.defaultHost, port = 0 } = {}) {
    if (this.listening) return { ...this.address, reused: true }
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('port must be an integer between 0 and 65535')
    if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
      throw new Error('the ingress binds loopback only; publish it through a relay or tunnel instead')
    }
    const server = http.createServer((req, res) => this.#onRequest(req, res))
    server.on('upgrade', (req, socket, head) => this.#onUpgrade(req, socket, head))
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => {
        server.off('error', reject)
        resolve()
      })
    })
    this.server = server
    const address = server.address()
    this.address = { host: typeof address === 'string' ? host : address.address, port: typeof address === 'string' ? 0 : address.port }
    this.startedAt = this.now()
    this.log(`ingress listening on ${this.address.host}:${this.address.port}${WS_PATH}`)
    return this.address
  }

  async stop() {
    if (this.server === null) return { stopped: false }
    for (const connection of [...this.connections]) connection.socket.close(1001, 'server-shutdown')
    this.connections.clear()
    for (const waiter of this.waiters.values()) waiter.settle({ ok: false, reason: 'cancelled' })
    this.waiters.clear()
    this.cards.clear()
    const server = this.server
    this.server = null
    this.address = null
    await new Promise((resolve) => server.close(() => resolve()))
    return { stopped: true }
  }

  // Loopback-only bootstrap route: the phone scans this token into the socket
  // dial or presents it as a bearer token later.
  #onRequest(req, res) {
    let url
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: 'bad-request' }))
      return
    }
    if (url.pathname !== PAIR_TOKEN_PATH) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found\n')
      return
    }
    const remote = req.socket.remoteAddress ?? ''
    const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
    const hostName = String(req.headers.host ?? '').split(':')[0]
    const hostIsLoopback = hostName === '' || hostName === '127.0.0.1' || hostName === '::1' || hostName === 'localhost' || hostName === '[::1]'
    const writeJson = (status, body) => {
      const text = JSON.stringify(body)
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(text),
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      })
      res.end(text)
    }
    if (!loopback || !hostIsLoopback) {
      writeJson(403, { ok: false, error: 'forbidden', reason: 'the bootstrap route is loopback-only' })
      return
    }
    if ((req.method ?? 'GET') !== 'GET') {
      res.writeHead(405, { allow: 'GET' })
      res.end()
      return
    }
    const ticket = this.pairing.issueToken()
    const port = this.address?.port ?? 0
    writeJson(200, {
      ok: true,
      token: ticket.value,
      expiresAt: ticket.expiresAt,
      ttlMs: ticket.expiresAt - ticket.issuedAt,
      singleUse: true,
      url: `ws://127.0.0.1:${port}${WS_PATH}?token=${ticket.value}`,
      wsPath: WS_PATH,
    })
  }

  #tokenOf(req, url) {
    const header = req.headers.authorization
    if (typeof header === 'string') {
      const match = /^Bearer\s+(.+)$/i.exec(header.trim())
      const value = match?.[1]?.trim()
      if (value !== undefined && value !== '') return value
    }
    const query = url?.searchParams.get('token')
    return query === null || query === undefined || query === '' ? undefined : query
  }

  #onUpgrade(req, socket, head) {
    let url
    try {
      url = new URL(req.url ?? '/', 'http://localhost')
    } catch {
      refuseUpgrade(socket, 400, 'Bad Request')
      return
    }
    if (url.pathname !== WS_PATH) {
      refuseUpgrade(socket, 404, 'Not Found')
      return
    }
    if (!isWebSocketUpgrade(req) || readSecWebSocketKey(req) === undefined) {
      refuseUpgrade(socket, 400, 'Bad Request')
      return
    }
    const declared = String(req.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part !== '')
    const presented = this.#tokenOf(req, url)
    const device = presented === undefined ? null : this.roster.authenticate(presented)
    if (device !== null) this.roster.touch(device.deviceId)
    const connection = {
      id: crypto.randomUUID(),
      deviceId: device === null ? undefined : device.deviceId,
      declares: new Set(declared),
      requireAead: url.searchParams.get('aead') === '1',
      session: null,
      handshake: null,
      pending: null,
      seq: 0,
      socket: null,
    }
    connection.socket = serveUpgrade({
      req,
      socket,
      head,
      maxFrameBytes: MAX_FRAME_BYTES,
      log: this.log,
      onText: (text) => this.#onText(connection, text),
      onClose: () => {
        this.connections.delete(connection)
      },
    })
    if (connection.socket === null) return
    this.connections.add(connection)
  }

  #send(connection, text) {
    try {
      connection.socket?.send(this.#outbound(connection, text))
    } catch (error) {
      connection.socket?.close(1008, 'aead-required')
    }
  }

  #event(connection, topic, payload) {
    connection.seq += 1
    this.#send(connection, encodeEvent({ seq: connection.seq, method: topic, payload }))
  }

  #reply(connection, id, result) {
    this.#send(connection, encodeResponse({ id, result }))
  }

  #fail(connection, id, code, msg) {
    this.#send(connection, encodeErrorResponse({ id, code, msg }))
  }

  #onText(connection, rawText) {
    let text = rawText
    let outer
    try {
      outer = JSON.parse(rawText)
    } catch {
      this.#fail(connection, 0, 'frame-invalid', 'frame is not one JSON object')
      return
    }
    if (outer?.t === 'aead.hi') {
      try {
        const accepted = acceptHandshake({ initiatorEpk: outer.epk, initiatorNonce: outer.n })
        connection.handshake = accepted
        this.#send(connection, JSON.stringify(accepted.accept))
      } catch (error) {
        this.#send(connection, JSON.stringify({ t: 'aead.refused', code: 'handshake-failed' }))
        connection.socket.close(1008, 'aead-required')
      }
      return
    }
    if (outer?.t === 'aead.confirm') {
      const handshake = connection.handshake
      if (handshake === null) {
        connection.socket.close(1008, 'aead-required')
        return
      }
      if (!verifyInitiatorConfirm(handshake.keys, handshake.transcript, outer.ci)) {
        this.#send(connection, JSON.stringify({ t: 'aead.refused', code: 'handshake-failed' }))
        connection.socket.close(1008, 'aead-required')
        return
      }
      connection.session = createSession({ keys: handshake.keys, transcript: handshake.transcript, role: 'host' })
      connection.handshake = null
      return
    }
    if (outer?.t === 'aead') {
      if (connection.session === null) {
        connection.socket.close(1008, 'aead-required')
        return
      }
      try {
        text = connection.session.receive.open(rawText)
      } catch (error) {
        if (error instanceof AeadError && (error.code === 'replayed' || error.code === 'stale')) return
        connection.socket.close(1008, 'aead-required')
        return
      }
    } else if (connection.requireAead) {
      connection.socket.close(1008, 'aead-required')
      return
    }
    let frame
    try {
      frame = decodeFrame(text)
    } catch (error) {
      this.#fail(connection, 0, 'frame-invalid', error instanceof Error ? error.message : 'invalid frame')
      return
    }
    if (frame.kind === 'ping') {
      this.#send(connection, JSON.stringify({ t: 'pong', ts: frame.ts }))
      return
    }
    if (frame.kind === 'pong') return
    if (frame.kind !== 'request') {
      this.#fail(connection, 0, 'frame-invalid', 'clients send requests, not responses or events')
      return
    }
    this.#dispatch(connection, frame).catch((error) => {
      this.#fail(connection, frame.id, 'internal-error', error instanceof Error ? error.message : String(error))
    })
  }

  #outbound(connection, text) {
    return connection.session === null ? text : connection.session.send.seal(text)
  }

  async #dispatch(connection, { id, method, params }) {
    if (!KNOWN_METHODS.includes(method)) {
      this.#fail(connection, id, 'method-not-found', `unknown method ${method}`)
      return
    }
    if (!UNPAIRED_METHODS.includes(method) && connection.deviceId === undefined) {
      this.#fail(connection, id, 'unpaired', 'this connection has not completed pairing')
      return
    }
    if (method === 'hello') {
      const declared = Array.isArray(params.cap) ? params.cap.filter((entry) => typeof entry === 'string') : []
      for (const entry of declared) connection.declares.add(entry)
      this.#reply(connection, id, helloFrame({ capabilities: declared, auth: connection.deviceId === undefined ? 'unpaired' : 'paired' }))
      return
    }
    if (method === 'pair.begin') {
      if (typeof params.token !== 'string' || params.token === '') {
        this.#fail(connection, id, 'invalid-args', 'pair.begin requires the one-shot bootstrap token')
        return
      }
      const ticket = this.pairing.consumeBootstrap(params.token)
      if (ticket === undefined) {
        this.#fail(connection, id, 'pairing-token-invalid', 'the bootstrap token is expired or already used')
        return
      }
      connection.pending = { nonce: ticket.nonce, expiresAt: ticket.expiresAt }
      this.#reply(connection, id, { nonce: ticket.nonce, expiresAt: ticket.expiresAt })
      return
    }
    if (method === 'pair.finish') {
      if (connection.pending === null) {
        this.#fail(connection, id, 'nonce-invalid', 'this connection has no open pairing')
        return
      }
      const { nonce, expiresAt } = connection.pending
      connection.pending = null
      if (!this.pairing.consumeNonce(nonce) || expiresAt <= this.now()) {
        this.#fail(connection, id, 'nonce-invalid', 'the pairing nonce is expired or already used')
        return
      }
      if (typeof params.devicePubKey !== 'string' || typeof params.signature !== 'string') {
        this.#fail(connection, id, 'invalid-args', 'pair.finish requires devicePubKey and signature')
        return
      }
      const proof = verifyDeviceProof({ devicePubKey: params.devicePubKey, nonce, signature: params.signature })
      if (!proof.ok) {
        this.#fail(connection, id, proof.code, proof.message)
        return
      }
      try {
        const enrollment = this.roster.enroll(params.devicePubKey, params.label)
        if (enrollment === undefined) {
          this.#fail(connection, id, 'invalid-args', 'devicePubKey is not a P-256 SPKI public key')
          return
        }
        connection.deviceId = enrollment.deviceId
        this.#reply(connection, id, { deviceToken: enrollment.deviceToken, deviceId: enrollment.deviceId })
      } catch (error) {
        const code = error instanceof RosterError ? error.code : 'pairing-failed'
        this.#fail(connection, id, code, error instanceof Error ? error.message : String(error))
      }
      return
    }
    if (method === 'devices.list' || method === 'devices.revoke') {
      if (method === 'devices.list') {
        this.#reply(connection, id, { devices: this.roster.list() })
        return
      }
      try {
        this.#reply(connection, id, { ok: true, ...this.roster.revoke(params.deviceId) })
      } catch (error) {
        const code = error instanceof RosterError ? error.code : 'revoke-failed'
        this.#fail(connection, id, code, error instanceof Error ? error.message : String(error))
      }
      return
    }
    if (method === 'host.readiness') {
      this.#reply(connection, id, {
        ready: true,
        path: WS_PATH,
        protocol: 1,
        paired: connection.deviceId !== undefined,
        deviceId: connection.deviceId ?? null,
        rosterActive: this.roster.activeCount,
      })
      return
    }
    if (method === 'ui.event') {
      const event = isRecord(params.event) ? params.event : undefined
      if (typeof params.sessionId !== 'string' || typeof params.callId !== 'string' || event === undefined) {
        this.#fail(connection, id, 'invalid-args', 'ui.event requires sessionId, callId and event')
        return
      }
      const settled = this.settle(`${params.sessionId}/${params.callId}`, event.type, event.payload, params.sessionId)
      if (!settled) this.#fail(connection, id, 'ui-card-unknown', 'no card is waiting under that callId')
      else this.#reply(connection, id, { settled: true })
      return
    }
    if (method === 'ui.list') {
      this.#reply(connection, id, {
        cards: [...this.cards.values()].map((card) => ({ key: card.key, sessionId: card.sessionId, state: card.state, payload: { ...card.payload } })),
        complete: true,
      })
      return
    }
    this.#fail(
      connection,
      id,
      HOST_SURFACE_UNAVAILABLE,
      `${method} is part of protocol v1 but this host publishes no session gateway to plugins, so it cannot be served`,
    )
  }

  settle(key, type, payload, sessionId) {
    if (typeof key !== 'string') return false
    const waiter = this.waiters.get(key)
    if (waiter === undefined) return false
    if (sessionId !== undefined && waiter.sessionId !== undefined && sessionId !== waiter.sessionId) return false
    const encoded = payload === undefined ? 0 : Buffer.byteLength(JSON.stringify(payload))
    if (encoded > UI_PAYLOAD_MAX_BYTES) {
      this.waiters.delete(key)
      this.cards.delete(key)
      waiter.settle({ ok: false, reason: 'cancelled', key, delivered: waiter.delivered })
      return true
    }
    this.waiters.delete(key)
    this.cards.delete(key)
    waiter.settle({ ok: true, key, delivered: waiter.delivered, type: typeof type === 'string' ? type : 'action', ...(payload === undefined ? {} : { payload }) })
    return true
  }

  // Present one whole self-contained page to the paired clients that declared
  // ui.v1 and wait for the first action. Never resolves with a fake success.
  async present({ html, title, height = 360, timeoutMs = UI_DEFAULT_TIMEOUT_MS, signal, sessionId = 'local', callId } = {}) {
    if (typeof html !== 'string' || Buffer.byteLength(html) > UI_HTML_MAX_BYTES) {
      return { ok: false, reason: 'invalid-args', detail: `html must be at most ${UI_HTML_MAX_BYTES} bytes of UTF-8` }
    }
    if (!/^\s*<!doctype html/i.test(html)) {
      return { ok: false, reason: 'invalid-args', detail: 'html must be a complete document starting with <!doctype html>' }
    }
    if (!Number.isInteger(height) || height < UI_HEIGHT_MIN || height > UI_HEIGHT_MAX) {
      return { ok: false, reason: 'invalid-args', detail: `height must be between ${UI_HEIGHT_MIN} and ${UI_HEIGHT_MAX}` }
    }
    const targets = [...this.connections].filter(
      (connection) => connection.deviceId !== undefined && connection.declares.has('ui.v1') && !connection.socket.closed,
    )
    if (targets.length === 0) return { ok: false, reason: 'unavailable', detail: 'no paired client declared ui.v1' }
    const call = typeof callId === 'string' && callId !== '' ? callId : crypto.randomUUID()
    const key = `${sessionId}/${call}`
    const payload = {
      callId: call,
      sessionId,
      state: 'open',
      ...(typeof title === 'string' ? { title: title.slice(0, 120) } : {}),
      html,
      height,
    }
    const card = { key, callId: call, sessionId, title: payload.title, html, height, openedAt: this.now(), state: 'open', payload }
    this.cards.set(key, card)
    for (const connection of targets) {
      this.#event(connection, 'ui.request', {
        sessionId,
        callId: call,
        state: card.state,
        title: card.title,
        html,
        height,
      })
    }
    const reply = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(key)
        this.cards.delete(key)
        resolve({ ok: false, reason: 'timeout', key, callId: call, sessionId, delivered: targets.length })
      }, Math.max(1000, Math.min(timeoutMs, 3600000)))
      if (typeof timer.unref === 'function') timer.unref()
      const onAbort = () => {
        clearTimeout(timer)
        this.waiters.delete(key)
        this.cards.delete(key)
        resolve({ ok: false, reason: 'cancelled', key, delivered: targets.length })
      }
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener?.('abort', onAbort, { once: true })
      this.waiters.set(key, {
        delivered: targets.length,
        sessionId,
        settle: (value) => {
          clearTimeout(timer)
          signal?.removeEventListener?.('abort', onAbort)
          resolve(value)
        },
      })
    })
    return { ...reply, key, callId: call, sessionId }
  }
}

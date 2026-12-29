// Minimal RFC 6455 server side: one exact upgrade route, masked client text
// frames, server text/pong/close frames, unfragmented payloads up to the
// protocol frame cap. No compression, no extensions.

import crypto from 'node:crypto'

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
export const OPCODE_TEXT = 0x1
export const OPCODE_BINARY = 0x2
export const OPCODE_CLOSE = 0x8
export const OPCODE_PING = 0x9
export const OPCODE_PONG = 0xa

export function acceptKeyOf(secWebSocketKey) {
  return crypto.createHash('sha1').update(`${secWebSocketKey}${WS_GUID}`).digest('base64')
}

export function isWebSocketUpgrade(req) {
  const upgrade = String(req.headers?.upgrade ?? '').toLowerCase()
  const connection = String(req.headers?.connection ?? '').toLowerCase()
  return upgrade === 'websocket' && connection.split(',').some((part) => part.trim() === 'upgrade')
}

export function readSecWebSocketKey(req) {
  const key = req.headers?.['sec-websocket-key']
  return typeof key === 'string' && key !== '' ? key : undefined
}

export function refuseUpgrade(socket, status, reason) {
  if (!socket.destroyed) {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  }
}

function encodeFrame(opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8')
  const length = body.length
  let header
  if (length < 126) {
    header = Buffer.alloc(2)
    header[0] = 0x80 | opcode
    header[1] = length
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([header, body])
}

export function serveUpgrade({ req, socket, head, maxFrameBytes, onText, onClose, log = () => {} }) {
  const key = readSecWebSocketKey(req)
  if (key === undefined) {
    refuseUpgrade(socket, 400, 'Bad Request')
    return null
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${acceptKeyOf(key)}\r\n\r\n`,
  )
  socket.setNoDelay(true)
  let buffer = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0)
  let fragments = []
  let closed = false
  const listeners = { close: [] }

  const sendRaw = (opcode, payload) => {
    if (closed || socket.destroyed) return false
    socket.write(encodeFrame(opcode, payload))
    return true
  }
  const close = (code = 1000, reason = '') => {
    if (closed) return
    const body = Buffer.alloc(2 + Buffer.byteLength(reason))
    body.writeUInt16BE(code, 0)
    body.write(reason, 2, 'utf8')
    sendRaw(OPCODE_CLOSE, body)
    closed = true
    socket.end()
    for (const listener of listeners.close) listener(code, reason)
  }

  const consume = () => {
    while (!closed) {
      if (buffer.length < 2) return
      const first = buffer[0]
      const second = buffer[1]
      const fin = (first & 0x80) !== 0
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      let length = second & 0x7f
      let offset = 2
      if (length === 126) {
        if (buffer.length < 4) return
        length = buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (buffer.length < 10) return
        length = Number(buffer.readBigUInt64BE(2))
        offset = 10
      }
      if (length > maxFrameBytes) {
        log('a client frame exceeded the frame cap')
        close(1009, 'frame-too-large')
        return
      }
      const maskOffset = offset
      const payloadOffset = masked ? offset + 4 : offset
      if (Buffer.byteLength(buffer) < payloadOffset + length) return
      const mask = masked ? buffer.subarray(maskOffset, maskOffset + 4) : null
      const payload = Buffer.from(buffer.subarray(payloadOffset, payloadOffset + length))
      buffer = buffer.subarray(payloadOffset + length)
      if (mask) {
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4]
      }
      if (opcode === OPCODE_PING) {
        sendRaw(OPCODE_PONG, payload)
        continue
      }
      if (opcode === OPCODE_PONG) continue
      if (opcode === OPCODE_CLOSE) {
        close(1000, '')
        return
      }
      if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
        fragments = [payload]
      } else if (opcode === 0x0) {
        fragments.push(payload)
      } else {
        close(1002, 'protocol-error')
        return
      }
      if (!fin) continue
      const text = Buffer.concat(fragments).toString('utf8')
      fragments = []
      try {
        onText(text)
      } catch (error) {
        log(`a frame handler failed: ${error instanceof Error ? error.message : String(error)}`)
        close(1011, 'handler-failed')
      }
    }
  }

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    consume()
  })
  socket.on('close', () => {
    if (closed) return
    closed = true
    for (const listener of listeners.close) listener(1006, 'socket-closed')
  })
  socket.on('error', () => {
    if (closed) return
    closed = true
    for (const listener of listeners.close) listener(1006, 'socket-error')
  })
  consume()

  return {
    get closed() {
      return closed
    },
    send(text) {
      return sendRaw(OPCODE_TEXT, text)
    },
    close,
    onClose(listener) {
      listeners.close.push(listener)
    },
  }
}

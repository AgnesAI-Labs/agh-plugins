// End-to-end sealed frames for untrusted public ingress: P-256 ECDH, HKDF-SHA256
// per-direction AES-256-GCM keys, a 12-byte nonce (4 zero bytes + 8-byte
// big-endian counter), and AAD binding the protocol label, the handshake
// transcript hash, a direction byte and the counter. Envelope bytes:
// version(1) || counter(8) || ciphertext || GCM tag(16).

import crypto from 'node:crypto'

export const AEAD_PROTOCOL_LABEL = 'remote-bridge/aead/v1'
export const AEAD_VERSION = 1
export const AEAD_KEY_BYTES = 32
export const AEAD_TAG_BYTES = 16
export const AEAD_NONCE_BYTES = 12
export const REPLAY_WINDOW = 1024
export const DIRECTION_C2S = 1
export const DIRECTION_S2C = 2

export class AeadError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'AeadError'
    this.code = code
  }
}

const b64url = (buffer) => Buffer.from(buffer).toString('base64url')

export function decodeBase64Url(text, expectedBytes) {
  if (typeof text !== 'string' || text === '' || !/^[A-Za-z0-9_-]+$/.test(text)) {
    throw new AeadError('invalid-key-material', 'expected base64url key material')
  }
  const buffer = Buffer.from(text, 'base64url')
  if (expectedBytes !== undefined && buffer.length !== expectedBytes) {
    throw new AeadError('invalid-key-material', `expected ${expectedBytes} bytes of key material`)
  }
  return buffer
}

// Import an uncompressed P-256 point (65 bytes, 0x04 prefix) as a public key.
export function importP256Public(raw) {
  if (!Buffer.isBuffer(raw) || raw.length !== 65 || raw[0] !== 0x04) {
    throw new AeadError('invalid-key-material', 'a P-256 public key is one uncompressed 65-byte point')
  }
  const spkiPrefix = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex')
  return crypto.createPublicKey({ key: Buffer.concat([spkiPrefix, raw]), format: 'der', type: 'spki' })
}

function hasPrivateKey(ecdh) {
  try {
    return ecdh.getPrivateKey() !== null
  } catch {
    return false
  }
}

export function fingerprintP256(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex')
}

function hkdf(sharedSecret, salt, info, length = AEAD_KEY_BYTES) {
  return Buffer.from(crypto.hkdfSync('sha256', sharedSecret, salt, Buffer.from(info, 'utf8'), length))
}

function transcriptOf(initiatorEpk, initiatorNonce, hostEpk, hostNonce) {
  return crypto
    .createHash('sha256')
    .update(AEAD_PROTOCOL_LABEL, 'utf8')
    .update(Buffer.from([AEAD_VERSION]))
    .update(initiatorEpk)
    .update(initiatorNonce)
    .update(hostEpk)
    .update(hostNonce)
    .digest()
}

function aadOf(transcriptHash, direction, counter) {
  const header = Buffer.alloc(8)
  header.writeBigUInt64BE(BigInt(counter))
  return Buffer.concat([
    Buffer.from(AEAD_PROTOCOL_LABEL, 'utf8'),
    transcriptHash,
    Buffer.from([direction]),
    header,
  ])
}

function nonceOf(counter) {
  const nonce = Buffer.alloc(AEAD_NONCE_BYTES)
  nonce.writeBigUInt64BE(BigInt(counter), 4)
  return nonce
}

// Sliding 1024-entry window: replays and counters older than the window are
// dropped without closing the session; a fresh counter that fails GCM
// authentication is tampering and must close the connection.
export class ReplayWindow {
  constructor(size = REPLAY_WINDOW) {
    this.size = size
    this.highest = 0
    this.seen = new Set()
  }

  check(counter) {
    if (!Number.isSafeInteger(counter) || counter < 1) throw new AeadError('tampered', 'counter must start at 1')
    if (counter <= this.highest - this.size) throw new AeadError('stale', 'counter is older than the replay window')
    if (this.seen.has(counter)) throw new AeadError('replayed', 'counter was already accepted')
  }

  accept(counter) {
    this.seen.add(counter)
    if (counter > this.highest) this.highest = counter
    for (const value of this.seen) {
      if (value <= this.highest - this.size) this.seen.delete(value)
    }
  }
}

function directionKeys(sharedSecret, transcriptHash) {
  return {
    c2s: hkdf(sharedSecret, transcriptHash, 'c2s'),
    s2c: hkdf(sharedSecret, transcriptHash, 's2c'),
    confirmHost: hkdf(sharedSecret, transcriptHash, 'confirm-host'),
    confirmInitiator: hkdf(sharedSecret, transcriptHash, 'confirm-initiator'),
  }
}

// Host half of the AEAD handshake. `initiatorEpk`/`initiatorNonce` come from the
// initiator's aead.hi frame; the returned accept frame carries the host
// ephemeral point, a fresh nonce and the host confirmation tag.
export function acceptHandshake({ initiatorEpk, initiatorNonce, hostEcdh = crypto.createECDH('prime256v1') }) {
  const initiatorPoint = decodeBase64Url(initiatorEpk, 65)
  const initiatorNonceBytes = decodeBase64Url(initiatorNonce, 32)
  if (!hasPrivateKey(hostEcdh)) hostEcdh.generateKeys()
  const hostEpk = hostEcdh.getPublicKey()
  const hostNonce = crypto.randomBytes(32)
  const sharedSecret = hostEcdh.computeSecret(initiatorPoint)
  const transcript = transcriptOf(initiatorPoint, initiatorNonceBytes, hostEpk, hostNonce)
  const keys = directionKeys(sharedSecret, transcript)
  const hostConfirm = crypto.createHmac('sha256', keys.confirmHost).update(transcript).digest()
  return {
    accept: { t: 'aead.accept', v: AEAD_VERSION, epk: b64url(hostEpk), n: b64url(hostNonce), cr: b64url(hostConfirm) },
    transcript,
    keys,
  }
}

export function initiateHandshake({ hostEpk, hostNonce, hostConfirm, initiatorEcdh = crypto.createECDH('prime256v1'), initiatorNonce = crypto.randomBytes(32) }) {
  const hostPoint = decodeBase64Url(hostEpk, 65)
  if (!hasPrivateKey(initiatorEcdh)) initiatorEcdh.generateKeys()
  const initiatorPoint = initiatorEcdh.getPublicKey()
  const sharedSecret = initiatorEcdh.computeSecret(hostPoint)
  const transcript = transcriptOf(initiatorPoint, initiatorNonce, hostPoint, decodeBase64Url(hostNonce, 32))
  const keys = directionKeys(sharedSecret, transcript)
  const expected = crypto.createHmac('sha256', keys.confirmHost).update(transcript).digest()
  if (!crypto.timingSafeEqual(expected, decodeBase64Url(hostConfirm, 32))) {
    throw new AeadError('handshake-failed', 'the host confirmation tag did not verify')
  }
  const initiatorConfirm = crypto.createHmac('sha256', keys.confirmInitiator).update(transcript).digest()
  return {
    hi: { t: 'aead.hi', v: AEAD_VERSION, rid: b64url(initiatorPoint), epk: b64url(initiatorPoint), n: b64url(initiatorNonce) },
    confirm: { t: 'aead.confirm', ci: b64url(initiatorConfirm) },
    transcript,
    keys,
  }
}

export function verifyInitiatorConfirm(keys, transcript, ci) {
  const expected = crypto.createHmac('sha256', keys.confirmInitiator).update(transcript).digest()
  return crypto.timingSafeEqual(expected, decodeBase64Url(ci, 32))
}

// One encrypted direction. `seal` produces the outer aead envelope text and
// `open` accepts only a fresh, authentic counter.
export function createDirection({ key, transcript, direction }) {
  let counter = 0
  const replay = new ReplayWindow()
  return {
    direction,
    get counter() {
      return counter
    },
    seal(plaintext) {
      counter += 1
      const cipher = crypto.createCipheriv('aes-256-gcm', key, nonceOf(counter), { authTagLength: AEAD_TAG_BYTES })
      cipher.setAAD(aadOf(transcript, direction, counter))
      const body = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()])
      const tag = cipher.getAuthTag()
      const header = Buffer.alloc(9)
      header.writeUInt8(AEAD_VERSION, 0)
      header.writeBigUInt64BE(BigInt(counter), 1)
      return JSON.stringify({ t: 'aead', d: b64url(Buffer.concat([header, body, tag])) })
    },
    open(envelopeText) {
      let parsed
      try {
        parsed = JSON.parse(envelopeText)
      } catch {
        throw new AeadError('tampered', 'envelope is not one JSON object')
      }
      if (parsed === null || typeof parsed !== 'object' || parsed.t !== 'aead' || typeof parsed.d !== 'string') {
        throw new AeadError('tampered', 'frame is not a sealed envelope')
      }
      const bytes = Buffer.from(parsed.d, 'base64url')
      if (bytes.length < 9 + AEAD_TAG_BYTES) throw new AeadError('tampered', 'envelope is too short')
      if (bytes.readUInt8(0) !== AEAD_VERSION) throw new AeadError('tampered', 'unsupported envelope version')
      const received = Number(bytes.readBigUInt64BE(1))
      replay.check(received)
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        key,
        nonceOf(received),
        { authTagLength: AEAD_TAG_BYTES },
      )
      decipher.setAAD(aadOf(transcript, direction, received))
      decipher.setAuthTag(bytes.subarray(bytes.length - AEAD_TAG_BYTES))
      let plaintext
      try {
        plaintext = Buffer.concat([decipher.update(bytes.subarray(9, bytes.length - AEAD_TAG_BYTES)), decipher.final()]).toString('utf8')
      } catch {
        throw new AeadError('tampered', 'sealed frame failed authentication')
      }
      replay.accept(received)
      return plaintext
    },
  }
}

// `role` fixes which key each side sends with: the host answers on s2c and reads
// c2s, the initiator does the opposite.
export function createSession({ keys, transcript, role = 'host' }) {
  const hostSide = role === 'host'
  return {
    role,
    transcript,
    send: createDirection({
      key: hostSide ? keys.s2c : keys.c2s,
      transcript,
      direction: hostSide ? DIRECTION_S2C : DIRECTION_C2S,
    }),
    receive: createDirection({
      key: hostSide ? keys.c2s : keys.s2c,
      transcript,
      direction: hostSide ? DIRECTION_C2S : DIRECTION_S2C,
    }),
  }
}

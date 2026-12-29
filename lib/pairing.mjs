// One-shot bootstrap pairing: a 30 s single-use nonce plus an ES256 proof over
// its decoded bytes. The nonce is never persisted; only the SHA-256 hash of the
// device token is written to the roster.

import crypto from 'node:crypto'

export const PAIR_NONCE_TTL_MS = 30_000
export const PAIR_NONCE_BYTES = 32
export const DEVICE_TOKEN_BYTES = 32
export const DEVICE_ID_BYTES = 12
export const MAX_DEVICE_LABEL = 64

export class PairingError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'PairingError'
    this.code = code
  }
}

const b64url = (buffer) => Buffer.from(buffer).toString('base64url')
const sha256Hex = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex')

export function base64UrlDecode(text) {
  if (typeof text !== 'string' || text === '' || !/^[A-Za-z0-9_-]+={0,2}$/.test(text)) return undefined
  try {
    return Buffer.from(text, 'base64url')
  } catch {
    return undefined
  }
}

export function fingerprintOfSpki(spkiBase64Url) {
  const der = base64UrlDecode(spkiBase64Url)
  if (der === undefined || der.length === 0) return undefined
  return crypto.createHash('sha256').update(der).digest('hex')
}

export function importP256Spki(spkiBase64Url) {
  const der = base64UrlDecode(spkiBase64Url)
  if (der === undefined || der.length === 0) return undefined
  try {
    const key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' })
    return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1' ? key : undefined
  } catch {
    return undefined
  }
}

export function isP256Spki(spkiBase64Url) {
  return importP256Spki(spkiBase64Url) !== undefined
}

// ES256 over the nonce bytes. The source also accepts a proof over the nonce
// text itself, so both are tried before refusing.
export function verifyEs256(spkiBase64Url, signatureBase64Url, message) {
  const key = importP256Spki(spkiBase64Url)
  const signature = base64UrlDecode(signatureBase64Url)
  if (key === undefined || signature === undefined) return false
  for (const dsaEncoding of ['ieee-p1363', 'der']) {
    try {
      if (crypto.verify('sha256', message, { key, dsaEncoding }, signature)) return true
    } catch {
      // try the next encoding
    }
  }
  return false
}

export function verifyDeviceProof({ devicePubKey, nonce, signature }) {
  if (!isP256Spki(devicePubKey)) {
    return { ok: false, code: 'invalid-args', message: 'devicePubKey is not a P-256 SPKI public key' }
  }
  const raw = base64UrlDecode(nonce)
  const signed = raw !== undefined && verifyEs256(devicePubKey, signature, raw)
    ? true
    : verifyEs256(devicePubKey, signature, Buffer.from(String(nonce ?? ''), 'utf8'))
  if (!signed) return { ok: false, code: 'nonce-invalid', message: 'the nonce signature did not verify' }
  return { ok: true, fingerprint: fingerprintOfSpki(devicePubKey) }
}

export function createPairingService({ now = Date.now, ttlMs = PAIR_NONCE_TTL_MS } = {}) {
  const open = new Map()
  const consumed = []
  const bootstraps = new Map()
  let issued = 0

  const prune = (at) => {
    for (const [key, entry] of open) if (entry.expiresAt <= at) open.delete(key)
  }

  return {
    ttlMs,
    issueNonce() {
      const at = now()
      prune(at)
      const value = b64url(crypto.randomBytes(PAIR_NONCE_BYTES))
      const entry = { value, issuedAt: at, expiresAt: at + ttlMs }
      open.set(sha256Hex(value), entry)
      issued += 1
      return entry
    },
    // A bootstrap token is the admission ticket pair.begin must present; it is
    // bound to one nonce so the tool flow and the socket flow share a secret.
    issueToken() {
      const at = now()
      prune(at)
      const value = b64url(crypto.randomBytes(PAIR_NONCE_BYTES))
      const nonce = this.issueNonce()
      const entry = { value, nonce: nonce.value, issuedAt: at, expiresAt: nonce.expiresAt }
      bootstraps.set(sha256Hex(value), entry)
      issued += 1
      return entry
    },
    consumeBootstrap(value) {
      if (typeof value !== 'string' || value === '') return undefined
      const key = sha256Hex(value)
      const entry = bootstraps.get(key)
      if (entry === undefined) return undefined
      bootstraps.delete(key)
      if (entry.expiresAt <= now()) return undefined
      return entry
    },
    get pendingCount() {
      prune(now())
      return open.size
    },
    get mintedCount() {
      return issued
    },
    // Single use: a nonce leaves the map the first time it is presented, so a
    // failed proof burns it rather than allowing a second attempt.
    consumeNonce(value) {
      if (typeof value !== 'string' || value === '') return false
      const key = sha256Hex(value)
      if (consumed.includes(key)) return false
      const entry = open.get(key)
      if (entry === undefined) return false
      open.delete(key)
      consumed.push(key)
      if (consumed.length > 1024) consumed.shift()
      return entry.expiresAt > now()
    },
  }
}

export function mintDeviceToken() {
  const token = b64url(crypto.randomBytes(DEVICE_TOKEN_BYTES))
  return { token, tokenHash: sha256Hex(token) }
}

export function hashDeviceToken(token) {
  if (typeof token !== 'string' || token === '') return null
  return sha256Hex(token)
}

export function newDeviceId() {
  return `dev_${b64url(crypto.randomBytes(DEVICE_ID_BYTES))}`
}

export function normalizeLabel(label) {
  if (typeof label !== 'string') return 'paired client'
  const trimmed = label.trim().replace(/[\u0000-\u001f\u007f]/g, '')
  if (trimmed === '') return 'paired client'
  return trimmed.slice(0, MAX_DEVICE_LABEL)
}

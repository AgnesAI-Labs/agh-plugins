// Persist only public keys, fingerprints and token hashes. Re-pairing the same
// public key rotates its credential instead of creating a second device, and a
// revoked record keeps its revocation time.

import { fingerprintOfSpki, hashDeviceToken, isP256Spki, mintDeviceToken, newDeviceId, normalizeLabel } from './pairing.mjs'

export const ROSTER_KEY = 'remote-bridge/devices'
export const ROSTER_SCHEMA_VERSION = 1
export const MAX_DEVICES = 64

export class RosterError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'RosterError'
    this.code = code
  }
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function normalizeRecord(raw) {
  if (!isRecord(raw)) return null
  const deviceId = typeof raw.deviceId === 'string' && raw.deviceId !== '' ? raw.deviceId : null
  const tokenHash = typeof raw.tokenHash === 'string' && /^[a-f0-9]{64}$/.test(raw.tokenHash) ? raw.tokenHash : null
  if (deviceId === null || tokenHash === null) return null
  return {
    deviceId,
    pubKey: typeof raw.pubKey === 'string' ? raw.pubKey : null,
    fingerprint: typeof raw.fingerprint === 'string' ? raw.fingerprint : null,
    tokenHash,
    label: typeof raw.label === 'string' ? normalizeLabel(raw.label) : undefined,
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : 0,
    lastSeenAt: Number.isFinite(raw.lastSeenAt) ? raw.lastSeenAt : 0,
    revokedAt: Number.isFinite(raw.revokedAt) ? raw.revokedAt : null,
  }
}

export class DeviceRoster {
  constructor({ store = null, now = Date.now } = {}) {
    this.store = store
    this.now = now
    this.memory = { schemaVersion: ROSTER_SCHEMA_VERSION, devices: [] }
    this.durable = Boolean(store && typeof store.get === 'function' && typeof store.set === 'function')
  }

  read() {
    const source = this.durable ? this.store.get(ROSTER_KEY) : this.memory
    if (!isRecord(source) || !Array.isArray(source.devices)) return []
    return source.devices.map(normalizeRecord).filter((entry) => entry !== null)
  }

  write(devices) {
    const value = { schemaVersion: ROSTER_SCHEMA_VERSION, devices }
    if (this.durable && typeof this.store.transaction === 'function') this.store.transaction(() => this.store.set(ROSTER_KEY, value))
    else if (this.durable) this.store.set(ROSTER_KEY, value)
    else this.memory = value
  }

  list() {
    return this.read().map((device) => ({
      deviceId: device.deviceId,
      label: device.label ?? 'paired client',
      fingerprint: device.fingerprint,
      createdAt: device.createdAt,
      lastSeenAt: device.lastSeenAt,
      revokedAt: device.revokedAt,
      active: device.revokedAt === null,
    }))
  }

  get activeCount() {
    return this.read().filter((device) => device.revokedAt === null).length
  }

  // The only legible copy of the device token is this return value.
  enroll(pubKey, label) {
    if (!isP256Spki(pubKey)) return undefined
    const fingerprint = fingerprintOfSpki(pubKey)
    if (fingerprint === undefined) return undefined
    const devices = this.read()
    const survivor = devices.find((device) => device.fingerprint === fingerprint && device.revokedAt === null)
    const { token, tokenHash } = mintDeviceToken()
    const at = this.now()
    if (survivor === undefined) {
      if (devices.filter((device) => device.revokedAt === null).length >= MAX_DEVICES) {
        throw new RosterError('roster-full', `the roster holds at most ${MAX_DEVICES} active devices`)
      }
      const record = {
        deviceId: newDeviceId(),
        pubKey,
        fingerprint,
        tokenHash,
        label: normalizeLabel(label),
        createdAt: at,
        lastSeenAt: at,
        revokedAt: null,
      }
      this.write([...devices, record])
      return { deviceId: record.deviceId, deviceToken: token }
    }
    const next = devices.map((device) =>
      device.fingerprint === fingerprint && device.revokedAt === null
        ? { ...device, pubKey, tokenHash, lastSeenAt: at }
        : device,
    )
    this.write(next)
    return { deviceId: survivor.deviceId, deviceToken: token }
  }

  authenticate(token) {
    const tokenHash = hashDeviceToken(token)
    if (tokenHash === null) return null
    const device = this.read().find((entry) => entry.tokenHash === tokenHash && entry.revokedAt === null)
    return device === undefined ? null : { deviceId: device.deviceId, fingerprint: device.fingerprint }
  }

  touch(deviceId) {
    const devices = this.read()
    if (!devices.some((device) => device.deviceId === deviceId)) return false
    const at = this.now()
    this.write(devices.map((device) => (device.deviceId === deviceId ? { ...device, lastSeenAt: at } : device)))
    return true
  }

  revoke(deviceId) {
    const devices = this.read()
    const index = devices.findIndex((entry) => entry.deviceId === deviceId)
    if (index < 0) throw new RosterError('device-not-found', `no device ${deviceId}`)
    if (devices[index].revokedAt !== null) return { deviceId, revokedAt: devices[index].revokedAt, alreadyRevoked: true }
    const revokedAt = this.now()
    const next = devices.slice()
    next[index] = { ...devices[index], revokedAt }
    this.write(next)
    return { deviceId, revokedAt, alreadyRevoked: false }
  }
}

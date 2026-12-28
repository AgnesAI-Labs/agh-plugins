// The aggregate lane: a key per external vendor, stored locally and never in
// the model catalog. The source pools 77 vendors this way; here the same
// registry is shipped as data, keys land in ~/.xdpool/aggregate.json (0600),
// and every message that can echo a key runs through redactKey first.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { aggregateVendors } from './catalogs.mjs'
import { dataDir } from './store.mjs'

export function aggregatePath(env = process.env) {
  return join(dataDir(env), 'aggregate.json')
}

function emptyStore() {
  return { schemaVersion: 1, providers: {} }
}

/** Read the key store. A missing or damaged file reads as empty, never throws. */
export function readAggregate(env = process.env) {
  const path = aggregatePath(env)
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return { store: emptyStore(), present: false, damaged: false, path }
  }
  try {
    const parsed = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || typeof parsed.providers !== 'object' || parsed.providers === null) {
      return { store: emptyStore(), present: true, damaged: true, path }
    }
    const providers = {}
    for (const [id, entry] of Object.entries(parsed.providers)) {
      if (typeof entry !== 'object' || entry === null || !Array.isArray(entry.keys)) continue
      const keys = entry.keys.filter((key) => typeof key === 'string' && key.trim() !== '')
      if (keys.length > 0) providers[id] = { keys, addedAt: typeof entry.addedAt === 'string' ? entry.addedAt : '' }
    }
    return { store: { schemaVersion: 1, providers }, present: true, damaged: false, path }
  } catch {
    return { store: emptyStore(), present: true, damaged: true, path }
  }
}

/** Write the key store atomically with owner-only permissions. */
export function writeAggregate(store, env = process.env) {
  const dir = dataDir(env)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const target = aggregatePath(env)
  const tmp = `${target}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, target)
  try {
    chmodSync(target, 0o600)
  } catch {
    /* best effort on filesystems without POSIX modes */
  }
  return target
}

/** Never print or persist a full key: messages carry the last four characters only. */
export function redactKey(key) {
  const text = typeof key === 'string' ? key : ''
  return text.length <= 4 ? '****' : `****${text.slice(-4)}`
}

export function addKey(store, providerId, apiKey) {
  const entry = store.providers[providerId] ?? { keys: [], addedAt: new Date().toISOString() }
  entry.keys.push(apiKey)
  entry.addedAt = entry.addedAt || new Date().toISOString()
  store.providers[providerId] = entry
  return entry
}

export function removeKey(store, providerId, index) {
  const entry = store.providers[providerId]
  if (!entry) return false
  const at = Number.isInteger(index) && index >= 1 ? index - 1 : 0
  if (at >= entry.keys.length) return false
  entry.keys.splice(at, 1)
  if (entry.keys.length === 0) delete store.providers[providerId]
  return true
}

/** Registry rows joined with whether the user holds a key, for the vendor list. */
export function vendorRows(store) {
  return aggregateVendors().map((vendor) => ({
    id: vendor.id,
    name: vendor.name,
    category: vendor.category,
    baseUrl: vendor.baseUrl,
    models: Array.isArray(vendor.models) ? vendor.models.length : 0,
    keys: store.providers[vendor.id]?.keys?.length ?? 0,
  }))
}

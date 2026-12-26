// One failover order shared by the tools and the model adapter.
//
// Every mode is decided from the pool state on disk, so `xdpool_status` reports
// exactly the account the adapter would try first, and the adapter records the
// attempt back into the same file.
import { discoverAccounts } from './credentials.mjs'
import { poolRow, readPool, writePool } from './store.mjs'

/**
 * The pool row for one account, creating it from the live credential when the
 * account was discovered but never synced.
 *
 * The adapter has to be able to cool an account down on the first 429 even if
 * the user never ran `xdpool_sync_pool`; otherwise the cooldown would be lost
 * and the next request would hit the same limited account again.
 */
function ensureRow(pool, resolved, accountId) {
  if (Object.prototype.hasOwnProperty.call(pool.accounts, accountId)) return pool.accounts[accountId]
  const live = resolved.rows.find((entry) => entry.id === accountId)
  if (live === undefined) return undefined
  const row = poolRow(live.credential, {})
  pool.accounts[accountId] = row
  return row
}

export function regionOf(domain) {
  const lowered = String(domain || '').trim().toLowerCase()
  if (lowered === 'workbuddy.ai' || lowered.endsWith('.workbuddy.ai')) return 'global'
  if (lowered === 'workbuddy.cc' || lowered.endsWith('.workbuddy.cc')) return 'global'
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return 'global'
  return 'cn'
}

/** Discovered accounts joined with the persisted pool. */
export function resolveAccounts(env = process.env) {
  const discovery = discoverAccounts(env)
  const store = readPool(env)
  const now = Date.now()
  const rows = discovery.accounts.map((row) => {
    const saved = Object.prototype.hasOwnProperty.call(store.pool.accounts, row.credential.accountId)
      ? store.pool.accounts[row.credential.accountId]
      : null
    const cooldownUntilMs = saved !== null && typeof saved.cooldownUntilMs === 'number' ? saved.cooldownUntilMs : 0
    return {
      id: row.credential.accountId,
      label: row.credential.label,
      domain: row.credential.domain || 'unknown',
      region: regionOf(row.credential.domain),
      live: row.live,
      credential: row.credential,
      saved,
      cooldownUntilMs,
      cooling: cooldownUntilMs > now,
      tokenExpired: row.credential.expiresAtMs > 0 && row.credential.expiresAtMs <= now,
    }
  })
  const known = new Set(rows.map((row) => row.id))
  const vanished = Object.values(store.pool.accounts).filter((row) => !known.has(row.id))
  return { discovery, store, rows, vanished, settings: store.pool.settings, env }
}

/**
 * Every account that may serve the next request, in the order the configured
 * distribution puts them.
 *
 * - priority: discovery order, which already puts the live sign-in first.
 * - round-robin: rotate from the saved cursor, then advance it.
 * - balanced: least-recently-used first, so usage spreads across accounts.
 * - sticky: the account that served last, as long as it is still healthy.
 */
export function failoverOrder(resolved) {
  const healthy = resolved.rows.filter((row) => !row.cooling && !row.tokenExpired)
  if (healthy.length <= 1) return healthy
  const distribution = resolved.settings.distribution
  const lastUsed = (row) => (row.saved && typeof row.saved.lastUsedAtMs === 'number' ? row.saved.lastUsedAtMs : 0)
  if (distribution === 'round-robin') {
    const cursor =
      resolved.settings.cursor !== undefined && Number.isInteger(resolved.settings.cursor) ? resolved.settings.cursor : 0
    const start = ((cursor % healthy.length) + healthy.length) % healthy.length
    return [...healthy.slice(start), ...healthy.slice(0, start)]
  }
  if (distribution === 'balanced') {
    return [...healthy].sort((a, b) => lastUsed(a) - lastUsed(b))
  }
  if (distribution === 'sticky') {
    const stickyId = resolved.settings.stickyAccountId
    const index = healthy.findIndex((row) => row.id === stickyId)
    if (index > 0) return [healthy[index], ...healthy.filter((row) => row.id !== stickyId)]
    if (index === 0) return healthy
  }
  return healthy
}

/** The account that would serve the next request, or null when none can. */
export function nextAccount(resolved) {
  return failoverOrder(resolved)[0] ?? null
}

/** Record one served request: usage time, distribution cursor and sticky id. */
export function recordServed(resolved, accountId, env = process.env) {
  const store = readPool(env)
  const pool = store.pool
  const row = ensureRow(pool, resolved, accountId)
  if (row === undefined) return
  row.lastUsedAtMs = Date.now()
  row.failures = 0
  delete row.cooldownUntilMs
  if (pool.settings.distribution === 'round-robin') {
    // The cursor indexes the healthy list, which is what failoverOrder rotates.
    const order = resolved.rows.filter((entry) => !entry.cooling && !entry.tokenExpired).map((entry) => entry.id)
    const index = order.indexOf(accountId)
    pool.settings.cursor = index >= 0 ? index + 1 : 0
  }
  if (pool.settings.distribution === 'sticky') pool.settings.stickyAccountId = accountId
  writePool(pool, env)
}

/** Put one account into cooldown after a 429 (or an explicit reset with `until = null`). */
export function setCooldown(resolved, accountId, until, env = process.env) {
  const pool = readPool(env).pool
  const row = ensureRow(pool, resolved, accountId)
  if (row === undefined) return
  if (until === null) {
    delete row.cooldownUntilMs
  } else {
    row.cooldownUntilMs = until
    row.failures = (typeof row.failures === 'number' ? row.failures : 0) + 1
  }
  writePool(pool, env)
}

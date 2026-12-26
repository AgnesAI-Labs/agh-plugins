import { mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Where the pool keeps its own state. Override for tests or a portable install. */
export function dataDir(env = process.env) {
  const override = typeof env.XDPOOL_HOME === 'string' ? env.XDPOOL_HOME.trim() : ''
  return override !== '' ? override : join(homedir(), '.xdpool')
}

export const DEFAULT_COOLDOWN_MS = 60_000
export const DEFAULT_DISTRIBUTION = 'priority'
export const DISTRIBUTIONS = ['priority', 'round-robin', 'balanced', 'sticky']

function poolPath(env = process.env) {
  return join(dataDir(env), 'accounts.json')
}

function emptyPool() {
  return {
    schemaVersion: 1,
    settings: {
      cooldownMs: DEFAULT_COOLDOWN_MS,
      distribution: DEFAULT_DISTRIBUTION,
      cursor: 0,
      stickyAccountId: '',
    },
    accounts: {},
  }
}

/** Read the persisted pool. A missing or damaged file reads as an empty pool, never throws. */
export function readPool(env = process.env) {
  let text
  try {
    text = readFileSync(poolPath(env), 'utf8')
  } catch {
    return { pool: emptyPool(), present: false, damaged: false, path: poolPath(env) }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { pool: emptyPool(), present: true, damaged: true, path: poolPath(env) }
  }
  if (typeof parsed !== 'object' || parsed === null || typeof parsed.accounts !== 'object' || parsed.accounts === null) {
    return { pool: emptyPool(), present: true, damaged: true, path: poolPath(env) }
  }
  const settings = typeof parsed.settings === 'object' && parsed.settings !== null ? parsed.settings : {}
  const cooldownMs =
    typeof settings.cooldownMs === 'number' && Number.isFinite(settings.cooldownMs) && settings.cooldownMs >= 0
      ? settings.cooldownMs
      : DEFAULT_COOLDOWN_MS
  const distribution = DISTRIBUTIONS.includes(settings.distribution) ? settings.distribution : DEFAULT_DISTRIBUTION
  const cursor =
    typeof settings.cursor === 'number' && Number.isInteger(settings.cursor) && settings.cursor >= 0
      ? settings.cursor
      : 0
  const stickyAccountId = typeof settings.stickyAccountId === 'string' ? settings.stickyAccountId : ''
  return {
    pool: { schemaVersion: 1, settings: { cooldownMs, distribution, cursor, stickyAccountId }, accounts: parsed.accounts },
    present: true,
    damaged: false,
    path: poolPath(env),
  }
}

/**
 * Write the pool atomically with owner-only permissions: the file names accounts,
 * never tokens. Returns the absolute path written.
 */
export function writePool(pool, env = process.env) {
  const dir = dataDir(env)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const target = poolPath(env)
  const tmp = `${target}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(pool, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, target)
  try {
    chmodSync(target, 0o600)
  } catch {
    /* best effort on filesystems without POSIX modes */
  }
  return target
}

/** One persisted account row. Tokens are never stored: only identity, order and cooldown. */
export function poolRow(credential, previous = {}) {
  return {
    id: credential.accountId,
    label: credential.label,
    domain: credential.domain || 'unknown',
    ...(credential.uin !== undefined ? { uin: credential.uin } : {}),
    ...(credential.uid !== undefined ? { uid: credential.uid } : {}),
    sourcePath: credential.sourcePath,
    tokenExpiresAtMs: credential.expiresAtMs || 0,
    addedAt: typeof previous.addedAt === 'string' ? previous.addedAt : new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
    ...(typeof previous.cooldownUntilMs === 'number' ? { cooldownUntilMs: previous.cooldownUntilMs } : {}),
    ...(typeof previous.lastUsedAtMs === 'number' ? { lastUsedAtMs: previous.lastUsedAtMs } : {}),
    ...(typeof previous.failures === 'number' ? { failures: previous.failures } : {}),
  }
}

/** Merge discovered accounts into a pool, preserving cooldown and usage history. */
export function mergeDiscovered(pool, discovered) {
  const now = new Date().toISOString()
  const accounts = {}
  for (const row of discovered) {
    const previous = pool.accounts[row.credential.accountId] ?? {}
    accounts[row.credential.accountId] = { ...poolRow(row.credential, previous), lastSeenAt: now }
  }
  return { settings: pool.settings, accounts }
}

/** Accounts still in the pool but no longer present on disk. */
export function vanishedAccounts(pool, discovered) {
  const live = new Set(discovered.map((row) => row.credential.accountId))
  return Object.values(pool.accounts).filter((row) => !live.has(row.id))
}

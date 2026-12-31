/**
 * Credit ledger writer, mirroring `src/ledger-store.ts`.
 *
 * One file per account and region, directly in the harness home:
 *   `.workbuddy-ledger.<region>.<accountId>.json`
 *   { version: 1, days: [ { day, atMs, total, dailyPkgCount, dailyPkgSum, … } ] }
 *
 * Rules kept from the source: one row per local calendar day, a later `atMs`
 * wins, writes are atomic (temp file + rename) with mode 0600, and a write
 * failure never breaks the caller.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const KEEP_DAYS = 60

export function ledgerFileName(region, accountId) {
  const safe = /^[0-9a-f]{24}$/u.test(accountId) ? accountId : 'unknown'
  return `.workbuddy-ledger.${region === 'global' ? 'global' : 'cn'}.${safe}.json`
}

function localDay(ms) {
  const date = new Date(ms)
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function readDays(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed && parsed.version === 1 && Array.isArray(parsed.days)) return parsed.days.filter((day) => day && typeof day.day === 'string')
  } catch {
    // missing or unreadable: start fresh
  }
  return []
}

/**
 * Record one balance sample.
 *
 * `snapshot.total` is required; the package breakdown and check-in fields are
 * optional and only stored when the caller actually read them. Returns the file
 * name written, or null when nothing was written.
 */
export function recordLedgerDay(home, { region, accountId, total, atMs = Date.now(), dailyPkgCount, dailyPkgSum, mainRemain, freeRemain, streakDays, checkedIn, nearestExpiryDays }) {
  if (!Number.isFinite(total)) return null
  const name = ledgerFileName(region, accountId)
  const directory = join(home, 'agh-connect-workbuddy', 'ledger')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, name)
  const day = localDay(atMs)
  const row = { day, atMs, total }
  if (Number.isFinite(dailyPkgCount)) row.dailyPkgCount = dailyPkgCount
  if (Number.isFinite(dailyPkgSum)) row.dailyPkgSum = dailyPkgSum
  if (Number.isFinite(mainRemain)) row.mainRemain = mainRemain
  if (Number.isFinite(freeRemain)) row.freeRemain = freeRemain
  if (Number.isFinite(streakDays)) row.streakDays = streakDays
  if (typeof checkedIn === 'boolean') row.checkedIn = checkedIn
  if (Number.isFinite(nearestExpiryDays)) row.nearestExpiryDays = nearestExpiryDays

  const days = readDays(path).filter((existing) => existing.day !== day || (existing.atMs ?? 0) < atMs)
  days.push(row)
  days.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
  const retained = days.slice(-KEEP_DAYS)
  const temporary = `${path}.tmp-${process.pid}`
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 })
    writeFileSync(temporary, `${JSON.stringify({ version: 1, days: retained }, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporary, path)
    chmodSync(path, 0o600)
    return name
  } catch {
    return null
  }
}

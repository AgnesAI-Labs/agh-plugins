/**
 * Pool failover policy, following `src/cascade-*.ts`.
 *
 * The source pauses a model for the whole pool after an explicit upstream
 * throttle (6004) and escalates the pause for each additional distinct account
 * that trips it inside 30 minutes: 5, 10, 20, 40, 60 minutes. A single account
 * that fails is skipped until its own retry time, which is never earlier than
 * the reset the server reports.
 *
 * Kept here as a local policy record: `.workbuddy-pause.<region>.json`
 *   { version: 1,
 *     model: { pauseUntilMs, level, accounts: { [id]: { untilMs, reason } } },
 *     history: [ { atMs, accountId, status, pauseMinutes } ] }
 *
 * Nothing here talks to the upstream; the tool reports the pause it wrote and
 * which account the pool would serve next.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const PAUSE_STEPS_MINUTES = [5, 10, 20, 40, 60]
export const ESCALATION_WINDOW_MS = 30 * 60 * 1000

export function pausePath(home, region) {
  return join(home, `.workbuddy-pause.${region === 'global' ? 'global' : 'cn'}.json`)
}

export function readPause(home, region) {
  try {
    const parsed = JSON.parse(readFileSync(pausePath(home, region), 'utf8'))
    if (parsed && parsed.version === 1 && typeof parsed.model === 'object') return parsed
  } catch {
    // no policy record yet
  }
  return { version: 1, model: {}, history: [] }
}

/** Minutes for the next escalation step, saturating at the last entry. */
export function escalationMinutes(tripsInsideWindow) {
  const index = Math.max(0, Math.min(tripsInsideWindow - 1, PAUSE_STEPS_MINUTES.length - 1))
  return PAUSE_STEPS_MINUTES[index]
}

/**
 * Record a failed account and compute the pool-wide pause.
 *
 * `status` is the upstream signal (6004 for an explicit throttle); other values
 * are treated as a plain account failure with no pool-wide pause.
 */
export function applyFailover(home, region, { accountId, status, model = 'default', nowMs = Date.now() }) {
  const path = pausePath(home, region)
  const record = readPause(home, region)
  const throttle = Number(status) === 6004
  const accounts = record.model.accounts && typeof record.model.accounts === 'object' ? record.model.accounts : {}
  const history = Array.isArray(record.history) ? record.history.slice(-50) : []
  const recent = history.filter((row) => throttle && nowMs - Number(row.atMs) <= ESCALATION_WINDOW_MS && Number(row.status) === 6004)
  const distinct = new Set(recent.map((row) => row.accountId))
  if (throttle) distinct.add(accountId)
  const minutes = throttle ? escalationMinutes(distinct.size) : 0
  const untilMs = throttle ? nowMs + minutes * 60_000 : nowMs + 60_000
  accounts[accountId] = { untilMs, reason: throttle ? '6004' : String(status), atMs: nowMs }
  const next = {
    version: 1,
    model: {
      name: model,
      pauseUntilMs: throttle ? Math.max(Number(record.model.pauseUntilMs) || 0, untilMs) : Number(record.model.pauseUntilMs) || 0,
      level: throttle ? distinct.size : Number(record.model.level) || 0,
      accounts,
    },
    history: [...history, { atMs: nowMs, accountId, status: Number(status) || 0, pauseMinutes: minutes }],
  }
  const temporary = `${path}.tmp-${process.pid}`
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 })
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporary, path)
  } catch (cause) {
    return { ok: false, text: `写入暂停策略失败：${cause.message}` }
  }
  return {
    ok: true,
    minutes,
    pausedPool: throttle,
    accounts: Object.keys(accounts).length,
    available: Object.entries(accounts)
      .filter(([, value]) => Number(value.untilMs) <= nowMs)
      .map(([id]) => id),
  }
}

/** Accounts whose pause has already elapsed. */
export function availableAccounts(home, region, nowMs = Date.now()) {
  const record = readPause(home, region)
  const accounts = record.model.accounts && typeof record.model.accounts === 'object' ? record.model.accounts : {}
  return Object.entries(accounts)
    .filter(([, value]) => Number(value.untilMs) <= nowMs)
    .map(([id]) => id)
}

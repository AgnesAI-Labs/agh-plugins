/**
 * Per-session account binding, following `src/session-accounts.ts`.
 *
 * Store: `<home>/agh-connect-workbuddy/sessions.<region>.json`
 *   { version: 1, sessions: { [sessionKey]: accountId } }
 *
 * A binding only chooses which credential this package presents for that
 * session: the account pool, the rotation record and the upstream login are
 * untouched, and clearing a binding restores the package-wide selection.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function sessionsPath(home, region) {
  return join(home, 'agh-connect-workbuddy', `sessions.${region === 'global' ? 'global' : 'cn'}.json`)
}

export function readSessionBindings(home, region) {
  try {
    const parsed = JSON.parse(readFileSync(sessionsPath(home, region), 'utf8'))
    if (parsed && parsed.version === 1 && parsed.sessions && typeof parsed.sessions === 'object') return parsed.sessions
  } catch {
    // no bindings yet
  }
  return {}
}

export function bindSession(home, region, sessionKey, accountId) {
  if (typeof sessionKey !== 'string' || sessionKey.trim() === '') return { ok: false, text: 'sessionKey 不能为空。' }
  const sessions = { ...readSessionBindings(home, region) }
  const key = sessionKey.trim()
  if (accountId === null || accountId === undefined || accountId === '') delete sessions[key]
  else sessions[key] = String(accountId)
  const path = sessionsPath(home, region)
  const temporary = `${path}.tmp-${process.pid}`
  try {
    mkdirSync(join(home, 'agh-connect-workbuddy'), { recursive: true, mode: 0o700 })
    writeFileSync(temporary, `${JSON.stringify({ version: 1, sessions }, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporary, path)
  } catch (cause) {
    return { ok: false, text: `写入会话账号失败：${cause.message}` }
  }
  return { ok: true, bound: key in sessions ? sessions[key] : null }
}

/** The account bound to a session, if any. */
export function sessionAccountFor(home, region, sessionKey) {
  if (typeof sessionKey !== 'string' || sessionKey === '') return null
  const sessions = readSessionBindings(home, region)
  return typeof sessions[sessionKey] === 'string' ? sessions[sessionKey] : null
}

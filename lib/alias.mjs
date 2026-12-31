/**
 * Local account aliases, following `src/account-alias.ts`.
 *
 * Store: `<home>/agh-connect-workbuddy/aliases.<region>.json`
 *   { version: 1, aliases: { [accountId]: '<display name>' } }
 *
 * Rules kept from the source: trimmed, 1–32 visible characters, control and
 * bidi-override characters rejected, a duplicate name gets a numeric suffix, and
 * the name never leaves this machine — it is not written to the account or sent
 * upstream.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const MAX_LENGTH = 32
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u

export function aliasPath(home, region) {
  return join(home, 'agh-connect-workbuddy', `aliases.${region === 'global' ? 'global' : 'cn'}.json`)
}

export function readAliases(home, region) {
  try {
    const parsed = JSON.parse(readFileSync(aliasPath(home, region), 'utf8'))
    if (parsed && parsed.version === 1 && parsed.aliases && typeof parsed.aliases === 'object') return parsed.aliases
  } catch {
    // no aliases yet
  }
  return {}
}

function write(home, region, aliases) {
  const path = aliasPath(home, region)
  const temporary = `${path}.tmp-${process.pid}`
  try {
    mkdirSync(join(home, 'agh-connect-workbuddy'), { recursive: true, mode: 0o700 })
    writeFileSync(temporary, `${JSON.stringify({ version: 1, aliases }, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporary, path)
    return { ok: true }
  } catch (cause) {
    return { ok: false, text: `写入别名失败：${cause.message}` }
  }
}

function uniqueName(aliases, desired, accountId) {
  const taken = new Set(Object.entries(aliases).filter(([id]) => id !== accountId).map(([, name]) => name))
  if (!taken.has(desired)) return desired
  for (let index = 2; index < 100; index += 1) {
    const candidate = `${desired.slice(0, MAX_LENGTH - 3)} ${index}`
    if (!taken.has(candidate)) return candidate
  }
  return `${desired.slice(0, MAX_LENGTH - 7)} ${Date.now() % 1000}`
}

export function setAlias(home, region, accountId, rawName) {
  const name = String(rawName ?? '').trim()
  if (name === '') {
    const aliases = readAliases(home, region)
    if (!(accountId in aliases)) return { ok: false, text: `${accountId.slice(0, 8)} 没有别名。` }
    delete aliases[accountId]
    const cleared = write(home, region, aliases)
    return cleared.ok ? { ok: true, text: `已清除 ${accountId.slice(0, 8)} 的别名。` } : cleared
  }
  if (CONTROL.test(name)) return { ok: false, text: '别名不能包含控制字符、不可见格式字符或双向文本覆盖字符。' }
  const characters = [...name]
  if (characters.length === 0) return { ok: false, text: '别名不能为空。' }
  if (characters.length > MAX_LENGTH) return { ok: false, text: `别名最多 ${MAX_LENGTH} 个可见字符。` }
  const aliases = { ...readAliases(home, region) }
  const assigned = uniqueName(aliases, name, accountId)
  aliases[accountId] = assigned
  const saved = write(home, region, aliases)
  if (!saved.ok) return saved
  return { ok: true, text: assigned === name ? `已设置别名：${assigned}` : `同名已存在，改用：${assigned}` }
}

/** Display name for an account: alias when present, otherwise the truncated id. */
export function displayName(aliases, accountId) {
  const alias = aliases ? aliases[accountId] : undefined
  return typeof alias === 'string' && alias !== '' ? `${alias} · ${accountId.slice(0, 8)}` : accountId.slice(0, 8)
}

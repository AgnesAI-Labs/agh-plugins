/**
 * Account-pool state reader, following `src/account-pool-store.ts`.
 *
 * One document per region, in this package store:
 *   `$AGH_HOME/agh-connect-workbuddy/pool.<region>.json`
 *   { version: 1,
 *     probes:   { [accountId]: <probe fact> },
 *     credits?: { [accountId]: { atMs, credits } },
 *     rotation?: { accountId, atMs } }
 *
 * Read-only: this module never writes the pool file. Probe facts and balance
 * readings are reported as written by the plugin that measured them.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function poolPath(home, region) {
  return join(home, 'agh-connect-workbuddy', `pool.${region === 'global' ? 'global' : 'cn'}.json`)
}

export function readPool(home, region) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(poolPath(home, region), 'utf8'))
  } catch {
    return { present: false, version: null, probes: {}, credits: {}, rotation: null }
  }
  if (!parsed || parsed.version !== 1 || typeof parsed.probes !== 'object') {
    return { present: true, version: parsed?.version ?? null, probes: {}, credits: {}, rotation: null, invalid: true }
  }
  return {
    present: true,
    version: parsed.version,
    probes: parsed.probes ?? {},
    credits: parsed.credits && typeof parsed.credits === 'object' ? parsed.credits : {},
    rotation: parsed.rotation && typeof parsed.rotation === 'object' ? parsed.rotation : null,
  }
}

/** One-line digest of a probe fact, whatever fields that measurement carries. */
export function describeProbe(probe) {
  if (!probe || typeof probe !== 'object') return '—'
  const parts = []
  for (const key of ['ok', 'status', 'latencyMs', 'ms', 'model', 'error', 'atMs']) {
    if (probe[key] === undefined || probe[key] === null) continue
    parts.push(`${key}=${typeof probe[key] === 'object' ? JSON.stringify(probe[key]).slice(0, 40) : probe[key]}`)
  }
  if (parts.length === 0) {
    const keys = Object.keys(probe).slice(0, 6)
    return keys.length > 0 ? `字段 ${keys.join(',')}` : '—'
  }
  return parts.join(' ')
}

export function describeCredits(entry) {
  if (!entry || typeof entry !== 'object') return '—'
  const credits = entry.credits
  if (credits === undefined) return '—'
  const text = typeof credits === 'object' ? JSON.stringify(credits) : String(credits)
  return text.slice(0, 60)
}

/** Pick the account with the largest last-known balance and record it as the pool rotation. */
export function rotatePool(home, region, accountId) {
  const path = poolPath(home, region)
  let document
  try {
    document = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return { ok: false, text: `没有可用的池状态文件：${path}` }
  }
  if (!document || document.version !== 1 || typeof document.probes !== 'object' || document.probes === null) {
    return { ok: false, text: '池状态文件版本不是 1，拒绝改写。' }
  }
  const candidates = [...new Set([...Object.keys(document.probes ?? {}), ...Object.keys(document.credits ?? {})])]
  if (candidates.length === 0) return { ok: false, text: '池里没有账号，先测一次模型再轮换。' }
  let chosen = accountId
  if (!chosen) {
    let best = null
    for (const id of candidates) {
      const value = Number(document.credits?.[id]?.credits?.total ?? document.credits?.[id]?.credits ?? NaN)
      if (Number.isFinite(value) && (best === null || value > best.value)) best = { id, value }
    }
    if (!best) {
      return { ok: false, text: '池里没有可用的余额读数，无法按余额选择；请传入 accountId 或先刷新一次余额。' }
    }
    chosen = best.id
  }
  if (!candidates.includes(chosen)) return { ok: false, text: `${chosen} 不在池里，可用账号：${candidates.map((id) => id.slice(0, 8)).join(', ')}` }
  try {
    mkdirSync(join(home, 'agh-connect-workbuddy'), { recursive: true, mode: 0o700 })
    const activePath = join(home, 'agh-connect-workbuddy', `active.${region === 'global' ? 'global' : 'cn'}.json`)
    const activeTemporary = `${activePath}.tmp-${process.pid}`
    writeFileSync(activeTemporary, `${JSON.stringify({ version: 1, accountId: chosen, atMs: Date.now() }, null, 2)}\n`, { mode: 0o600 })
    renameSync(activeTemporary, activePath)
    return { ok: true, text: `已把本插件当前账号记为 ${chosen.slice(0, 8)}（只写 agh-connect-workbuddy/active.${region}.json，不改动上游应用自己的池文件）。` }
  } catch (cause) {
    return { ok: false, text: `写入池状态失败：${cause.message}` }
  }
}

/** Record one measured probe/credits fact into this package pool store. */
export function recordPoolProbe(home, region, { accountId, ok, latencyMs, creditsTotal, nowMs = Date.now() }) {
  if (typeof accountId !== 'string' || accountId === '') return { ok: false, text: '账号 id 不能为空。' }
  const path = poolPath(home, region)
  const current = readPool(home, region)
  const probes = { ...(current.probes ?? {}) }
  const credits = { ...(current.credits ?? {}) }
  probes[accountId] = { ok: ok !== false, latencyMs: Number.isFinite(latencyMs) ? Number(latencyMs) : undefined, atMs: nowMs }
  if (Number.isFinite(creditsTotal)) credits[accountId] = { atMs: nowMs, credits: { total: Number(creditsTotal) } }
  const next = { version: 1, probes, credits, rotation: current.rotation ?? undefined }
  try {
    mkdirSync(join(home, 'agh-connect-workbuddy'), { recursive: true, mode: 0o700 })
    const temporary = `${path}.tmp-${process.pid}`
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporary, path)
    return { ok: true, accounts: Object.keys(probes).length }
  } catch (cause) {
    return { ok: false, text: `写入池状态失败：${cause.message}` }
  }
}

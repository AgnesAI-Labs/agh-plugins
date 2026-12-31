/**
 * Daily check-in for the domestic region, following `src/upstream.ts`.
 *
 * Endpoints (billing host, same credential family as credits):
 *   POST /v2/billing/meter/checkin-activity-status  (body {})
 *   POST /v2/billing/meter/daily-checkin
 *
 * The local day is recorded in `.workbuddy-daydone-checkin.<region>.json` so a
 * repeat call reports "already done today" instead of hitting the endpoint twice.
 * Only the domestic region has a check-in programme; `global` is reported as
 * unsupported rather than attempted.
 */

import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { GATEWAY, gatewayFetch, parseJson } from './upstream.mjs'

export const CHECKIN_STATUS_PATH = '/v2/billing/meter/checkin-activity-status'
export const CHECKIN_CLAIM_PATH = '/v2/billing/meter/daily-checkin'

function localDay() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

export function donePath(home, region) {
  return join(home, `.workbuddy-daydone-checkin.${region === 'global' ? 'global' : 'cn'}.json`)
}

export function readDone(home, region) {
  try {
    const parsed = JSON.parse(readFileSync(donePath(home, region), 'utf8'))
    return typeof parsed.day === 'string' ? parsed : null
  } catch {
    return null
  }
}

export function recordDone(home, region, day, payload) {
  const path = donePath(home, region)
  const temporary = `${path}.tmp-${process.pid}`
  try {
    writeFileSync(temporary, `${JSON.stringify({ version: 1, day, atMs: Date.now(), payload }, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporary, path)
    return true
  } catch {
    return false
  }
}

/** Status probe: POST {} and read the envelope the source documents. */
export async function checkinStatus(region, token) {
  if (region === 'global') return { ok: false, text: '国际版没有每日签到活动，未发起请求。' }
  const result = await gatewayFetch(GATEWAY.cn.billing + CHECKIN_STATUS_PATH, {
    token,
    region,
    method: 'POST',
    body: {},
    timeoutMs: 30_000,
  })
  if (!result.ok) return { ok: false, text: result.text }
  const envelope = parseJson(result.text)
  if (!envelope || typeof envelope !== 'object') return { ok: false, text: '签到状态响应不是 JSON。' }
  if (envelope.code !== 0) return { ok: false, text: `签到状态返回 code=${String(envelope.code)}：${String(envelope.msg ?? envelope.message ?? '')}` }
  const data = envelope.data && typeof envelope.data === 'object' ? envelope.data : {}
  return {
    ok: true,
    done: data.today_checked_in === true,
    active: data.active === true,
    streakDays: typeof data.streak_days === 'number' ? data.streak_days : null,
    dailyCredit: typeof data.daily_credit === 'number' ? data.daily_credit : null,
  }
}

export async function checkinClaim(region, token) {
  if (region === 'global') return { ok: false, text: '国际版没有每日签到活动，未发起请求。' }
  const result = await gatewayFetch(`${GATEWAY.cn.billing}${CHECKIN_CLAIM_PATH}`, {
    token,
    region,
    method: 'POST',
    body: {},
    timeoutMs: 60_000,
  })
  const envelope = parseJson(result.text)
  if (envelope && typeof envelope === 'object' && envelope.code !== undefined && envelope.code !== 0) {
    return { ok: false, text: `签到返回 code=${String(envelope.code)}：${String(envelope.msg ?? envelope.message ?? '')}` }
  }
  return { ok: true, text: result.text.slice(0, 600) }
}

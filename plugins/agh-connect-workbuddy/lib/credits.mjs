/**
 * Credit balance read, following `fetchCredits` in the source `upstream.ts`.
 *
 * Request: POST {billing}/v2/billing/meter/get-user-resource
 *   body { PageNumber: 1, PageSize: 100, ProductCode: 'p_tcaca', Status: [0, 3],
 *          PackageEndTimeRangeBegin: 'YYYY-MM-DD HH:mm:ss',
 *          PackageEndTimeRangeEnd:   'YYYY-MM-DD HH:mm:ss' }
 *
 * Response envelope: { code, msg, data: { Response: { Data: { Accounts: [...] } } } }
 *
 * Per-account rules copied from the source:
 *   - keep a row whose CapacityUnit is 'credits'/'credit'; when the row has no
 *     unit at all, keep it only when SubProductCode contains 'resource_points';
 *   - the remaining amount is `CycleCapacityRemain` when the row carries the
 *     cycle family, else `CapacityRemain`, with the `*Precise` string preferred;
 *   - CapacityType 4 is the monthly resource and is always kept; other rows are
 *     gifts and are dropped when exhausted or expired.
 */

import { GATEWAY, gatewayFetch, parseJson } from './upstream.mjs'

export const USER_RESOURCE_PATH = '/v2/billing/meter/get-user-resource'

function stamp(ms) {
  const date = new Date(ms)
  const pad = (value) => String(value).padStart(2, '0')
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  )
}

export function resourceBody(now = Date.now()) {
  return {
    PageNumber: 1,
    PageSize: 100,
    ProductCode: 'p_tcaca',
    Status: [0, 3],
    PackageEndTimeRangeBegin: stamp(now),
    PackageEndTimeRangeEnd: stamp(now + 365 * 101 * 24 * 3600 * 1000),
  }
}

/** `envelope.data.Response.Data.Accounts`, tolerating a short envelope. */
export function accountsOf(envelope) {
  const wrapper = envelope && typeof envelope.data === 'object' && envelope.data !== null ? envelope.data : {}
  const response = wrapper.Response && typeof wrapper.Response === 'object' ? wrapper.Response : {}
  const inner = response.Data && typeof response.Data === 'object' ? response.Data : {}
  if (Array.isArray(inner.Accounts)) return inner.Accounts
  if (Array.isArray(response.Accounts)) return response.Accounts
  return []
}

function precise(source, key) {
  const raw = source[`${key}Precise`]
  if (typeof raw === 'string' && raw !== '') {
    const value = Number.parseFloat(raw)
    if (Number.isFinite(value)) return value
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  return typeof source[key] === 'number' ? source[key] : 0
}

function parseDate(value) {
  if (typeof value !== 'string' || value === '') return undefined
  const ms = Date.parse(value.replace(' ', 'T'))
  return Number.isFinite(ms) ? ms : undefined
}

/** Sum the usable credits and describe the residual packages. */
export function summarizeAccounts(accounts, nowMs = Date.now()) {
  let total = 0
  let kept = 0
  let monthly = 0
  let dropped = 0
  let nearestExpiryMs
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (!account || typeof account !== 'object') continue
    const unitRaw = account.CapacityUnit
    const hasUnit = typeof unitRaw === 'string' && unitRaw.trim() !== ''
    const unit = hasUnit ? unitRaw.trim().toLowerCase() : ''
    const subProduct = typeof account.SubProductCode === 'string' ? account.SubProductCode.trim().toLowerCase() : ''
    const isCreditsUnit = unit === 'credits' || unit === 'credit'
    const isResourcePointsSubProduct = subProduct.includes('resource_points')
    if (hasUnit ? !isCreditsUnit : isResourcePointsSubProduct) {
      dropped += 1
      continue
    }
    const isMonthly = account.CapacityType === 4
    const hasCycle = account.CycleCapacityRemain !== undefined || account.CycleCapacityRemainPrecise !== undefined
    const remain = hasCycle ? precise(account, 'CycleCapacityRemain') : precise(account, 'CapacityRemain')
    const capped = remain < 0 ? 0 : remain
    const expiry = isMonthly ? undefined : parseDate(account.ExpiredTime) ?? parseDate(account.CycleEndTime)
    if (!isMonthly && (capped <= 0 || (expiry !== undefined && expiry <= nowMs))) {
      dropped += 1
      continue
    }
    total += capped
    kept += 1
    if (isMonthly) monthly += 1
    if (expiry !== undefined && (nearestExpiryMs === undefined || expiry < nearestExpiryMs)) nearestExpiryMs = expiry
  }
  return {
    total: Number(total.toFixed(2)),
    kept,
    monthly,
    dropped,
    nearestExpiryMs,
  }
}

export const ENTERPRISE_USAGE_PATH = '/billing/meter/get-enterprise-user-usage'

/**
 * Enterprise members read their credits from the enterprise table instead:
 * GET {billing}/billing/meter/get-enterprise-user-usage answers
 * { credit, limitNum, cycleResetTime } where `credit` is the amount SPENT, so the
 * remaining balance is limitNum - credit.
 */
export async function readEnterpriseCredits(token) {
  const result = await gatewayFetch(GATEWAY.cn.billing + ENTERPRISE_USAGE_PATH, { token, region: 'cn', timeoutMs: 30_000 })
  if (!result.ok) return { ok: false, text: result.text }
  const envelope = parseJson(result.text)
  if (!envelope || typeof envelope !== 'object') return { ok: false, text: '企业积分响应不是 JSON。' }
  if (envelope.code !== undefined && envelope.code !== 0) return { ok: false, text: `企业积分接口返回 code=${String(envelope.code)}` }
  const inner = envelope.data && typeof envelope.data === 'object' ? envelope.data : envelope
  const limit = Number(inner.limitNum)
  const spent = Number(inner.credit)
  if (!Number.isFinite(limit) || !Number.isFinite(spent)) return { ok: false, text: '企业积分响应缺少 limitNum / credit。' }
  const remain = Math.max(0, limit - spent)
  return { ok: true, total: Number(remain.toFixed(2)), kept: 1, monthly: 1, dropped: 0, enterprise: true, limitNum: limit, spent: Number(spent.toFixed(2)), cycleResetTime: typeof inner.cycleResetTime === 'string' ? inner.cycleResetTime : null }
}

export async function readCredits(region, token) {
  if (region === 'global') {
    return { ok: false, text: '国际版没有这套积分资源接口（get-user-resource 属国内版计费域），未发起请求。' }
  }
  const result = await gatewayFetch(`${GATEWAY.cn.billing}${USER_RESOURCE_PATH}`, {
    token,
    region,
    method: 'POST',
    body: resourceBody(),
    timeoutMs: 30_000,
  })
  if (!result.ok) return { ok: false, text: result.text }
  const envelope = parseJson(result.text)
  if (!envelope || typeof envelope !== 'object') return { ok: false, text: '积分响应不是 JSON。' }
  if (envelope.code !== undefined && envelope.code !== 0) {
    return { ok: false, text: `积分接口返回 code=${String(envelope.code)}：${String(envelope.msg ?? envelope.message ?? '')}` }
  }
  const accounts = accountsOf(envelope)
  if (accounts.length === 0) {
    return { ok: false, text: '积分响应里没有 Accounts 数组（envelope.data.Response.Data.Accounts）。' }
  }
  return { ok: true, ...summarizeAccounts(accounts) }
}

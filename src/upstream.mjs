const CN_BILLING_BASE = 'https://www.codebuddy.cn'
const GLOBAL_BILLING_BASE = 'https://www.workbuddy.ai'
const CODEBUDDY_BILLING_BASE = 'https://www.codebuddy.ai'
const CLIENT_UA = 'WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0'
const DESKTOP_UA = 'WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0'
const JSON_TIMEOUT_MS = 15_000

/** Inactive/limited check-in activity: not a fault, just "no activity today". */
const CHECKIN_INACTIVE_CODES = new Set([1001, 1002, 1003, 40901, 41000, 10001])
const CHECKIN_ALREADY_CODES = new Set([1001, 10001])

export function regionOf(domain) {
  const lowered = String(domain || '').trim().toLowerCase()
  if (lowered === '' ) return 'cn'
  if (
    lowered.endsWith('workbuddy.ai') ||
    lowered.endsWith('workbuddy.cc') ||
    lowered.endsWith('codebuddy.ai')
  ) {
    return 'global'
  }
  return 'cn'
}

/** Billing gateway for one credential. International tokens are bound to their own brand host. */
export function billingBase(credential) {
  const lowered = String(credential.domain || '').trim().toLowerCase()
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return CODEBUDDY_BILLING_BASE
  return regionOf(credential.domain) === 'global' ? GLOBAL_BILLING_BASE : CN_BILLING_BASE
}

function billingHeaders(credential) {
  const headers = {
    'Authorization': `Bearer ${credential.accessToken}`,
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    // Without these product-identity headers the billing endpoints treat the
    // request as "not sent by the client" and answer with a bare failure.
    'X-Product': 'SaaS',
    'X-Product-Code': 'workbuddy',
    'User-Agent': regionOf(credential.domain) === 'global' ? DESKTOP_UA : CLIENT_UA,
  }
  if (typeof credential.uid === 'string' && credential.uid !== '') headers['X-User-Id'] = credential.uid
  if (typeof credential.enterpriseId === 'string' && credential.enterpriseId !== '') {
    headers['X-Enterprise-Id'] = credential.enterpriseId
    headers['X-Tenant-Id'] = credential.enterpriseId
  }
  if (typeof credential.domain === 'string' && credential.domain !== '') headers['X-Domain'] = credential.domain
  return headers
}

async function readEnvelope(response) {
  const text = await response.text()
  if (response.status === 401 || response.status === 403) {
    const looksHtml = /^\s*</.test(text) || /text\/html/i.test(response.headers.get('content-type') || '')
    if (looksHtml) {
      throw Object.assign(
        new Error(
          `WorkBuddy 网关拒收了这个账号的登录状态（http ${response.status}）。` +
            '通常是桌面 App 里的登录已过期：在 App 里重新登录一次，再运行 xdpool_accounts。',
        ),
        { httpStatus: response.status, failureKind: 'gateway_html_rejection' },
      )
    }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`WorkBuddy 上游返回了非 JSON 内容（http ${response.status}）：${text.slice(0, 160)}`)
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`WorkBuddy 上游返回了意外的文档（http ${response.status}）`)
  }
  const rawCode = parsed.code
  const code = typeof rawCode === 'string' && rawCode.trim() !== '' ? Number(rawCode) : rawCode
  return {
    code: typeof code === 'number' && Number.isFinite(code) ? code : 0,
    msg: typeof parsed.msg === 'string' ? parsed.msg : '',
    data: 'data' in parsed ? parsed.data : undefined,
  }
}

function envelopeError(status, envelope) {
  return Object.assign(new Error(`WorkBuddy 上游返回 http ${status}：${String(envelope.msg).slice(0, 160)}`), {
    httpStatus: status,
    businessCode: envelope.code,
  })
}

function num(data, key) {
  return typeof data[key] === 'number' && Number.isFinite(data[key]) ? data[key] : 0
}

/** Today's check-in state for one account. Read-only: changes nothing upstream. */
export async function fetchCheckinStatus(credential, fetchImpl = fetch) {
  const response = await fetchImpl(`${billingBase(credential)}/v2/billing/meter/checkin-activity-status`, {
    method: 'POST',
    headers: billingHeaders(credential),
    body: '{}',
    signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
  })
  const envelope = await readEnvelope(response)
  if (response.ok && CHECKIN_INACTIVE_CODES.has(envelope.code)) {
    return { active: false, todayCheckedIn: false, streakDays: 0, dailyCredit: 0, todayCredit: 0, note: '当前无签到活动' }
  }
  if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
  const data = typeof envelope.data === 'object' && envelope.data !== null ? envelope.data : {}
  return {
    active: data.active === true,
    todayCheckedIn: data.today_checked_in === true,
    streakDays: num(data, 'streak_days'),
    dailyCredit: num(data, 'daily_credit'),
    todayCredit: num(data, 'today_credit'),
    isStreakDay: data.is_streak_day === true,
    nextStreakDay: num(data, 'next_streak_day'),
    streakBonusDays: num(data, 'streak_bonus_days'),
    streakBonusCredit: num(data, 'streak_bonus_credit'),
  }
}

/**
 * Claim today's check-in reward. "Already claimed" and "activity unavailable"
 * are answers, not failures: repeating the claim is the normal case.
 */
export async function claimDailyCheckin(credential, fetchImpl = fetch) {
  const response = await fetchImpl(`${billingBase(credential)}/v2/billing/meter/daily-checkin`, {
    method: 'POST',
    headers: billingHeaders(credential),
    body: '{}',
    signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
  })
  const envelope = await readEnvelope(response)
  const data = typeof envelope.data === 'object' && envelope.data !== null ? envelope.data : {}
  if (response.ok && (CHECKIN_ALREADY_CODES.has(envelope.code) || CHECKIN_INACTIVE_CODES.has(envelope.code))) {
    return {
      credit: 0,
      streakDays: num(data, 'streak_days'),
      isStreakDay: false,
      already: CHECKIN_ALREADY_CODES.has(envelope.code),
      unavailable: envelope.code !== 0,
      note: envelope.code === 0 ? '今日已签到' : envelope.msg || '当前无签到活动',
    }
  }
  if (!response.ok || envelope.code !== 0) {
    throw Object.assign(envelopeError(response.status, envelope), {
      unavailable: String(envelope.msg).includes('签到活动未开启或已过期'),
    })
  }
  return { credit: num(data, 'credit'), streakDays: num(data, 'streak_days'), isStreakDay: data.is_streak_day === true }
}

/** Readable one-line failure text for a single account. */
export function failureText(error) {
  const message = error instanceof Error ? error.message : String(error)
  if (error && error.unavailable) return '签到活动未开启（不是故障）'
  if (/fetch failed|ENOTFOUND|ECONN|EAI_AGAIN|timed out|aborted|network/i.test(message)) {
    return '网络不可达：本机现在连不上 WorkBuddy 计费网关'
  }
  return message.slice(0, 200)
}

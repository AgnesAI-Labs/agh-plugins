// Billing rules, peak/off-peak windows, tiers and multipliers for the token
// monitor. All money is per million tokens in the rule currency; no currency
// conversion ever happens here. Rates are never invented: an absent or
// incomplete rule makes the call `unpriced`.

export const OFFICIAL_FAMILY = ['deepseek', 'deepseek-official', 'deepseek-api-key', 'deepseek-account']

export function isOfficialProvider(provider) {
  return OFFICIAL_FAMILY.includes(provider)
}

export function displayProviderId(provider) {
  return isOfficialProvider(provider) ? 'deepseek-official' : provider
}

export function sameProviderFamily(left, right) {
  if (left === null || left === undefined || left === '') return true
  return left === right || (isOfficialProvider(left) && isOfficialProvider(right))
}

const rate = (input, cacheHit, output, peakFactor = 2) => ({
  offPeak: { input, cacheHit, output },
  peak: { input: input * peakFactor, cacheHit: cacheHit * peakFactor, output: output * peakFactor },
})

// China-time weekday peak windows: 09:00-12:00 and 14:00-18:00, minute of day,
// start inclusive and end exclusive. Sunday = 0.
const WEEKDAYS = [1, 2, 3, 4, 5]

function peakRule(model, prices) {
  return {
    model,
    enabled: true,
    currency: 'CNY',
    multiplier: 1,
    mode: 'peak',
    periods: [
      { days: WEEKDAYS, start: 9 * 60, end: 12 * 60 },
      { days: WEEKDAYS, start: 14 * 60, end: 18 * 60 },
    ],
    offPeak: prices.offPeak,
    peak: prices.peak,
  }
}

export const DEFAULT_BILLING_RULES = {
  version: 1,
  providers: [
    {
      provider: 'deepseek-official',
      enabled: true,
      models: [
        peakRule('deepseek-v4-flash', rate(1, 0.02, 4)),
        peakRule('deepseek-v4-flash-vision-exp', rate(1, 0.02, 4)),
        peakRule('deepseek-flash', rate(1, 0.02, 4)),
        peakRule('deepseek-v4-pro', rate(4.5, 0.15, 13.5)),
      ],
    },
  ],
}

export function emptyBillingRule(model) {
  return {
    model,
    enabled: true,
    currency: 'CNY',
    multiplier: 1,
    mode: 'fixed',
    fixed: { input: null, cacheHit: null, output: null },
    periods: [],
  }
}

export function resolveBillingProvider(rules, provider) {
  const list = Array.isArray(rules?.providers) ? rules.providers : []
  const explicit = list.find((entry) => entry.provider === provider)
  if (explicit) return { owner: explicit, source: 'explicit' }
  if (isOfficialProvider(provider)) {
    const official = list.find((entry) => entry.provider === 'deepseek-official')
    if (official) return { owner: official, source: 'official-family' }
  }
  return { owner: undefined, source: 'missing' }
}

// 2026 China statutory holidays that fall on weekdays; kept data-only so a
// holiday is billed at the off-peak rate like a weekend.
const STATUTORY_HOLIDAYS = new Set([
  '2026-01-01', '2026-01-02', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
  '2026-02-20', '2026-04-06', '2026-05-01', '2026-05-04', '2026-05-05', '2026-06-19',
  '2026-09-25', '2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-07',
])

const beijingClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false,
})
const beijingDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
})
const beijingWeekday = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', weekday: 'short' })
const WEEKDAY_INDEX = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

export function beijingDateKey(ts) {
  return beijingDay.format(ts)
}

export function beijingParts(ts) {
  const parts = beijingClock.formatToParts(ts)
  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? 0)
  const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? 0)
  return { minuteOfDay: hour * 60 + minute, weekday: WEEKDAY_INDEX.indexOf(beijingWeekday.format(ts)) }
}

export function isStatutoryHoliday(ts) {
  return STATUTORY_HOLIDAYS.has(beijingDateKey(ts))
}

export function isPeakMoment(ts, periods, holiday = isStatutoryHoliday(ts)) {
  if (holiday) return false
  const { minuteOfDay, weekday } = beijingParts(ts)
  if (weekday === 0 || weekday === 6) return false
  return (Array.isArray(periods) ? periods : []).some((period) =>
    Array.isArray(period.days) && period.days.includes(weekday)
    && Number.isFinite(period.start) && Number.isFinite(period.end)
    && minuteOfDay >= period.start && minuteOfDay < period.end)
}

function sameNumberOrNull(value) {
  return value === null || (typeof value === 'number' && Number.isFinite(value))
}

function tierList(rule, peak) {
  if (rule.mode === 'fixed') return Array.isArray(rule.tiers) ? rule.tiers : []
  const selected = peak ? rule.peakTiers : rule.offPeakTiers
  return Array.isArray(selected) ? selected : Array.isArray(rule.tiers) ? rule.tiers : []
}

function selectTier(tiers, contextTokens) {
  if (!Array.isArray(tiers)) return undefined
  return tiers.find((tier) => tier.maxInputTokens === null || contextTokens <= tier.maxInputTokens)
}

function rateFrom(source, base) {
  const input = source.input ?? base?.input ?? null
  const cacheHit = source.cacheHit ?? base?.cacheHit ?? null
  const cacheWriteRaw = source.cacheWrite === undefined ? base?.cacheWrite : source.cacheWrite
  const output = source.output ?? base?.output ?? null
  const cacheWrite = cacheWriteRaw === undefined || cacheWriteRaw === 'input' ? input : cacheWriteRaw
  return { input, cacheHit, cacheWrite, output }
}

export function validateRules(rules) {
  if (!rules || typeof rules !== 'object' || !Array.isArray(rules.providers)) {
    throw new Error('billing rules must contain a providers array')
  }
  for (const entry of rules.providers) {
    if (typeof entry.provider !== 'string' || !entry.provider.trim()) throw new Error('provider id is required')
    if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') throw new Error('provider enabled must be boolean')
    if (!Array.isArray(entry.models)) throw new Error('provider models must be an array')
    for (const modelRule of entry.models) {
      if (typeof modelRule.model !== 'string' || !modelRule.model.trim()) throw new Error('model id is required')
      if (!['fixed', 'peak'].includes(modelRule.mode)) throw new Error('rule mode must be fixed or peak')
      if (!(typeof modelRule.multiplier === 'number' && modelRule.multiplier > 0)) throw new Error('multiplier must be positive')
      if (!['CNY', 'USD'].includes(modelRule.currency ?? 'CNY')) throw new Error('currency must be CNY or USD')
    }
  }
  return rules
}

/**
 * Price one call. Returns frozen costs plus the exact rule identity and
 * settlement mode, or a priced:false decision with a reason.
 */
export function billUsage(snapshot, usage, provider, model, timestamp, options = {}) {
  const { owner } = resolveBillingProvider(snapshot, provider)
  const rule = owner?.models?.find((item) => item.model === model)
  const base = {
    cost: 0, costInput: 0, costCache: 0, costCacheRead: 0, costCacheWrite: 0, costOutput: 0,
    peak: false, priced: false, billingStatus: 'unpriced', modelMultiplier: rule?.multiplier ?? 1,
    billingRuleVersion: snapshot?.version ?? 0, currency: rule?.currency ?? 'CNY',
  }
  if (!owner || owner.enabled === false || rule?.enabled === false) {
    return { ...base, billingStatus: 'disabled', billingReason: owner?.enabled === false || rule?.enabled === false ? 'model-disabled' : 'rule-missing' }
  }
  if (!rule) return { ...base, billingReason: 'rule-missing' }
  const forcedPeak = typeof options.peak === 'boolean' ? options.peak : undefined
  const peak = rule.mode === 'peak' ? (forcedPeak ?? isPeakMoment(timestamp, rule.periods)) : false
  const contextTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
  const tier = selectTier(tierList(rule, peak), contextTokens)
  const selected = rule.mode === 'fixed' ? rule.fixed : (peak ? rule.peak : rule.offPeak) ?? rule.fixed
  const rate = rateFrom(tier ?? {}, selected)
  const needs = (tokens, value) => tokens === 0 || (value !== null && value !== undefined && Number.isFinite(value))
  if (!needs(usage.inputTokens, rate.input) || !needs(usage.cacheReadTokens, rate.cacheHit)
    || !needs(usage.cacheWriteTokens, rate.cacheWrite) || !needs(usage.outputTokens, rate.output)) {
    return { ...base, peak, billingReason: 'rate-missing' }
  }
  const multiplier = rule.multiplier
  const costInput = (usage.inputTokens / 1e6) * rate.input * multiplier
  const costCacheRead = (usage.cacheReadTokens / 1e6) * rate.cacheHit * multiplier
  const costCacheWrite = (usage.cacheWriteTokens / 1e6) * rate.cacheWrite * multiplier
  const costOutput = (usage.outputTokens / 1e6) * rate.output * multiplier
  const costCache = costCacheRead + costCacheWrite
  const cost = costInput + costCache + costOutput
  if (![costInput, costCacheRead, costCacheWrite, costOutput, cost].every((value) => Number.isFinite(value) && value >= 0)) {
    return { ...base, peak, billingReason: 'invalid-usage' }
  }
  const applied = {
    mode: rule.mode === 'fixed' ? 'fixed' : peak ? 'peak' : 'offPeak',
    ...(forcedPeak !== undefined && rule.mode === 'peak' ? { peakForced: forcedPeak } : {}),
    ...(tier ? { tierMax: tier.maxInputTokens } : {}),
    rate: { input: rate.input, cacheHit: rate.cacheHit, output: rate.output, cacheWrite: rate.cacheWrite },
  }
  return {
    cost, costInput, costCache, costCacheRead, costCacheWrite, costOutput, peak,
    priced: true, billingStatus: 'priced', modelMultiplier: multiplier, currency: rule.currency ?? 'CNY',
    billingRuleVersion: snapshot?.version ?? 0, billingApplied: applied,
    billingRule: rule,
  }
}

export function summarize(records, { range = 'all', now = Date.now(), provider } = {}) {
  const today = beijingDateKey(now)
  const start = range === 'today' ? today : range === '7d' ? shiftDay(today, -6) : range === '30d' ? shiftDay(today, -29) : null
  let calls = 0, totalTokens = 0, inputTokens = 0, cacheHitTokens = 0, cost = 0, costUsd = 0
  const days = new Set()
  for (const record of records) {
    if (!sameProviderFamily(provider, record.provider)) continue
    const day = beijingDateKey(record.timestamp)
    if (start && day < start) continue
    if (range === 'today' && day !== today) continue
    if (record.timestamp > now) continue
    calls += 1
    days.add(day)
    const tokens = record.inputTokens + record.cacheReadTokens + record.cacheWriteTokens + record.outputTokens
    totalTokens += tokens
    inputTokens += record.inputTokens
    cacheHitTokens += record.cacheReadTokens
    if (record.billingStatus === 'priced') {
      if (record.currency === 'USD') costUsd += record.cost
      else cost += record.cost
    }
  }
  return {
    range,
    calls,
    totalTokens,
    cacheHitTokens,
    cacheHitRate: inputTokens + cacheHitTokens > 0 ? cacheHitTokens / (inputTokens + cacheHitTokens) : 0,
    activeDays: days.size,
    spendCny: round(cost),
    ...(costUsd > 0 ? { spendUsd: round(costUsd) } : {}),
    costPer100mTokensCny: totalTokens > 0 ? round((cost / totalTokens) * 1e8) : null,
  }
}

function round(value) {
  return Math.round(value * 1e6) / 1e6
}

function shiftDay(date, days) {
  const [year, month, day] = date.split('-').map(Number)
  const shifted = new Date(Date.UTC(year, month - 1, day + days))
  return shifted.toISOString().slice(0, 10)
}

export { sameNumberOrNull }

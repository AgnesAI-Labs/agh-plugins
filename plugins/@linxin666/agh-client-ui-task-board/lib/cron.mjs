// Five-field cron rule parsing and next-fire computation.
//
// Rules follow Vixie semantics for the day fields: when both day-of-month and
// day-of-week are restricted, either one matching fires the rule; when only one
// is restricted, that one decides. The wall clock is read in an IANA zone, and
// instants that do not exist in that zone (a spring-forward gap) are skipped,
// while an ambiguous fall-back wall time fires once, at the earlier instant.

const FIELD_RANGES = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day-of-month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day-of-week', min: 0, max: 7 },
]

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const MAX_HORIZON_MINUTES = 366 * 24 * 60

export class CronError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CronError'
  }
}

function parseNumber(text, field) {
  if (!/^\d{1,2}$/.test(text)) throw new CronError(`${field.name} value "${text}" is not a number`)
  const value = Number(text)
  if (value < field.min || value > field.max) {
    throw new CronError(`${field.name} value ${value} is outside ${field.min}-${field.max}`)
  }
  return value
}

function expandPart(part, field, into) {
  const stepSplit = part.split('/')
  if (stepSplit.length > 2) throw new CronError(`${field.name} part "${part}" has more than one "/"`)
  const [rangeText, stepText] = stepSplit
  let step = 1
  if (stepText !== undefined) {
    if (!/^\d{1,2}$/.test(stepText)) throw new CronError(`${field.name} step "${stepText}" is not a number`)
    step = Number(stepText)
    if (step < 1) throw new CronError(`${field.name} step must be at least 1`)
  }
  let from
  let to
  if (rangeText === '*') {
    from = field.min
    to = field.max
  } else if (rangeText.includes('-')) {
    const bounds = rangeText.split('-')
    if (bounds.length !== 2) throw new CronError(`${field.name} range "${rangeText}" is malformed`)
    from = parseNumber(bounds[0], field)
    to = parseNumber(bounds[1], field)
    if (from > to) throw new CronError(`${field.name} range "${rangeText}" is reversed`)
  } else {
    from = parseNumber(rangeText, field)
    to = stepText === undefined ? from : field.max
  }
  for (let value = from; value <= to; value += step) into.add(value)
}

function parseField(text, field, { dowLastIsSunday = false } = {}) {
  const values = new Set()
  let star = false
  for (const rawPart of text.split(',')) {
    const part = rawPart.trim()
    if (part === '') throw new CronError(`${field.name} has an empty list item`)
    if (part === '*' || part.startsWith('*/')) star = true
    expandPart(part, field, values)
  }
  if (values.size === 0) throw new CronError(`${field.name} matches no value`)
  if (dowLastIsSunday && values.has(7)) {
    values.delete(7)
    values.add(0)
  }
  return { values, star: star && text.trim() === '*' }
}

export function parseCron(expression) {
  if (typeof expression !== 'string') throw new CronError('cron expression must be a string')
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) {
    throw new CronError(`cron expression needs 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}`)
  }
  const minutes = parseField(fields[0], FIELD_RANGES[0])
  const hours = parseField(fields[1], FIELD_RANGES[1])
  const dom = parseField(fields[2], FIELD_RANGES[2])
  const months = parseField(fields[3], FIELD_RANGES[3])
  const dow = parseField(fields[4], FIELD_RANGES[4], { dowLastIsSunday: true })
  return {
    expression: fields.join(' '),
    minutes: minutes.values,
    hours: hours.values,
    dom: dom.values,
    months: months.values,
    dow: dow.values,
    domStar: dom.star,
    dowStar: dow.star,
  }
}

const formatterCache = new Map()

function zoneFormatter(timeZone) {
  const cached = formatterCache.get(timeZone)
  if (cached) return cached
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  formatterCache.set(timeZone, formatter)
  return formatter
}

export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || timeZone.trim() === '') return false
  try {
    zoneFormatter(timeZone.trim())
    return true
  } catch {
    return false
  }
}

function zoneParts(instant, formatter) {
  const whole = Math.floor(instant / 1000) * 1000
  const parts = formatter.formatToParts(new Date(whole))
  const picked = {}
  for (const part of parts) {
    if (part.type !== 'literal') picked[part.type] = part.value
  }
  return {
    year: Number(picked.year),
    month: Number(picked.month) - 1,
    day: Number(picked.day),
    hour: Number(picked.hour) % 24,
    minute: Number(picked.minute),
    second: Number(picked.second),
  }
}

/** Offset of the zone at that instant, in milliseconds east of UTC. */
function zoneOffset(instant, formatter) {
  const parts = zoneParts(instant, formatter)
  const asUtc = Date.UTC(parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second)
  return asUtc - Math.floor(instant / 1000) * 1000
}

/**
 * The instant whose wall clock in the zone reads exactly `localMs`, or null when
 * that wall time does not exist (a spring-forward gap). The offsets of the
 * surrounding day are probed, and among the offsets that reproduce the wall
 * time exactly the earliest instant wins, which is the single firing an
 * ambiguous fall-back wall time gets.
 */
export function instantForLocal(localMs, timeZone) {
  const formatter = zoneFormatter(timeZone)
  const offsets = new Set([
    zoneOffset(localMs - DAY_MS, formatter),
    zoneOffset(localMs, formatter),
    zoneOffset(localMs + DAY_MS, formatter),
  ])
  const target = Math.floor(localMs / 1000) * 1000
  let earliest
  for (const offset of offsets) {
    const candidate = localMs - offset
    if (zoneOffset(candidate, formatter) !== offset) continue
    const parts = zoneParts(candidate, formatter)
    const wall = Date.UTC(parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second)
    if (wall !== target) continue
    if (earliest === undefined || candidate < earliest) earliest = candidate
  }
  return earliest === undefined ? null : earliest
}

function localDayKey(localMs) {
  return Math.floor(localMs / DAY_MS)
}

/**
 * First fire instant strictly after `afterMs`, or undefined when the rule does
 * not fire within a year.
 */
export function nextFireAfter(rule, afterMs, timeZone) {
  const formatter = zoneFormatter(timeZone)
  const now = Number.isFinite(afterMs) ? afterMs : Date.now()
  // Scan the rule's wall clock, not UTC instants: every candidate is a local
  // wall time, and only a matching one is resolved to a real instant. Nothing
  // is cached across candidates, so a DST switch cannot shift the result.
  const firstInstant = now + MINUTE_MS
  let localMs = Math.ceil((firstInstant + zoneOffset(firstInstant, formatter)) / MINUTE_MS) * MINUTE_MS
  let dayKey = null
  let dayMonth = 0
  let dayOfMonth = 0
  for (let step = 0; step < MAX_HORIZON_MINUTES; step += 1) {
    const key = localDayKey(localMs)
    if (key !== dayKey) {
      const day = new Date(key * DAY_MS)
      dayMonth = day.getUTCMonth() + 1
      dayOfMonth = day.getUTCDate()
      dayKey = key
    }
    const minuteOfHour = Math.floor(localMs / MINUTE_MS) % 60
    const hourOfDay = Math.floor(localMs / HOUR_MS) % 24
    const dayOfWeek = (((key % 7) + 7) % 7 + 4) % 7
    if (
      rule.minutes.has(minuteOfHour) &&
      rule.hours.has(hourOfDay) &&
      rule.months.has(dayMonth) &&
      dayMatches(rule, dayOfMonth, dayOfWeek)
    ) {
      const instant = instantForLocal(localMs, timeZone)
      // A null instant is a wall time the zone skips; it never fires.
      if (instant !== null && instant > now) return instant
    }
    localMs += MINUTE_MS
  }
  return undefined
}

function dayMatches(rule, dayOfMonth, dayOfWeek) {
  const domMatch = rule.dom.has(dayOfMonth)
  const dowMatch = rule.dow.has(dayOfWeek)
  if (!rule.domStar && !rule.dowStar) return domMatch || dowMatch
  if (!rule.domStar) return domMatch
  if (!rule.dowStar) return dowMatch
  return true
}

export function describeZoneOffset(instant, timeZone) {
  const offset = zoneOffset(instant, zoneFormatter(timeZone))
  const sign = offset < 0 ? '-' : '+'
  const total = Math.abs(Math.round(offset / MINUTE_MS))
  const hours = String(Math.floor(total / 60)).padStart(2, '0')
  const minutes = String(total % 60).padStart(2, '0')
  return `UTC${sign}${hours}:${minutes}`
}

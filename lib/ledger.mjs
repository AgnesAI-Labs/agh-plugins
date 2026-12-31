// 用量账本：读取 usage.json / usage-archive.json / 旧版账本文件，按「币种 + 记账本」汇总。
//
// 记账口径沿用上游 accounting.mjs：
//   · 金额以 1e-8 为单位做定点整数运算；
//   · 账本按 scope-currency 分本，换 key 就是换一本；
//   · 同一天的合计只在**同币种、观测窗口不重叠**的本之间合并，重叠的窗口不叠加；
//   · 观测起点或终点离当日边界超过 10 分钟的日子标记为部分数据。

import { readFileSync, existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

const SCALE = 100000000
const ACCOUNTING_VERSION = 1
const PARTIAL_GAP_MS = 10 * 60 * 1000

export function beijingDay(time = Date.now()) {
  const d = new Date(Number(time) + 8 * 3600000)
  if (!Number.isFinite(d.getTime())) throw new Error('无效的观测时间')
  return d.toISOString().slice(0, 10)
}

export function preciseMoney(units) {
  const n = Number(units) / SCALE
  return Number.isFinite(n) ? n : 0
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function observedUnits(row) {
  const c = row && row.correction
  const units = c ? Number(c.amountUnits) + Number(row.debitUnits) - Number(c.debitUnits) : Number(row?.debitUnits)
  return Number.isFinite(units) ? units : 0
}

/* ------------------------------ 读取与合并 ------------------------------ */

// 目录里可能同时存在新账本、归档账本和旧版文件；全部参与汇总，并各自标记来源。
export function loadLedgers(dir) {
  // 只读插件自己的三个账本文件：state.json（内核写入）、usage-archive.json（归档）、
  // usage.json（旧版）；不扫描宿主 home。
  const out = []
  for (const [name, kind] of [
    ['state.json', 'current'],
    ['usage-archive.json', 'archive'],
    ['usage.json', 'legacy'],
  ]) {
    const file = path.join(dir, name)
    const ledger = readJson(file)
    if (ledger && typeof ledger === 'object') out.push({ file, ledger, kind })
  }
  return out
}

export function booksOf(ledger) {
  const a = ledger && ledger.accounting
  if (!a || a.version !== ACCOUNTING_VERSION || !a.books || typeof a.books !== 'object') return []
  const out = []
  for (const scope of Object.keys(a.books)) {
    const book = a.books[scope]
    if (!book || !book.days || typeof book.days !== 'object') continue
    out.push({
      scope,
      currency: String(book.currency || 'CNY').toUpperCase(),
      active: scope === a.active,
      lastAt: Number(book.lastAt) || 0,
      days: book.days,
    })
  }
  return out
}

// 旧账本只有 history{day: amount}，没有观测窗口，按「无窗口」单独成一组。
export function legacyHistoryOf(ledger) {
  const history = ledger && typeof ledger.history === 'object' && ledger.history ? ledger.history : null
  if (!history) return []
  const out = []
  for (const [day, amount] of Object.entries(history)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
    const n = Number(amount)
    if (!Number.isFinite(n)) continue
    out.push({ day, units: Math.round(n * SCALE) })
  }
  return out
}

/* ------------------------------ 汇总 ------------------------------ */

function partialOf(day, firstAt, lastAt, now) {
  const start = Date.parse(day + 'T00:00:00+08:00')
  if (!Number.isFinite(start)) return { partial: true, reason: '日期无法解析' }
  const end = start + 86400000
  const reasons = []
  if (!Number.isFinite(firstAt)) reasons.push('没有观测起点')
  else if (firstAt - start > PARTIAL_GAP_MS) reasons.push(`从 ${new Date(firstAt + 8 * 3600000).toISOString().slice(11, 16)} 才开始观测`)
  if (now >= end) {
    if (!Number.isFinite(lastAt)) reasons.push('没有观测终点')
    else if (end - lastAt > PARTIAL_GAP_MS) reasons.push(`到 ${new Date(lastAt + 8 * 3600000).toISOString().slice(11, 16)} 之后就不再观测`)
  }
  return { partial: reasons.length > 0, reason: reasons.join('；') }
}

// 同币种、窗口不重叠才叠加；重叠的窗口单独列出，不计入合计。
function mergeWindows(rows) {
  const sorted = rows.slice().sort((a, b) => (a.firstAt || 0) - (b.firstAt || 0))
  const accepted = []
  const overlapped = []
  for (const row of sorted) {
    if (row.firstAt == null || row.lastAt == null) {
      overlapped.push({ ...row, overlapReason: '缺少观测窗口' })
      continue
    }
    const index = accepted.findIndex((a) => row.firstAt <= a.lastAt && a.firstAt <= row.lastAt)
    if (index === -1) {
      accepted.push(row)
      continue
    }
    // 上游 mergeBookSpend：窗口重叠时取较大者，而不是把这一段丢掉。
    const clash = accepted[index]
    overlapped.push({ ...row, overlapReason: `与 ${clash.scope} 的观测窗口重叠，取较大者` })
    accepted[index] = row.units > clash.units ? row : clash
  }
  const units = accepted.reduce((sum, row) => sum + row.units, 0)
  return { units, accepted, overlapped }
}

export function summarize(sources, { days = 7, now = Date.now() } = {}) {
  const byDayCurrency = new Map()
  const ensure = (day, currency) => {
    const key = day + '|' + currency
    if (!byDayCurrency.has(key)) byDayCurrency.set(key, { day, currency, rows: [], legacyUnits: 0, sources: new Set() })
    return byDayCurrency.get(key)
  }

  for (const source of sources) {
    for (const book of booksOf(source.ledger)) {
      for (const [day, row] of Object.entries(book.days)) {
        if (!row || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
        const bucket = ensure(day, book.currency)
        bucket.rows.push({
          scope: book.scope,
          active: book.active,
          units: observedUnits(row),
          debitUnits: Number(row.debitUnits) || 0,
          creditUnits: Number(row.creditUnits) || 0,
          creditedUnits: row.correction ? Number(row.correction.creditUnits) || 0 : 0,
          firstAt: Number.isFinite(Number(row.firstAt)) ? Number(row.firstAt) : null,
          lastAt: Number.isFinite(Number(row.lastAt)) ? Number(row.lastAt) : null,
        })
        bucket.sources.add(source.kind)
      }
    }
    for (const row of legacyHistoryOf(source.ledger)) {
      const currency = String(source.ledger.currency || 'CNY').toUpperCase()
      const bucket = ensure(row.day, currency)
      bucket.legacyUnits += row.units
      bucket.sources.add('legacy-history')
    }
  }

  const allDays = Array.from(new Set(Array.from(byDayCurrency.values()).map((b) => b.day))).sort()
  const keep = new Set(allDays.slice(-Math.max(1, days)))
  const out = []
  for (const bucket of byDayCurrency.values()) {
    if (!keep.has(bucket.day)) continue
    const merged = mergeWindows(bucket.rows)
    const units = merged.units + bucket.legacyUnits
    const firstAt = merged.accepted.reduce((min, r) => (r.firstAt != null && (min === null || r.firstAt < min) ? r.firstAt : min), null)
    const lastAt = merged.accepted.reduce((max, r) => (r.lastAt != null && (max === null || r.lastAt > max) ? r.lastAt : max), null)
    const partial = merged.accepted.length ? partialOf(bucket.day, firstAt, lastAt, now) : { partial: true, reason: '只有旧版汇总，没有观测窗口' }
    const needsReview = merged.accepted.some((r) => r.creditUnits > r.creditedUnits)
    out.push({
      day: bucket.day,
      currency: bucket.currency,
      amount: preciseMoney(units),
      books: merged.accepted.length,
      overlapped: merged.overlapped,
      legacy: bucket.legacyUnits !== 0,
      partial: partial.partial,
      partialReason: partial.reason,
      needsReview,
      sources: Array.from(bucket.sources).sort(),
      firstAt,
      lastAt,
    })
  }
  out.sort((a, b) => (a.day === b.day ? a.currency.localeCompare(b.currency) : a.day < b.day ? 1 : -1))
  return out
}

export function totals(rows) {
  const byCurrency = new Map()
  for (const row of rows) {
    byCurrency.set(row.currency, (byCurrency.get(row.currency) || 0) + Math.round(row.amount * SCALE))
  }
  return Array.from(byCurrency.entries()).map(([currency, units]) => ({ currency, amount: preciseMoney(units) }))
}

// 观察与落盘：上游 observeBalance 的最小移植。
//
// 一次余额观测 = 一条样本：下降记消费、上升记到账；按北京时间自然日切分；
// 金额以 1e-8 为单位的定点整数保存（与上游 accounting.mjs 同口径）。
// 只写插件自己的 <data>/state.json，不读宿主其它文件。

import { readFileSync, existsSync, mkdirSync, writeFileSync, renameSync } from 'node:fs'
import path from 'node:path'
import { beijingDay, loadLedgers, summarize } from './ledger.mjs'
import { allModels, executeBalance } from './balance.mjs'

const SCALE = 100000000

export function readState(dir) {
  try {
    return JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8'))
  } catch {
    return null
  }
}


// 原子写下 state.json：成功与失败两条路径共用，失败也要能落盘。
export function writeState(dir, state) {
  try {
    mkdirSync(dir, { recursive: true })
    const file = path.join(dir, "state.json")
    const tmp = file + ".tmp"
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 })
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

// 提醒阈值来自 usage.json 的 alert.below / budget.amount（用户真正配置的那一份）；
// 缺失或非法时回退到上游默认值 5 / 10。
export function readReminderSettings(dir) {
  let usage = null
  try {
    usage = JSON.parse(readFileSync(path.join(dir, "usage.json"), "utf8"))
  } catch {
    usage = null
  }
  const alert = usage && usage.alert && typeof usage.alert === "object" ? usage.alert : {}
  const budget = usage && usage.budget && typeof usage.budget === "object" ? usage.budget : {}
  const below = Number(alert.below)
  const amount = Number(budget.amount)
  return {
    below: Number.isFinite(below) ? below : 5,
    budget: Number.isFinite(amount) ? amount : 10,
    source: usage ? "usage.json" : "defaults",
  }
}

export function observe(dir, model, result, at = Date.now()) {
  const state = readState(dir) || { accounting: { version: 1, active: '', books: {} }, reminders: [] }
  const balances = Array.isArray(result.balances) ? result.balances : []
  const currency = String((balances[0] && balances[0].currency) || result.currency || model.currency || 'CNY').toUpperCase()
  const amount = Number(balances.length ? balances[0].amount : result.remaining)
  if (!Number.isFinite(amount)) return state

  const scope = String(model.id || 'default')
  const key = scope + '-' + currency
  const accounting = state.accounting && state.accounting.version === 1 ? state.accounting : { version: 1, active: key, books: {} }
  accounting.books = accounting.books || {}
  accounting.books[key] = accounting.books[key] || { currency, days: {}, lastAt: 0 }
  const book = accounting.books[key]
  if (book.lastAt && at <= book.lastAt) return state
  accounting.active = key

  const day = beijingDay(at)
  const units = Math.round(amount * SCALE)
  const row = book.days[day]
  if (!row) {
    book.days[day] = { day, firstAt: at, lastAt: at, openingUnits: units, lastUnits: units, debitUnits: 0, creditUnits: 0, revision: 0, correction: null }
  } else {
    const delta = row.lastUnits - units
    if (delta > 0) row.debitUnits += delta
    if (delta < 0) row.creditUnits -= delta
    row.lastUnits = units
    row.lastAt = at
    row.revision = Number(row.revision || 0) + 1
  }
  book.lastAt = at
  state.accounting = accounting
  state.balance = { amount, currency }
  state.updatedAt = at

  const todayRow = book.days[day]
  const spent = Number((todayRow && todayRow.debitUnits) || 0) / SCALE
  const settings = readReminderSettings(dir)
  const reminders = []
  if (amount < settings.below) reminders.push("余额低于 " + settings.below + " " + currency)
  if (spent > settings.budget) reminders.push("今日已观测消费 " + spent.toFixed(2) + " " + currency + " 超过预算 " + settings.budget)
  state.reminders = reminders
  // 把生效中的阈值一并记下，snapshot() 与客户端看到的就是真正在用的值。
  state.alert = { below: settings.below, low: reminders.length > 0 }
  state.budget = { amount: settings.budget }
  state.thresholdSource = settings.source
  state.lastError = null

  writeState(dir, state)
  return state
}

export function snapshot(dir) {
  const state = readState(dir)
  if (!state) return { ok: false, balance: null, today: null, reminders: [] }
  const rows = summarize(loadLedgers(dir), { days: 1, now: Date.now() })
  const today = beijingDay()
  const row = rows.find((r) => r.day === today) || null
  return {
    ok: true,
    balance: state.balance || null,
    today: row ? { amount: row.amount, currency: row.currency, partial: row.partial, reason: row.partialReason } : null,
    alert: {
      below: Number((state.alert && state.alert.below) || 5),
      budget: Number((state.budget && state.budget.amount) || 10),
      low: Boolean(state.reminders && state.reminders.length),
      source: state.thresholdSource || 'defaults',
    },
    reminders: Array.isArray(state.reminders) ? state.reminders : [],
    lastError: state.lastError || null,
    updatedAt: state.updatedAt || null,
  }
}

// 选模型：api.json 里的 active 优先，其次第一个模型，最后才是内置 DeepSeek 模板。
// 用户只配了 modelgo/openrouter 时，不应该拿一个没设过密钥的 DeepSeek 模型去轮询。
export function pickModel(registry) {
  const models = allModels(registry)
  const wanted = String((registry && registry.active) || '').trim()
  if (wanted) {
    const hit = models.find((m) => String(m.id) === wanted)
    if (hit) return hit
  }
  const custom = models.find((m) => !m.builtin)
  return custom || models[0]
}

export async function observeOnce(dir, ctx, registry) {
  const model = pickModel(registry)
  try {
    return observe(dir, model, await executeBalance(model, ctx || {}))
  } catch (err) {
    // 拿不到读数时也要留下“为什么没数据”，否则工具只能报空账本。
    const previous = readState(dir)
    const state = previous && typeof previous === "object" ? previous : { accounting: { version: 1, active: "", books: {} }, reminders: [] }
    state.lastError = {
      model: model && model.id ? model.id : "unknown",
      at: Date.now(),
      message: err instanceof Error ? err.message : String(err),
    }
    writeState(dir, state)
    return state
  }
}

export { existsSync }

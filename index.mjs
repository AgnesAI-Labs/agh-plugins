// Agnes community plugin — token usage, cost and budget monitor.
//
// Port of the upstream token monitor's agent-facing behavior onto Agnes native
// surfaces:
//   - tools        billing get/update, balance get/update, usage record/summary,
//                  budget set
//   - projections  `token-cost` folds `assistant/message` usage automatically
//                  (no manual collection step) and prices each call with the
//                  active rules: fixed or peak/off-peak periods, tiers,
//                  multiplier, provider-family inheritance
//   - hooks        turn_end recomputes budget alerts and records them in the
//                  plugin event log
//   - slots        status.line shows today's spend and budget state
//   - skills       token-monitor operator guide
//
// A provider statement/network balance query needs a configured endpoint; when
// none is configured the tool reports the local ledger honestly instead of
// inventing a balance. No host home directory is read or written: state is kept
// in the host-owned plugin store (capabilities.store) and in memory.

import { readFileSync } from 'node:fs'
import { billUsage, DEFAULT_BILLING_RULES, emptyBillingRule, resolveBillingProvider, summarize, beijingDateKey, isPeakMoment, validateRules } from './lib/billing.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const MAX_RECORDS = 5000

const clone = (value) => JSON.parse(JSON.stringify(value))
const nowMs = () => Date.now()

const state = {
  rules: clone(DEFAULT_BILLING_RULES),
  revision: 0,
  budget: { dailyBudgetCny: 10, monthlyBudgetCny: null, enabled: true },
  balances: {},
  records: [],
  alerts: [],
  seen: new Set(),
  lastPeak: false,
  lastCacheRead: 0,
  cached: false,
}

/* ------------------------------- schemas ------------------------------- */

const obj = (properties, required = []) => ({ [Kind]: 'Object', type: 'object', properties, required, additionalProperties: false })
const str = (description) => ({ [Kind]: 'String', type: 'string', description })
const int = (description, extra = {}) => ({ [Kind]: 'Number', type: 'integer', minimum: 0, description, ...extra })
const num = (description, extra = {}) => ({ [Kind]: 'Number', type: 'number', minimum: 0, description, ...extra })
const bool = (description) => ({ [Kind]: 'Boolean', type: 'boolean', description })
const objFree = (description) => ({ [Kind]: 'Object', type: 'object', additionalProperties: true, description })
const arr = (items, description) => ({ [Kind]: 'Array', type: 'array', items, description })
const nullableNum = (description) => ({ [Kind]: 'Union', anyOf: [{ [Kind]: 'Number', type: 'number', description }, { [Kind]: 'Null', type: 'null' }] })

const READ = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }
const WRITE = { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false }

const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] })
const failed = (code, message, hint) => ({
  content: [{ type: 'text', text: `${code}: ${message}${hint ? `\n${hint}` : ''}` }],
  isError: true,
})

/* ------------------------------ persistence ---------------------------- */

let storeRef

function storeOf(ctx) {
  let store
  try {
    store = ctx && ctx.store
  } catch {
    // The plugin apply context has no store facet; only tool invocations do.
    store = undefined
  }
  if (store && typeof store.get === 'function') {
    storeRef = store
    return store
  }
  return undefined
}

// Tool invocations receive the host-owned store; the projection does not. The
// projection reuses the most recent invocation store so saved rules still apply
// to automatically captured calls in the same host process.
function hydrateFromMemory(force = false) {
  return storeRef ? hydrate({ store: storeRef }, { force }) : false
}

// `force` re-reads the host store instead of trusting the first successful
// hydrate, so a caller can observe rows written by another session.
function hydrate(ctx, { force = false } = {}) {
  const store = storeOf(ctx)
  if (!store) return false
  if (state.cached && !force) return true
  state.cached = true
  try {
    const rules = store.get('billing')
    if (rules && Array.isArray(rules.providers)) {
      validateRules(rules)
      state.rules = rules
      state.revision = Number.isSafeInteger(store.get('billingRevision')) ? store.get('billingRevision') : 0
    } else if (force) {
      state.rules = clone(DEFAULT_BILLING_RULES)
      state.revision = 0
    }
    const budget = store.get('budget')
    if (budget && typeof budget === 'object') state.budget = { ...state.budget, ...budget }
    const balances = store.get('balances')
    if (balances && typeof balances === 'object') state.balances = balances
    else if (force) state.balances = {}
    return true
  } catch {
    // A corrupt row must not stop the plugin; defaults stay active until the
    // next successful update overwrites the row.
    return false
  }
}

function persist(toolCtx, key, value) {
  const store = storeOf(toolCtx)
  if (!store || typeof store.set !== 'function') return false
  try {
    store.set(key, value)
    return true
  } catch {
    return false
  }
}

/* ------------------------------- ledger -------------------------------- */

function addRecord(record) {
  const key = `${record.sessionId}:${record.seq ?? ''}:${record.model}:${record.timestamp}`
  if (state.seen.has(key)) return false
  state.seen.add(key)
  if (state.seen.size > MAX_RECORDS * 2) state.seen.clear()
  state.records.push(record)
  if (state.records.length > MAX_RECORDS) state.records.splice(0, state.records.length - MAX_RECORDS)
  return true
}

function priceCall({ sessionId, seq, turn, step, timestamp, provider, model, usage, peak }) {
  const decision = billUsage(state.rules, usage, provider, model, timestamp, typeof peak === 'boolean' ? { peak } : undefined)
  const record = {
    sessionId: String(sessionId || 'unknown'),
    ...(Number.isSafeInteger(seq) ? { seq } : {}),
    turn: Number.isSafeInteger(turn) ? turn : 0,
    step: Number.isSafeInteger(step) ? step : 0,
    timestamp,
    provider,
    model,
    inputTokens: usage.inputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.cacheWriteTokens ?? 0,
    outputTokens: usage.outputTokens,
    reasoningTokens: usage.reasoningTokens ?? 0,
    costInput: decision.costInput,
    costCache: decision.costCache,
    costCacheRead: decision.costCacheRead,
    costCacheWrite: decision.costCacheWrite,
    costOutput: decision.costOutput,
    cost: decision.cost,
    peak: decision.peak,
    currency: decision.currency,
    billingStatus: decision.billingStatus,
    billingReason: decision.billingReason,
    modelMultiplier: decision.modelMultiplier,
    ...(typeof peak === 'boolean' ? { peakForced: peak } : {}),
  }
  addRecord(record)
  if (decision.peak && !state.lastPeak) {
    state.alerts.push({ kind: 'peak-entry', at: timestamp, model, provider })
  }
  if (decision.currency === 'CNY') {
    const today = beijingDateKey(timestamp)
    const spend = todaySpend(today)
    const budget = Number(state.budget.dailyBudgetCny)
    if (state.budget.enabled !== false && Number.isFinite(budget) && budget > 0 && spend >= budget) {
      const already = state.alerts.some((alert) => alert.kind === 'budget-exceeded' && alert.date === today)
      if (!already) state.alerts.push({ kind: 'budget-exceeded', date: today, budget, spend })
    }
  }
  state.lastPeak = decision.peak
  state.lastCacheRead = record.cacheReadTokens
  return record
}

function todaySpend(date = beijingDateKey(nowMs())) {
  return state.records.reduce((sum, record) => (
    record.billingStatus === 'priced' && record.currency !== 'USD' && beijingDateKey(record.timestamp) === date
      ? sum + record.cost : sum), 0)
}

function monthSpend() {
  const month = beijingDateKey(nowMs()).slice(0, 7)
  return state.records.reduce((sum, record) => (
    record.billingStatus === 'priced' && record.currency !== 'USD' && beijingDateKey(record.timestamp).startsWith(month)
      ? sum + record.cost : sum), 0)
}

/* ------------------------------- pricing ------------------------------- */

function groups(filter = {}) {
  const owners = state.rules.providers
  const rows = []
  for (const owner of owners) {
    if (filter.provider && owner.provider !== filter.provider && !(owner.provider === 'deepseek-official' && resolveBillingProvider(state.rules, filter.provider).owner === owner)) continue
    for (const model of owner.models) {
      if (filter.model && model.model !== filter.model) continue
      rows.push({
        provider: owner.provider,
        providerEnabled: owner.enabled !== false,
        model: model.model,
        currency: model.currency ?? 'CNY',
        enabled: model.enabled !== false,
        hasRule: true,
        mode: model.mode,
        multiplier: model.multiplier,
        rule: model,
      })
    }
  }
  return rows
}

/* -------------------------------- tools -------------------------------- */

const billingGetParameters = obj({
  provider: str('Optional exact provider id.'),
  model: str('Optional exact model id; provide provider too.'),
})

const billingUpdateParameters = obj({
  provider: str('Exact provider id from token_monitor_billing_get.'),
  model: str('Exact model id from token_monitor_billing_get.'),
  expectedRevision: int('Revision returned by token_monitor_billing_get.'),
  providerEnabled: bool('Explicit provider-wide billing switch.'),
  patch: objFree('Partial rule: currency, enabled, multiplier, mode (fixed|peak), fixed, peak, offPeak, periods, tiers, peakTiers, offPeakTiers.'),
}, ['provider', 'model', 'expectedRevision', 'patch'])

const balanceGetParameters = obj({
  provider: str('Optional provider/account id to select one balance entry.'),
  refresh: bool('Re-read the plugin store so balances recorded in another session become visible. This plugin never performs a live provider statement query; statementEndpointConfigured only reports whether that account has a statement path recorded.'),
})

const balanceUpdateParameters = obj({
  provider: str('Provider or account id, for example deepseek-official.'),
  currency: str('CNY or USD.'),
  totalBalance: num('Total remaining balance in the entry currency.'),
  grantedBalance: num('Granted portion of the balance.'),
  toppedUpBalance: num('Topped-up portion of the balance.'),
  isAvailable: bool('Whether the provider reports the account as usable.'),
  windows: arr(objFree('Rolling quota window: label, used, total, optional resetAt (epoch ms).'), 'Optional rolling usage windows.'),
  statementEndpoint: str('Optional statement path recorded for reference, for example /user/balance. Stored only; this plugin never calls it.'),
}, ['provider', 'currency', 'totalBalance'])

const usageRecordParameters = obj({
  sessionId: str('Session or import batch identifier.'),
  provider: str('Provider id used for pricing.'),
  model: str('Exact model id.'),
  inputTokens: int('Uncached input tokens.'),
  cacheReadTokens: int('Cached input tokens.'),
  cacheWriteTokens: int('Cache write tokens.'),
  outputTokens: int('Output tokens, reasoning included.'),
  reasoningTokens: int('Informational reasoning tokens, already inside outputTokens.'),
  timestamp: int('Call time in epoch milliseconds; defaults to now.'),
  peak: bool('Force peak (true) or off-peak (false) pricing for this call instead of the rule time window; only valid for peak-mode rules, fixed rules are refused with PEAK_NOT_APPLICABLE.'),
}, ['sessionId', 'provider', 'model', 'inputTokens', 'outputTokens'])

const usageSummaryParameters = obj({
  range: str('all, 30d, 7d or today; default all.'),
  provider: str('Optional provider id; official-family ids are grouped.'),
})

const budgetSetParameters = obj({
  dailyBudgetCny: num('Daily budget in CNY; 0 disables the daily alert.'),
  monthlyBudgetCny: nullableNum('Optional monthly budget in CNY; null clears it.'),
  enabled: bool('Enable or disable budget alerts.'),
}, ['dailyBudgetCny'])

function toolsFor(ctx) {
  return [
    {
      name: 'token_monitor_billing_get',
      description: 'Read model billing rules and their revision. Each entry reports the provider that actually governs billing, its rule source (explicit entry or inherited official-family rules), mode, periods, tiers and multiplier. Rates are per million tokens; no currency conversion. Does not change history.',
      parameters: billingGetParameters,
      meta: { ...READ, isOpenWorld: false },
      async execute(args = {}, toolCtx) {
        hydrate(toolCtx)
        if (args.model && !args.provider) return failed('INVALID_INPUT', 'Provide provider when selecting a model.')
        return text({
          revision: state.revision,
          priceUnit: 'per million tokens',
          timezone: 'Asia/Shanghai',
          groups: groups(args),
          note: state.revision === 0 ? 'No saved billing rules yet; defaults are shown. Call token_monitor_billing_update to save explicit rules.' : undefined,
        })
      },
    },
    {
      name: 'token_monitor_billing_update',
      description: 'Save only requested fields for one provider/model after reading the current revision. Refuses inherited official-family provider updates with INHERITED_BILLING_RULES because a partial account entry would shadow the shared prices. Preserves unspecified fields, validates tiers/multiplier, and applies to calls priced after the update; historical costs do not change.',
      parameters: billingUpdateParameters,
      meta: { ...WRITE, isOpenWorld: false },
      async execute(args = {}, toolCtx) {
        hydrate(toolCtx)
        if (!Number.isSafeInteger(args.expectedRevision) || args.expectedRevision < 0) {
          return failed('INVALID_INPUT', 'expectedRevision must be a non-negative safe integer.')
        }
        if (!args.patch || typeof args.patch !== 'object' || !Object.keys(args.patch).length) {
          return failed('INVALID_INPUT', 'patch must contain at least one field.')
        }
        if (args.expectedRevision !== state.revision) {
          return failed('REVISION_CONFLICT', `Billing revision is ${state.revision}, not ${args.expectedRevision}. Read token_monitor_billing_get and reapply only the user-requested changes.`)
        }
        const resolved = resolveBillingProvider(state.rules, args.provider)
        if (resolved.source === 'official-family') {
          return failed('INHERITED_BILLING_RULES', `Provider "${args.provider}" has no entry of its own and inherits the shared "${resolved.owner?.provider ?? 'deepseek-official'}" rules, so nothing was saved.`, 'Change the shared official-family rules instead; this tool does not create partial shadow entries.')
        }
        const allowed = new Set(['currency', 'enabled', 'multiplier', 'mode', 'fixed', 'peak', 'offPeak', 'periods', 'tiers', 'peakTiers', 'offPeakTiers'])
        for (const key of Object.keys(args.patch)) if (!allowed.has(key)) return failed('INVALID_INPUT', `Unsupported patch field "${key}".`)
        const next = clone(state.rules)
        let owner = next.providers.find((entry) => entry.provider === args.provider)
        if (!owner) {
          owner = { provider: args.provider, enabled: false, models: [] }
          next.providers.push(owner)
        }
        if (args.providerEnabled !== undefined) owner.enabled = args.providerEnabled
        const index = owner.models.findIndex((entry) => entry.model === args.model)
        const previous = index >= 0 ? owner.models[index] : emptyBillingRule(args.model)
        const merged = { ...previous, ...args.patch }
        for (const key of ['fixed', 'peak', 'offPeak']) {
          if (args.patch[key] && previous[key]) merged[key] = { ...previous[key], ...args.patch[key] }
        }
        if (merged.mode === 'peak' && (!Array.isArray(merged.periods) || merged.periods.length === 0)) {
          return failed('INVALID_INPUT', 'mode "peak" requires at least one period.')
        }
        if (!(typeof merged.multiplier === 'number' && merged.multiplier > 0)) {
          return failed('INVALID_INPUT', 'multiplier must be a positive number.')
        }
        if (!['CNY', 'USD'].includes(merged.currency ?? 'CNY')) return failed('INVALID_INPUT', 'currency must be CNY or USD.')
        if (index >= 0) owner.models[index] = merged
        else owner.models.push(merged)
        try {
          validateRules(next)
        } catch (error) {
          return failed('INVALID_INPUT', error instanceof Error ? error.message : String(error))
        }
        const revision = state.revision + 1
        if (!persist(toolCtx, 'billing', next) || !persist(toolCtx, 'billingRevision', revision)) {
          return failed('STORE_UNAVAILABLE', 'The host plugin store is unavailable; billing rules were not saved.', 'Enable the store capability for this plugin row and retry.')
        }
        state.rules = next
        state.revision = revision
        return text({
          revision,
          provider: args.provider,
          providerEnabled: owner.enabled !== false,
          rule: merged,
          appliesTo: 'calls priced after this update',
          historicalCostsChanged: false,
        })
      },
    },
    {
      name: 'token_monitor_balance_get',
      description: 'Read the locally maintained account balances and rolling quota windows. Each entry reports whether it has a statement path recorded; this plugin never performs a live network query, so the reported balance is always the last recorded snapshot. Pass refresh to re-read the plugin store and pick up balances recorded by another session.',
      parameters: balanceGetParameters,
      meta: READ,
      async execute(args = {}, toolCtx) {
        const refresh = args.refresh === true
        const reloaded = hydrate(toolCtx, { force: refresh })
        const now = nowMs()
        const entries = Object.entries(state.balances)
          .filter(([provider]) => !args.provider || provider === args.provider)
          .map(([provider, balance]) => ({
            provider,
            ...balance,
            statementEndpointConfigured: typeof balance?.statementEndpoint === 'string' && balance.statementEndpoint.trim().length > 0,
            windows: (Array.isArray(balance?.windows) ? balance.windows : []).map((window) => ({
              ...window,
              ...(Number.isFinite(window?.resetAt) ? { expired: window.resetAt <= now } : {}),
            })),
          }))
        const configured = entries.some((entry) => entry.statementEndpointConfigured)
        return text({
          currency: 'CNY',
          balances: entries,
          available: entries.length > 0,
          statementEndpointConfigured: configured,
          ...(refresh ? { refresh: { requested: true, performed: reloaded, source: reloaded ? 'plugin-store' : 'store-unavailable', liveQuery: false, at: now } } : {}),
          note: entries.length === 0
            ? 'No balance has been recorded. Update it from a provider statement with token_monitor_balance_update.'
            : configured
              ? 'Balances are the values last recorded with token_monitor_balance_update. The recorded statement path is reference data only; this plugin does not query it, and refresh only re-reads the plugin store.'
              : 'Balances are the values last recorded with token_monitor_balance_update or imported from a statement. No statement path is recorded for these accounts.',
        })
      },
    },
    {
      name: 'token_monitor_balance_update',
      description: 'Record one provider/account balance snapshot and optional rolling windows. Replaces the stored snapshot for that provider; the timestamp is set by the host clock. Write is local to the plugin store.',
      parameters: balanceUpdateParameters,
      meta: WRITE,
      async execute(args = {}, toolCtx) {
        hydrate(toolCtx)
        const endpoint = typeof args.statementEndpoint === 'string' ? args.statementEndpoint.trim() : ''
        if (endpoint && (!endpoint.startsWith('/') || endpoint.includes('://') || /\s/.test(endpoint) || endpoint.includes('@'))) {
          return failed('INVALID_INPUT', 'statementEndpoint must be a path such as /user/balance, without scheme, credentials, query string or whitespace; it is stored as reference data only.')
        }
        const entry = {
          currency: args.currency === 'USD' ? 'USD' : 'CNY',
          totalBalance: args.totalBalance,
          grantedBalance: args.grantedBalance ?? 0,
          toppedUpBalance: args.toppedUpBalance ?? 0,
          isAvailable: args.isAvailable !== false,
          windows: Array.isArray(args.windows) ? args.windows : [],
          updatedAt: nowMs(),
          ...(endpoint ? { statementEndpoint: endpoint } : {}),
        }
        const next = { ...state.balances, [args.provider]: entry }
        if (!persist(toolCtx, 'balances', next)) return failed('STORE_UNAVAILABLE', 'The host plugin store is unavailable; balance was not saved.')
        state.balances = next
        return text({ provider: args.provider, ...entry, statementEndpointConfigured: Boolean(endpoint), liveQuery: false })
      },
    },
    {
      name: 'token_monitor_usage_record',
      description: 'Append one usage record for imported or out-of-band calls. Normal session usage is captured automatically from assistant messages by the token-cost projection; use this only for imports, backfills or calls the host did not report. Prices with the active rules and reports unpriced models as unpriced.',
      parameters: usageRecordParameters,
      meta: { ...WRITE, isOpenWorld: false },
      async execute(args = {}, toolCtx) {
        hydrate(toolCtx)
        if (!args.provider || !args.model) return failed('INVALID_INPUT', 'provider and model are required.')
        if (typeof args.peak === 'boolean') {
          const resolved = resolveBillingProvider(state.rules, args.provider)
          const rule = resolved.owner?.models?.find((entry) => entry.model === args.model)
          if (rule && rule.mode !== 'peak') {
            return failed('PEAK_NOT_APPLICABLE', `Model "${args.model}" uses a fixed price rule, which has no peak/off-peak split, so peak cannot be applied. Omit peak or switch the rule to mode "peak" first.`)
          }
        }
        const usage = {
          inputTokens: args.inputTokens ?? 0,
          cacheReadTokens: args.cacheReadTokens ?? 0,
          cacheWriteTokens: args.cacheWriteTokens ?? 0,
          outputTokens: args.outputTokens ?? 0,
        }
        const record = priceCall({
          sessionId: args.sessionId,
          turn: 0,
          step: 0,
          timestamp: Number.isSafeInteger(args.timestamp) && args.timestamp > 0 ? args.timestamp : nowMs(),
          provider: args.provider,
          model: args.model,
          usage,
          peak: args.peak,
        })
        return text({ recorded: true, record })
      },
    },
    {
      name: 'token_monitor_usage_summary',
      description: 'Aggregate the observed usage ledger for all, 30 days, 7 days or today. Reports calls, tokens, cache-hit rate, active days, CNY/USD spend and cost per 100M tokens; unpriced calls count toward tokens but contribute no money. Also returns current budget state and alerts.',
      parameters: usageSummaryParameters,
      meta: READ,
      async execute(args = {}, toolCtx) {
        hydrate(toolCtx)
        const range = ['all', '30d', '7d', 'today'].includes(args.range) ? args.range : 'all'
        const summary = summarize(state.records, { range, provider: args.provider })
        const date = beijingDateKey(nowMs())
        const daily = Number(state.budget.dailyBudgetCny)
        const spend = todaySpend(date)
        return text({
          ...summary,
          budget: {
            dailyBudgetCny: Number.isFinite(daily) ? daily : null,
            todaySpendCny: round(spend),
            remainingCny: Number.isFinite(daily) ? round(daily - spend) : null,
            exceeded: Number.isFinite(daily) && daily > 0 && spend > daily,
            monthlyBudgetCny: state.budget.monthlyBudgetCny,
            monthSpendCny: round(monthSpend()),
            enabled: state.budget.enabled !== false,
          },
          alerts: state.alerts.slice(-20),
          recordsObserved: state.records.length,
        })
      },
    },
    {
      name: 'token_monitor_budget_set',
      description: 'Set the daily and optional monthly CNY budget and the alert switch. Budget alerts surface on the status line and in token_monitor_usage_summary when spend crosses the limit; no external notification channel is contacted.',
      parameters: budgetSetParameters,
      meta: { ...WRITE, isOpenWorld: false },
      async execute(args = {}, toolCtx) {
        hydrate(toolCtx)
        if (!(typeof args.dailyBudgetCny === 'number' && Number.isFinite(args.dailyBudgetCny) && args.dailyBudgetCny >= 0)) {
          return failed('INVALID_INPUT', 'dailyBudgetCny must be a non-negative number.')
        }
        const next = {
          dailyBudgetCny: args.dailyBudgetCny,
          monthlyBudgetCny: args.monthlyBudgetCny === null || args.monthlyBudgetCny === undefined ? state.budget.monthlyBudgetCny ?? null : args.monthlyBudgetCny,
          enabled: args.enabled === undefined ? state.budget.enabled !== false : args.enabled === true,
        }
        if (!persist(toolCtx, 'budget', next)) return failed('STORE_UNAVAILABLE', 'The host plugin store is unavailable; budget was not saved.')
        state.budget = next
        return text({ ...next, saved: true })
      },
    },
  ]
}

function round(value) {
  return Math.round(value * 1e6) / 1e6
}

/* ------------------------------ projection ----------------------------- */

function usageFromEvent(event) {
  const data = event?.data
  if (!data || typeof data !== 'object') return undefined
  if (event.type === 'assistant/message') {
    const source = data.message?.source
    if (!source || source.kind !== 'model') return undefined
    const usage = data.usage
    if (!usage || !Number.isSafeInteger(usage.inputTokens) || !Number.isSafeInteger(usage.outputTokens)) return undefined
    return {
      sessionId: event.sessionId ?? event.session ?? 'session',
      seq: event.seq, turn: data.turn, step: data.step,
      timestamp: Number.isFinite(event.time) ? event.time : nowMs(),
      provider: source.provider || 'unknown', model: source.model || 'unknown',
      usage: {
        inputTokens: usage.inputTokens,
        cacheReadTokens: Number.isSafeInteger(usage.cacheReadTokens) ? usage.cacheReadTokens : 0,
        cacheWriteTokens: Number.isSafeInteger(usage.cacheWriteTokens) ? usage.cacheWriteTokens : 0,
        outputTokens: usage.outputTokens,
        reasoningTokens: Number.isSafeInteger(usage.reasoningTokens) ? usage.reasoningTokens : 0,
      },
    }
  }
  return undefined
}

function emptyFold() {
  return { calls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, cost: 0, currency: 'CNY', lastActivity: 0 }
}

function fold(stateIn = emptyFold(), record) {
  return {
    calls: stateIn.calls + 1,
    inputTokens: stateIn.inputTokens + record.inputTokens,
    cacheReadTokens: stateIn.cacheReadTokens + record.cacheReadTokens,
    cacheWriteTokens: stateIn.cacheWriteTokens + record.cacheWriteTokens,
    outputTokens: stateIn.outputTokens + record.outputTokens,
    cost: stateIn.cost + (record.billingStatus === 'priced' && record.currency !== 'USD' ? record.cost : 0),
    currency: record.currency ?? stateIn.currency ?? 'CNY',
    lastActivity: Math.max(stateIn.lastActivity, record.timestamp),
  }
}

const foldSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['calls', 'inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'cost', 'currency', 'lastActivity'],
  properties: {
    calls: { type: 'integer', minimum: 0 },
    inputTokens: { type: 'integer', minimum: 0 },
    cacheReadTokens: { type: 'integer', minimum: 0 },
    cacheWriteTokens: { type: 'integer', minimum: 0 },
    outputTokens: { type: 'integer', minimum: 0 },
    cost: { type: 'number', minimum: 0 },
    currency: { type: 'string' },
    lastActivity: { type: 'number', minimum: 0 },
  },
}

function createTokenCostProjection() {
  return {
    name: 'token-cost',
    stateVersion: 1,
    inputEventTypes: ['assistant/message'],
    maxStateBytes: 16_384,
    stateSchema: foldSchema,
    init: emptyFold,
    apply(foldState, event) {
      // The projection is the primary capture path and has no store facet of
      // its own, so it hydrates from the store handle captured by the most
      // recent tool invocation instead of pricing with stale defaults alone.
      hydrateFromMemory()
      const candidate = usageFromEvent(event)
      if (!candidate) return foldState
      const record = priceCall(candidate)
      return record ? fold(foldState, record) : foldState
    },
    view(foldState) {
      return {
        ...foldState,
        totalTokens: foldState.inputTokens + foldState.cacheReadTokens + foldState.cacheWriteTokens + foldState.outputTokens,
      }
    },
  }
}

/* -------------------------------- apply -------------------------------- */

export const name = 'agh-token-monitor'
export const inject = ['tools', 'skills', 'projections', 'hooks', 'slots', 'eventLog']

export const main = {
  name,
  inject,
  apply(ctx) {
    if (ctx.tools && typeof ctx.tools.register === 'function') {
      for (const tool of toolsFor(ctx)) {
        try {
          ctx.tools.register(tool)
        } catch {
          // One refused tool must not remove the remaining tools.
        }
      }
    }
    if (ctx.projections && typeof ctx.projections.register === 'function') {
      try {
        ctx.projections.register(createTokenCostProjection())
      } catch {
        // A host without projection support keeps tools and the status line.
      }
    }
    if (ctx.hooks && typeof ctx.hooks.register === 'function') {
      try {
        ctx.hooks.register('turn_end', () => {
          const alerts = state.alerts.slice(-5)
          if (alerts.length && ctx.eventLog && typeof ctx.eventLog.append === 'function') {
            try {
              ctx.eventLog.append('alert', { alerts, at: nowMs() })
            } catch {}
          }
          return null
        })
      } catch {}
    }
    if (ctx.slots && typeof ctx.slots.register === 'function') {
      try {
        ctx.slots.register('status.line', () => {
          const spend = todaySpend()
          const budget = Number(state.budget.dailyBudgetCny)
          const enabled = state.budget.enabled !== false
          if (!enabled || !Number.isFinite(budget) || budget <= 0) {
            return { text: `Token monitor: today ¥${round(spend)}`, level: 'info' }
          }
          const exceeded = spend > budget
          return {
            text: `Token monitor: today ¥${round(spend)} / ¥${round(budget)}${exceeded ? ' (budget exceeded)' : ''}`,
            level: exceeded ? 'warning' : 'info',
          }
        })
      } catch {}
    }
    if (ctx.skills && typeof ctx.skills.register === 'function') {
      try {
        const body = readFileSync(new URL('./skills/token-monitor/SKILL.md', import.meta.url), 'utf8')
        ctx.skills.register({
          name: 'token-monitor',
          description: 'Token usage and cost monitoring: automatic session usage capture, per-model billing rules with peak/off-peak periods and tiers, balance ledger, usage summaries and budget alerts.',
          body,
        })
      } catch {}
    }
  },
}

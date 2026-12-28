// Local usage ledger: one JSON line per served model request and per check-in
// claim. It is the source's "usage / credits" view reduced to what an installed
// plugin can observe without a server; tokens and keys are never written.
import { appendFileSync, chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from './store.mjs'

export function ledgerPath(env = process.env) {
  return join(dataDir(env), 'ledger.jsonl')
}

function append(entry, env = process.env) {
  const dir = dataDir(env)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const target = ledgerPath(env)
  appendFileSync(target, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
  try {
    chmodSync(target, 0o600)
  } catch {
    /* best effort */
  }
}

/** Record one request the pool served (adapter or local gateway). */
export function recordServed(model, account, source = 'adapter', env = process.env) {
  append({ at: new Date().toISOString(), kind: 'served', model: String(model || ''), account: String(account || ''), source }, env)
}

/** Record one check-in claim: credits actually granted by the vendor. */
export function recordClaim(account, credit, streakDays, env = process.env) {
  append({ at: new Date().toISOString(), kind: 'claim', account: String(account || ''), credit: Number(credit) || 0, streakDays: Number(streakDays) || 0 }, env)
}

/** Read the last `limit` entries and per-key totals. Unreadable lines are skipped. */
export function readLedger({ limit = 200 } = {}, env = process.env) {
  let text
  try {
    text = readFileSync(ledgerPath(env), 'utf8')
  } catch {
    return { present: false, entries: [], served: 0, claimed: 0, byAccount: {}, byModel: {} }
  }
  const entries = []
  let served = 0
  let claimed = 0
  const byAccount = {}
  const byModel = {}
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim() === '') continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof entry !== 'object' || entry === null) continue
    entries.push(entry)
    if (entry.kind === 'served') {
      served += 1
      byAccount[entry.account] = (byAccount[entry.account] ?? 0) + 1
      byModel[entry.model] = (byModel[entry.model] ?? 0) + 1
    } else if (entry.kind === 'claim') {
      claimed += Number(entry.credit) || 0
    }
  }
  return { present: true, entries: entries.slice(-limit), served, claimed, byAccount, byModel }
}

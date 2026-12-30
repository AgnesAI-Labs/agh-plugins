import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** The squad ledger lives beside the harness home, never inside a user workspace. */
export function ledgerDir(env = process.env) {
  const home = typeof env.AGH_HOME === 'string' && env.AGH_HOME.trim() !== '' ? env.AGH_HOME.trim() : path.join(os.homedir(), '.agh')
  return path.join(home, 'agent-squads')
}

export function ledgerPath(env = process.env) {
  return path.join(ledgerDir(env), 'ledger.json')
}

export function emptyLedger() {
  return { version: 2, squads: [], operations: [], runs: [], harnessProfiles: [] }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Read the ledger. A missing file is an empty ledger; a damaged file is a named refusal. */
export function readLedger(env = process.env) {
  const file = ledgerPath(env)
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptyLedger()
    throw new Error(`the squad ledger at ${file} is unreadable: ${error?.message ?? String(error)}`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`the squad ledger at ${file} is not valid JSON (${error?.message ?? 'parse failed'}); it was left untouched`)
  }
  if (!isObject(parsed)) throw new Error(`the squad ledger at ${file} is not an object; it was left untouched`)
  return {
    version: 2,
    squads: Array.isArray(parsed.squads) ? parsed.squads.filter(isObject) : [],
    operations: Array.isArray(parsed.operations) ? parsed.operations.filter(isObject) : [],
    runs: Array.isArray(parsed.runs) ? parsed.runs.filter(isObject) : [],
    harnessProfiles: Array.isArray(parsed.harnessProfiles) ? parsed.harnessProfiles.filter(isObject) : [],
  }
}

/** Write through a sibling temporary file, then rename, so a crash cannot truncate the ledger. */
export function writeLedger(ledger, env = process.env) {
  const file = ledgerPath(env)
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.ledger-${process.pid}-${Date.now().toString(36)}.tmp`)
  const body = JSON.stringify({
    version: 2,
    squads: ledger.squads ?? [],
    operations: ledger.operations ?? [],
    runs: ledger.runs ?? [],
    harnessProfiles: ledger.harnessProfiles ?? [],
  }, null, 2)
  fs.writeFileSync(tmp, `${body}\n`, 'utf8')
  fs.renameSync(tmp, file)
  return file
}

export function ledgerStatus(env = process.env) {
  const file = ledgerPath(env)
  let exists = false
  try {
    exists = fs.statSync(file).isFile()
  } catch {
    exists = false
  }
  return { path: file, dir: path.dirname(file), exists }
}

export function nextId(prefix, now = Date.now()) {
  const random = Math.random().toString(36).slice(2, 8)
  return `${prefix}_${now.toString(36)}${random}`
}

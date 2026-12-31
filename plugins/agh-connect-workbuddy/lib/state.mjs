/**
 * On-disk state of a WorkBuddy install, read the way the source plugin writes it.
 *
 * Files live directly in the harness home (AGH home, `$AGH_HOME`):
 *   `.workbuddy-auth.<region>.json`            per-region desktop login
 *   `.workbuddy-auth.json`                     legacy single-file login (migration source)
 *   `workbuddy-vault/`                         hardened credential vault, one dir per region
 *   `agh-connect-workbuddy/ledger/.workbuddy-ledger.<region>.<id>.json`  daily credit snapshots
 *   `.workbuddy-pool.<region>.json`            account pool selection
 *   `.workbuddy-device.json`, `.workbuddy-device-profiles.json` device identity
 *   `.workbuddy-daydone-<kind>.<region>.json`  daily task bookkeeping
 *
 * `region` is `cn` or `global`; the account id in a ledger name is a 24-hex hash.
 * Everything here is read-only: no file is created, moved or written.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const REGIONS = ['cn', 'global']

export const REGION_LABEL = { cn: '国内版', global: '国际版' }

export const LEDGER_PATTERN = /^\.workbuddy-ledger\.(cn|global)\.([0-9a-f]{24}|unknown)\.json$/

/** Harness home for this process: `$AGH_HOME`, else `~/.agh`. */
export function resolveHome() {
  const env = process.env.AGH_HOME
  return typeof env === 'string' && env.trim() !== '' ? env.trim() : join(homedir(), '.agh')
}

export function listHome(home) {
  const names = [
    '.workbuddy-auth.cn.json',
    '.workbuddy-auth.global.json',
    '.workbuddy-auth.json',
    '.workbuddy-pool.cn.json',
    '.workbuddy-pool.global.json',
    '.workbuddy-device.json',
    '.workbuddy-device-profiles.json',
  ]
  const present = []
  for (const name of names) {
    try {
      statSync(join(home, name))
      present.push(name)
    } catch {
      // not present
    }
  }
  return present.sort()
}

function jsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function sizeOf(path) {
  try {
    return statSync(path).size
  } catch {
    return null
  }
}

/**
 * Report which WorkBuddy documents exist under the harness home, and their size.
 *
 * Nothing here is parsed: no credential document is read as JSON, so no token,
 * account id or expiry is ever extracted from them.
 */
export function inspectCredentials(home) {
  const names = listHome(home)
  const rows = []
  for (const region of REGIONS) {
    const modern = `.workbuddy-auth.${region}.json`
    const legacy = '.workbuddy-auth.json'
    const present = names.includes(modern) ? modern : names.includes(legacy) ? legacy : null
    if (!present) {
      rows.push({ region, state: '未登录', file: null, size: null })
      continue
    }
    rows.push({
      region,
      state: '文件存在（插件不从中取 token）',
      file: present,
      size: sizeOf(join(home, present)),
    })
  }
  const vault = join(home, 'workbuddy-vault')
  let vaultRows = []
  try {
    vaultRows = readdirSync(vault).sort().map((name) => {
      const path = join(vault, name)
      try {
        const info = statSync(path)
        return { name, directory: info.isDirectory(), size: info.size }
      } catch {
        return { name, directory: false, size: null }
      }
    })
  } catch {
    vaultRows = []
  }
  const vaultAccounts = []
  for (const region of REGIONS) {
    try {
      for (const name of readdirSync(join(vault, region)).sort().slice(0, 20)) {
        try { vaultAccounts.push({ region, name, size: statSync(join(vault, region, name)).size }) } catch {}
      }
    } catch {}
  }
  const legacyPath = join(home, '.workbuddy-auth.json')
  const legacyPresent = names.includes('.workbuddy-auth.json')
  return {
    home,
    rows,
    vaultRows,
    vaultAccounts,
    legacy: legacyPresent
      ? { present: true, size: sizeOf(legacyPath) }
      : { present: false, size: null },
    poolFiles: names.filter((name) => /^\.workbuddy-pool\.(cn|global)\.json$/.test(name)),
    deviceFiles: names.filter((name) => /^\.workbuddy-device(-profiles)?\.json$/.test(name)),
    doneFiles: names.filter((name) => /^\.workbuddy-daydone-[a-z-]+\.(cn|global)\.json$/.test(name)),
  }
}

/** Read every ledger file under the home; malformed files are reported, not thrown. */
/** Ledger files live in this package store, never in the host home root. */
export function ledgerDir(home) {
  return join(home, 'agh-connect-workbuddy', 'ledger')
}

function ledgerNames(home) {
  try {
    return readdirSync(ledgerDir(home)).sort()
  } catch {
    return []
  }
}

export function readLedgers(home) {
  const names = ledgerNames(home)
  const ledgers = []
  const rejected = []
  for (const name of names) {
    const match = LEDGER_PATTERN.exec(name)
    if (!match) continue
    const path = join(ledgerDir(home), name)
    const parsed = jsonFile(path)
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.days)) {
      rejected.push(name)
      continue
    }
    const days = parsed.days
      .filter((day) => day && typeof day.day === 'string' && Number.isFinite(day.total))
      .map((day) => ({
        day: day.day,
        atMs: Number(day.atMs) || 0,
        total: Number(day.total),
        dailyPkgCount: Number(day.dailyPkgCount) || 0,
        dailyPkgSum: Number(day.dailyPkgSum) || 0,
        mainRemain: Number.isFinite(day.mainRemain) ? Number(day.mainRemain) : null,
        freeRemain: Number.isFinite(day.freeRemain) ? Number(day.freeRemain) : null,
        streakDays: Number.isFinite(day.streakDays) ? Number(day.streakDays) : null,
        checkedIn: typeof day.checkedIn === 'boolean' ? day.checkedIn : null,
        nearestExpiryDays: Number.isFinite(day.nearestExpiryDays) ? Number(day.nearestExpiryDays) : null,
      }))
      .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
    ledgers.push({ file: name, region: match[1], account: match[2], days, size: sizeOf(path) })
  }
  return { home, ledgers, rejected }
}

/** Day-over-day change between the newest sample and the previous one. */
export function summarizeLedger(ledger) {
  const days = ledger.days
  const latest = days[days.length - 1] ?? null
  const previous = days[days.length - 2] ?? null
  const first = days[0] ?? null
  const delta = latest && previous ? latest.total - previous.total : null
  return {
    ...ledger,
    latest,
    previous,
    first,
    delta,
    span: first && latest ? latest.total - first.total : null,
  }
}

export function formatLocalTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toISOString().replace('T', ' ').slice(0, 19) + 'Z'
}

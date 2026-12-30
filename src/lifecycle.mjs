// Lifecycle work the package performs itself: read the installed snapshot, resolve registry versions,
// install or update through the host CLI, verify what landed, and dispatch a restart.
import { dispatchRestart, restartPlan, runCli } from './cli.mjs'
import { gateVerdict } from './gate.mjs'
import { fetchLatest, fetchVersion } from './registry.mjs'
import { PLATFORM_SCOPES, isIgnored } from './updates.mjs'
import { compareVersions, displayMinimumVersion } from './version.mjs'

const MAX_ROWS = 64

function packageRows(status) {
  const list = Array.isArray(status?.packages) ? status.packages : []
  const rows = []
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object' || typeof entry.id !== 'string' || entry.id === '') continue
    rows.push({
      id: entry.id,
      version: typeof entry.version === 'string' ? entry.version : '',
      source: typeof entry.source?.type === 'string' ? entry.source.type : '',
      desired: typeof entry.desired === 'string' ? entry.desired : '',
      actual: typeof entry.actual === 'string' ? entry.actual : '',
    })
  }
  return rows
}

export async function readStatus() {
  const result = await runCli(['package', 'status', '--json'], { timeoutMs: 60_000 })
  if (result.code !== 0) {
    return { rows: [], error: `the host refused the package status read: ${(result.stderr || result.stdout).trim().slice(0, 240)}` }
  }
  try {
    const parsed = JSON.parse(result.stdout)
    const rows = packageRows(parsed)
    return rows.length === 0 ? { rows, error: 'the host reported no installed package' } : { rows, error: null }
  } catch {
    return { rows: [], error: 'the package status output was not readable JSON' }
  }
}

const isPlatformOwned = (id) => PLATFORM_SCOPES.some((scope) => id.startsWith(scope))

// The running runtime version, read once per call from the host CLI when the caller has none.
export async function runtimeVersion() {
  const result = await runCli(['--version'], { timeoutMs: 20_000 })
  const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(`${result.stdout} ${result.stderr}`)
  return match === null ? '' : match[1]
}

export async function statusRows() {
  const { rows, error } = await readStatus()
  const table = rows.slice(0, MAX_ROWS).map((row) => ({
    plugin: row.id,
    version: row.version,
    source: row.source,
    desired: row.desired,
    actual: row.actual,
  }))
  return {
    rows: table,
    note: error === null
      ? `${String(table.length)} installed package row(s) read from the host; pass these ids to the registry check.`
      : error,
  }
}

// ids are explicit: a check never guesses which packages to look up on the network.
export async function registryRows(input) {
  const ids = Array.isArray(input?.ids) ? input.ids.filter((id) => typeof id === 'string' && id.trim() !== '') : []
  const supplied = typeof input?.runtime === 'string' ? input.runtime.trim() : ''
  const runtime = supplied !== '' ? supplied : await runtimeVersion()
  const ignored = Array.isArray(input?.ignored) ? input.ignored : []
  const installed = new Map()
  if (Array.isArray(input?.installed)) {
    for (const row of input.installed) {
      if (row !== null && typeof row === 'object' && typeof row.id === 'string' && typeof row.version === 'string') {
        installed.set(row.id, row.version)
      }
    }
  }
  // The installed side is read from the host unless the caller supplied it, so the comparison always runs.
  if (installed.size === 0) {
    const status = await readStatus()
    for (const row of status.rows) installed.set(row.id, row.version)
  }
  if (ids.length === 0) {
    return {
      rows: [],
      note: 'No package id was supplied; read plugin_lifecycle_status and pass the ids whose registry version to resolve.',
    }
  }
  const rows = []
  let unreachable = 0
  for (const id of ids.slice(0, MAX_ROWS)) {
    if (isPlatformOwned(id)) {
      rows.push({ plugin: id, installed: installed.get(id) ?? 'unknown', latest: '-', requires: '-', decision: 'platform-managed' })
      continue
    }
    const latest = await fetchLatest(id)
    if (latest.error !== undefined) {
      unreachable += 1
      rows.push({ plugin: id, installed: installed.get(id) ?? 'unknown', latest: '-', requires: '-', decision: 'registry-unreadable' })
      continue
    }
    const current = installed.get(id)
    const order = current === undefined ? undefined : compareVersions(latest.version, current)
    const requires = latest.requires ?? ''
    const verdict = requires === '' ? 'satisfied' : gateVerdict(runtime, requires)
    const decision = current === undefined
      ? 'not-installed'
      : order === undefined
        ? 'unverifiable-runtime'
        : order <= 0
          ? 'up-to-date'
          : isIgnored(id, latest.version, ignored)
            ? 'ignored'
            : verdict === 'satisfied'
              ? 'update'
              : verdict === 'host-too-low'
                ? 'blocked-runtime'
                : 'unverifiable-runtime'
    rows.push({
      plugin: id,
      installed: current ?? 'unknown',
      latest: latest.version,
      requires: requires === '' ? 'none' : displayMinimumVersion(requires),
      decision,
    })
  }
  return {
    rows,
    note: `${String(rows.length)} registry lookups; ${String(unreachable)} could not be read and are marked registry-unreadable rather than reported as up to date.`,
  }
}

export async function applyRows(input) {
  const supplied = typeof input?.runtime === 'string' ? input.runtime.trim() : ''
  const runtime = supplied !== '' ? supplied : await runtimeVersion()
  const ignored = Array.isArray(input?.ignored) ? input.ignored : []
  const requested = Array.isArray(input?.ids) ? input.ids.filter((id) => typeof id === 'string' && id.trim() !== '') : []
  const targets = new Map()
  if (Array.isArray(input?.targets)) {
    for (const row of input.targets) {
      if (row !== null && typeof row === 'object' && typeof row.id === 'string' && typeof row.version === 'string') {
        targets.set(row.id, row.version)
      }
    }
  }
  const status = await readStatus()
  const running = new Map(status.rows.map((row) => [row.id, row.version]))
  if (requested.length === 0) {
    return { rows: [], note: status.error ?? 'No package id was supplied; nothing was installed or updated.' }
  }
  const rows = []
  for (const id of requested.slice(0, MAX_ROWS)) {
    if (isPlatformOwned(id)) {
      rows.push({ plugin: id, target: '-', outcome: 'refused-platform-managed', landed: '-', restart: 'no' })
      continue
    }
    let target = targets.get(id)
    if (target !== undefined) {
      const pinned = await fetchVersion(id, target)
      if (pinned.error !== undefined) {
        rows.push({ plugin: id, target, outcome: 'refused-release-unreadable', landed: '-', restart: 'no' })
        continue
      }
      if (pinned.requires !== undefined && pinned.requires !== '' && gateVerdict(runtime, pinned.requires) !== 'satisfied') {
        rows.push({ plugin: id, target, outcome: 'refused-runtime-gate', landed: '-', restart: 'no' })
        continue
      }
    }
    if (target === undefined) {
      const latest = await fetchLatest(id)
      if (latest.error !== undefined) {
        rows.push({ plugin: id, target: '-', outcome: 'refused-registry-unreadable', landed: '-', restart: 'no' })
        continue
      }
      if (latest.requires !== undefined && latest.requires !== '' && gateVerdict(runtime, latest.requires) !== 'satisfied') {
        rows.push({ plugin: id, target: latest.version, outcome: 'refused-runtime-gate', landed: '-', restart: 'no' })
        continue
      }
      target = latest.version
    }
    const result = await runCli(['package', 'add', `npm:${id}@${target}`, '--yes'], { timeoutMs: 180_000 })
    if (result.code !== 0) {
      const reason = (result.stderr || result.stdout).trim().replace(/\s+/g, ' ').slice(0, 60)
      rows.push({ plugin: id, target, outcome: `failed: ${reason}`, landed: '-', restart: 'no' })
      continue
    }
    const after = await readStatus()
    const landed = after.rows.find((row) => row.id === id)?.version ?? ''
    const active = running.get(id) ?? ''
    const needed = landed !== '' && landed !== active
    rows.push({
      plugin: id,
      target,
      outcome: landed === target ? 'installed' : 'installed-other-version',
      landed: landed === '' ? 'unverified' : landed,
      restart: needed ? 'required' : 'no',
    })
  }
  const needingRestart = rows.filter((row) => row.restart === 'required').length
  return {
    rows,
    note: needingRestart === 0
      ? 'No row needs a restart before it takes effect.'
      : `${String(needingRestart)} row(s) need a restart before they take effect; call plugin_restart to dispatch it.`,
  }
}

export async function restartAction(input) {
  const plan = restartPlan()
  const target = plan.mode === 'systemd' ? plan.unit : plan.mode === 'relaunch' ? `${plan.executable} ${plan.args.join(' ')}` : plan.command
  const confirmed = input?.confirm === 'restart' || input?.confirm === true
  if (!confirmed) {
    return {
      rows: [{ plugin: plan.unit ?? plan.mode, mode: plan.mode, target: String(target).slice(0, 80), outcome: plan.mode === 'manual' ? 'manual-required' : 'planned' }],
      note:
        plan.mode === 'manual'
          ? 'This launch is not supervised by a system unit, so no restart action is provable. Restart it the way it was started; nothing was done.'
          : `The restart would run the ${plan.mode} action shown above; pass confirm "restart" to dispatch it. Nothing was done.`,
    }
  }
  const result = await dispatchRestart(plan)
  return {
    rows: [{ plugin: plan.unit ?? plan.mode, mode: plan.mode, target: String(target).slice(0, 80), outcome: result.dispatched ? 'dispatched' : plan.mode === 'manual' ? 'manual-required' : 'failed' }],
    note: result.detail,
  }
}

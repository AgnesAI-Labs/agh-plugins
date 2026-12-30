// Host face for the client panel: the same rows the tools return, answerable over the declared
// client service channel. The definition is best-effort: a host that rejects this shape keeps the tools.
import { applyRows, readStatus, registryRows, restartAction } from './lifecycle.mjs'
import { runCli } from './cli.mjs'

// Mutating services are registered as effects so the host's approval gate applies to them, never as
// plain queries.
export const SERVICE_KINDS = {
  'pluginManager.list': 'query',
  'pluginManager.check': 'query',
  'pluginManager.update': 'effect',
  'pluginManager.restart': 'effect',
  'pluginManager.setEnabled': 'effect',
}

export const SERVICE_NAMES = Object.keys(SERVICE_KINDS)

let failures = []
export const serviceFailures = () => [...failures]

async function list() {
  const status = await readStatus()
  return {
    rows: status.rows.map((row) => ({
      plugin: row.id,
      installed: row.version,
      latest: '-',
      requires: '-',
      decision: row.actual === 'running' ? 'running' : row.actual === '' ? 'unknown' : row.actual,
    })),
    note: status.error ?? `${String(status.rows.length)} installed package row(s) read from the host.`,
  }
}

// The browser sends the ignore rules it stores, so a check remembers them without a host store.
async function check(input) {
  const status = await readStatus()
  const only = Array.isArray(input?.ids) ? input.ids.filter((id) => typeof id === 'string' && id !== '') : []
  const ids = only.length > 0 ? only : status.rows.map((row) => row.id)
  if (ids.length === 0) return { rows: [], note: status.error ?? 'The host reported no installed package.' }
  return registryRows({
    ids,
    installed: status.rows.map((row) => ({ id: row.id, version: row.version })),
    ignored: Array.isArray(input?.ignored) ? input.ignored : [],
    runtime: typeof input?.runtime === 'string' ? input.runtime : undefined,
  })
}

// Enablement changes the next start; the host CLI owns the write.
async function setEnabled(input) {
  const id = typeof input?.id === 'string' ? input.id : ''
  const enabled = input?.enabled === true
  if (id === '') return { rows: [], note: 'No package id was supplied; nothing was changed.' }
  const result = await runCli(['package', enabled ? 'enable' : 'disable', id, '--yes'], { timeoutMs: 120_000 })
  const status = await readStatus()
  const row = status.rows.find((entry) => entry.id === id)
  return {
    rows: [{ plugin: id, desired: row?.desired ?? 'unknown', actual: row?.actual ?? 'unknown', outcome: result.code === 0 ? (enabled ? 'enabled' : 'disabled') : 'refused' }],
    note: result.code === 0 ? 'The layer changed; it applies at the next start.' : (result.stderr || result.stdout).trim().slice(0, 200),
  }
}

async function update(input) {
  return applyRows({ ids: Array.isArray(input?.ids) ? input.ids : [], runtime: input?.runtime })
}

const handlers = {
  'pluginManager.list': list,
  'pluginManager.check': check,
  'pluginManager.update': update,
  'pluginManager.restart': restartAction,
  'pluginManager.setEnabled': setEnabled,
}

// Returns a disposer list; every registration that a host refuses is reported, never thrown.
export function registerServices(ctx) {
  const disposers = []
  failures = []
  if (typeof ctx?.services?.register !== 'function') {
    failures.push('the host exposes no service surface')
    return { disposers, failures: [...failures] }
  }
  for (const name of SERVICE_NAMES) {
    try {
      const dispose = ctx.services.register({
        name,
        kind: SERVICE_KINDS[name],
        description: `Plugin manager: ${name.split('.')[1]}`,
        handler: async (input) => handlers[name](input),
      })
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { disposers, failures: [...failures] }
}

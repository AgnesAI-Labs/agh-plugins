import { createElement, useCallback, useEffect, useState } from 'react'

const IGNORES_KEY = 'agh.plugin-manager.ignored-updates.v1'

/** Calls a host client service; the endpoint is the one the host exposes for declared services. */
export async function callService(name, input) {
  const response = await fetch('/api/client-modules/service', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ service: name, input: input ?? {} }),
  })
  if (!response.ok) throw new Error(`service ${name} answered ${String(response.status)}`)
  const payload = await response.json()
  if (payload && typeof payload === 'object' && payload.error) throw new Error(String(payload.error))
  return payload?.output ?? null
}

export function rowsOf(output) {
  const rows = Array.isArray(output?.rows) ? output.rows : []
  return rows.filter((row) => row !== null && typeof row === 'object' && typeof row.plugin === 'string')
}

// Ignores live in this browser, one id plus the offered version, exactly like the source's store.
export function loadIgnores(storage) {
  try {
    const raw = storage?.getItem(IGNORES_KEY)
    const parsed = raw === undefined || raw === null ? [] : JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry) => entry && typeof entry.id === 'string' && typeof entry.version === 'string')
  } catch {
    return []
  }
}

export function saveIgnores(storage, entries) {
  try {
    storage?.setItem(IGNORES_KEY, JSON.stringify(entries))
  } catch {
    /* a blocked store keeps the rule for this page only */
  }
}

function browserStorage() {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

function table(head, rows, renderRow) {
  return createElement(
    'table',
    null,
    createElement('thead', null, createElement('tr', null, head.map((cell) => createElement('th', { key: cell }, cell)))),
    createElement('tbody', null, rows.map(renderRow)),
  )
}

function useUpdates(config) {
  const services = config?.publicConfig ?? {}
  const [storage] = useState(() => browserStorage())
  const [ignored, setIgnored] = useState(() => loadIgnores(storage))
  const [state, setState] = useState({ rows: [], note: '', busy: false, failed: false })
  const run = useCallback(
    async (service, input) => {
      setState((current) => ({ ...current, busy: true, failed: false }))
      try {
        const output = await callService(service, input)
        setState({ rows: rowsOf(output), note: typeof output?.note === 'string' ? output.note : '', busy: false, failed: false })
      } catch (error) {
        setState({ rows: [], note: error instanceof Error ? error.message : String(error), busy: false, failed: true })
      }
    },
    [],
  )
  useEffect(() => {
    void run(services.listService ?? 'pluginManager.list')
  }, [run, services.listService])
  const remember = (row, restore) => {
    const next = restore
      ? ignored.filter((entry) => !(entry.id === row.plugin && entry.version === row.latest))
      : [...ignored, { id: row.plugin, version: row.latest }]
    setIgnored(next)
    saveIgnores(storage, next)
    void run(services.checkService ?? 'pluginManager.check', { ignored: next, runtime: services.runtime })
  }
  return { services, ignored, state, run, remember }
}


// Read-only browse of the installed packages, with the enable switch the host owns.
export function categoriesOf(rows) {
  const counts = { all: rows.length, enabled: 0, disabled: 0 }
  for (const row of rows) {
    if (row.decision === 'running' || row.decision === 'enabled') counts.enabled += 1
    else counts.disabled += 1
  }
  return counts
}

export function pageOf(rows, query, category, page, size) {
  const text = String(query ?? '').trim().toLowerCase()
  const filtered = rows.filter((row) => {
    if (category === 'enabled' && !(row.decision === 'running' || row.decision === 'enabled')) return false
    if (category === 'disabled' && (row.decision === 'running' || row.decision === 'enabled')) return false
    return text === '' || row.plugin.toLowerCase().includes(text)
  })
  const pages = Math.max(1, Math.ceil(filtered.length / size))
  const current = Math.min(Math.max(1, page), pages)
  return { items: filtered.slice((current - 1) * size, current * size), pages, current, total: filtered.length }
}

function BuiltinPluginsPanel({ config }) {
  const services = config?.publicConfig ?? {}
  const [state, setState] = useState({ rows: [], note: '', busy: false })
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('all')
  const [page, setPage] = useState(1)
  const load = useCallback(async () => {
    setState((current) => ({ ...current, busy: true }))
    try {
      const output = await callService(services.listService ?? 'pluginManager.list')
      setState({ rows: rowsOf(output), note: typeof output?.note === 'string' ? output.note : '', busy: false })
    } catch (error) {
      setState({ rows: [], note: error instanceof Error ? error.message : String(error), busy: false })
    }
  }, [services.listService])
  useEffect(() => {
    void load()
  }, [load])
  const counts = categoriesOf(state.rows)
  const view = pageOf(state.rows, query, category, page, 8)
  const toggle = async (row) => {
    const on = row.decision === 'running' || row.decision === 'enabled'
    await callService(services.enableService ?? 'pluginManager.setEnabled', { id: row.plugin, enabled: !on })
    await load()
  }
  return createElement(
    'section',
    { 'aria-label': 'Built-in plugins', 'data-agh-market-preview': 'sample' },
    createElement('strong', null, 'Built-in plugins'),
    createElement('div', { role: 'toolbar' },
      ['all', 'enabled', 'disabled'].map((name) => createElement('button', { key: name, type: 'button', 'aria-pressed': category === name, onClick: () => { setCategory(name); setPage(1) } }, `${name} (${String(counts[name])})`)),
      createElement('input', { type: 'search', value: query, placeholder: 'Search installed plugins', onChange: (event) => { setQuery(event.target.value); setPage(1) } })),
    state.note ? createElement('p', { role: 'status' }, state.note) : null,
    view.items.length === 0
      ? createElement('p', { role: 'status' }, 'No installed plugin matches this view.')
      : table(['Plugin', 'Version', 'State', 'Enable'], view.items, (row) => createElement('tr', { key: row.plugin },
          createElement('td', null, row.plugin),
          createElement('td', null, row.installed ?? '-'),
          createElement('td', null, row.decision ?? '-'),
          createElement('td', null, createElement('button', { type: 'button', disabled: state.busy, onClick: () => void toggle(row) }, row.decision === 'running' || row.decision === 'enabled' ? 'Disable' : 'Enable')))),
    createElement('div', { role: 'navigation' },
      createElement('button', { type: 'button', disabled: view.current <= 1, onClick: () => setPage(view.current - 1) }, 'Previous'),
      createElement('span', null, ` ${String(view.current)} / ${String(view.pages)} `),
      createElement('button', { type: 'button', disabled: view.current >= view.pages, onClick: () => setPage(view.current + 1) }, 'Next')),
  )
}

export function apply(ctx, config) {
  const removeTab = ctx.slots.inject('plugins.tab', () =>
    ctx.slots.register({ name: 'plugins.tab', key: 'plugin_updates', id: 'update-check' }, function PluginUpdatePanel() {
      const { services, state, run, remember, ignored } = useUpdates(config)
      const eligible = state.rows.filter((row) => row.decision === 'update')
      const isIgnored = (row) => ignored.some((entry) => entry.id === row.plugin && entry.version === row.latest)
      return createElement(
        'section',
        { 'aria-label': services.label ?? 'Plugin updates', 'data-agh-market-preview': 'sample' },
        createElement('strong', null, services.label ?? 'Plugin updates'),
        createElement(
          'div',
          { role: 'toolbar' },
          createElement('button', { type: 'button', disabled: state.busy, onClick: () => void run(services.checkService ?? 'pluginManager.check', { ignored, runtime: services.runtime }) }, 'Check for updates'),
          createElement('button', { type: 'button', disabled: state.busy || eligible.length === 0, onClick: () => void run(services.updateService ?? 'pluginManager.update', { ids: eligible.map((row) => row.plugin), runtime: services.runtime }) }, 'Update eligible'),
          createElement('button', { type: 'button', disabled: state.busy, onClick: async () => {
            const plan = await callService(services.restartService ?? 'pluginManager.restart', { confirm: false })
            const row = plan?.rows?.[0]
            const agreed = globalThis.confirm?.(`Restart ${String(row?.mode ?? 'manual')} ${String(row?.target ?? 'this host')}?`)
            if (agreed === true) await run(services.restartService ?? 'pluginManager.restart', { confirm: true })
          } }, 'Restart now'),
        ),
        state.note ? createElement('p', { role: 'status' }, state.note) : null,
        state.rows.length === 0
          ? createElement('p', { role: 'status' }, state.failed ? 'The plugin host service did not answer.' : 'No plugin row was returned by the host.')
          : table(['Plugin', 'Installed', 'Latest', 'Requires', 'Decision', 'Ignore'], state.rows, (row) => createElement('tr', { key: row.plugin },
              createElement('td', null, row.plugin),
              createElement('td', null, row.installed ?? '-'),
              createElement('td', null, row.latest ?? '-'),
              createElement('td', null, row.requires ?? '-'),
              createElement('td', null, row.decision ?? '-'),
              createElement('td', null, createElement('button', { type: 'button', disabled: row.latest === '-' || state.busy, onClick: () => remember(row, isIgnored(row)) }, isIgnored(row) ? 'Restore update' : 'Ignore this version')))),
      )
    }),
  )
  const removeStrip = ctx.slots.inject('plugins.detail.section', () =>
    ctx.slots.register({ name: 'plugins.detail.section', key: 'plugin_updates_strip', id: 'ignored-updates' }, function IgnoredUpdatesStrip({ owner }) {
      const { ignored, remember, run, state, services } = useUpdates(config)
      const subject = typeof owner?.subject?.id === 'string' ? owner.subject.id : typeof owner?.subject === 'string' ? owner.subject : ''
      const row = state.rows.find((entry) => entry.plugin === subject)
      if (ignored.length === 0 && subject === '') return null
      return createElement(
        'section',
        { 'aria-label': 'Bundle update state' },
        subject === ''
          ? null
          : createElement('div', { role: 'toolbar' },
              createElement('button', { type: 'button', disabled: state.busy, onClick: () => void run(services.checkService ?? 'pluginManager.check', { ids: [subject], ignored }) }, 'Check this bundle'),
              row === undefined
                ? createElement('span', null, ' no offered update')
                : createElement('span', null, ` ${String(row.installed)} to ${String(row.latest)}: ${String(row.decision)}`),
              createElement('button', { type: 'button', disabled: row === undefined || row.decision !== 'update', onClick: () => void run(services.updateService ?? 'pluginManager.update', { ids: [subject] }) }, 'Update this bundle')),
        createElement('strong', null, `${String(ignored.length)} ignored update(s)`),
        createElement('ul', null, ignored.map((entry) => createElement('li', { key: `${entry.id}@${entry.version}` },
          `${entry.id} ${entry.version}`,
          ' ',
          createElement('button', { type: 'button', onClick: () => remember({ plugin: entry.id, latest: entry.version }, true) }, 'Restore update')))),
      )
    }),
  )
  const removeBuiltin = ctx.slots.inject('plugins.tab', () =>
    ctx.slots.register({ name: 'plugins.tab', key: 'builtin_plugins', id: 'builtin-plugins' }, function BuiltinPlugins() {
      return createElement(BuiltinPluginsPanel, { config })
    }),
  )
  ctx.effect(() => () => {
    removeTab()
    removeStrip()
    removeBuiltin()
  })
}

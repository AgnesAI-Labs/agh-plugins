/* Agent squads panel for the Agnes Harness workbench.
 *
 * The panel reads the read-only query service `agents.squads`, which returns the live ledger
 * snapshot: squads with their members and pins, the recent formation operations with phase and
 * step progress, and the recent runs with phase and exit code. Nothing here writes; every change
 * goes through the squad tools, and the panel names the tool for each action.
 */
import React from 'react'

const h = React.createElement

const T = {
  en: {
    title: 'Agent squads',
    subtitle: 'Durable squads, formation operations and runs from the local agent-squads ledger.',
    squads: 'Squads',
    operations: 'Recent formations',
    runs: 'Recent runs',
    counts: 'squads · operations · runs awaiting launch',
    none: 'none',
    refresh: 'Refresh',
    loading: 'Loading…',
    failed: 'The agents.squads query is unavailable on this host, so squad data cannot be shown. Use squads_list, squad_formation_status and squads_runs to read the ledger.',
    members: 'members',
    lead: 'Lead',
    step: 'step',
    reviewer: 'reviewer',
    lessons: 'lessons',
    hint: 'Edit definitions with squads_create or squad_member_add, drive a formation with squad_formation_step, settle a caller-started run with squads_settle_run.',
  },
  'zh-CN': {
    title: 'Agent 小队',
    subtitle: '来自本地 agent-squads 账本的小队、编队操作与运行记录。',
    squads: '小队',
    operations: '最近编队',
    runs: '最近运行',
    counts: '小队 · 编队 · 待启动运行',
    none: '暂无',
    refresh: '刷新',
    loading: '读取中…',
    failed: '本宿主未提供 agents.squads 查询，无法显示小队数据；请用 squads_list、squad_formation_status、squads_runs 读取账本。',
    members: '名队员',
    lead: 'Lead',
    step: '步骤',
    reviewer: '评审',
    lessons: '条经验',
    hint: '用 squads_create 或 squad_member_add 修改定义，用 squad_formation_step 推进编队，用 squads_settle_run 结算调用方启动的运行。',
  },
}

function memberLine(member) {
  const pins = [member.runtime]
  if (member.harness !== undefined) pins.push(member.harness)
  if (member.preset !== undefined) pins.push(member.preset)
  if (member.permission !== undefined) pins.push(member.permission)
  if (member.model !== undefined) pins.push(member.model)
  return member.name + ' [' + pins.join(' · ') + ']'
}

function squadItem(squad, t) {
  const children = [h('strong', { key: 'n' }, squad.name), ' — ' + squad.members.length + ' ' + t.members + ' · ' + t.lead + ': ' + squad.lead]
  children.push(h('ul', { key: 'm', style: { margin: '2px 0 0 0' } }, squad.members.map((member) => h('li', { key: member.name }, memberLine(member)))))
  return h('li', { key: squad.id, style: { margin: '6px 0' } }, children)
}

function operationLine(operation, t) {
  const parts = [operation.formation, operation.phase, t.step + ' ' + operation.step]
  if (operation.reviewer !== null) parts.push(t.reviewer + ' ' + operation.reviewer)
  parts.push(operation.lessons + ' ' + t.lessons, operation.task)
  return h('li', { key: operation.id, style: { margin: '2px 0' } }, parts.join(' · '))
}

function runLine(run) {
  const parts = [run.kind, run.phase]
  if (run.target !== '') parts.push(run.target)
  if (run.exitCode !== undefined) parts.push('exit ' + run.exitCode)
  return h('li', { key: run.id, style: { margin: '2px 0', fontFamily: 'ui-monospace, monospace' } }, parts.join(' · '))
}

function makePanel(ctx) {
  return function SquadsPanel() {
    const locale = React.useSyncExternalStore(ctx.locale.subscribe, () => ctx.locale.locale)
    const t = T[locale] ?? T.en
    const [view, setView] = React.useState(null)
    const [busy, setBusy] = React.useState(true)
    const [failed, setFailed] = React.useState(false)
    const live = React.useRef(false)

    const load = React.useCallback(async () => {
      if (live.current) setBusy(true)
      try {
        const next = await ctx.profile.services.query('agents.squads', {})
        if (live.current) {
          setView(next)
          setFailed(false)
        }
      } catch {
        if (live.current) setFailed(true)
      } finally {
        if (live.current) setBusy(false)
      }
    }, [])

    React.useEffect(() => {
      live.current = true
      void load()
      return () => {
        live.current = false
      }
    }, [load])

    if (failed) {
      return h('main', { style: { padding: 18 } }, h('h1', { style: { fontSize: 19 } }, t.title), h('p', null, t.failed), h('button', { type: 'button', onClick: () => void load() }, t.refresh))
    }
    if (view === null) {
      return h('main', { style: { padding: 18 } }, h('h1', { style: { fontSize: 19 } }, t.title), h('p', null, t.loading))
    }
    if (view.ok === false) {
      return h('main', { style: { padding: 18 } },
        h('h1', { style: { fontSize: 19 } }, t.title),
        h('p', null, t.failed),
        h('p', { style: { opacity: 0.6 } }, String(view.error ?? '')),
        h('button', { type: 'button', onClick: () => void load() }, t.refresh))
    }

    const squads = Array.isArray(view.squads) ? view.squads : []
    const operations = Array.isArray(view.operations) ? view.operations : []
    const runs = Array.isArray(view.runs) ? view.runs : []
    const counts = view.counts ?? {}
    const summary = [(counts.squads ?? 0), (counts.operations ?? 0), (counts.pendingRuns ?? 0)].join(' · ')

    return h('main', { style: { padding: '18px 22px', maxWidth: 880 } },
      h('h1', { key: 't', style: { fontSize: 19, margin: 0 } }, t.title),
      h('p', { key: 's', style: { opacity: 0.75, marginTop: 6 } }, t.subtitle),
      h('p', { key: 'c', style: { opacity: 0.6 } }, t.counts + ': ' + summary),
      h('section', { key: 'sq', style: { marginTop: 16 } },
        h('h2', { style: { fontSize: 15 } }, t.squads),
        squads.length === 0 ? h('p', null, t.none) : h('ul', null, squads.map((squad) => squadItem(squad, t)))),
      h('section', { key: 'op', style: { marginTop: 16 } },
        h('h2', { style: { fontSize: 15 } }, t.operations),
        operations.length === 0 ? h('p', null, t.none) : h('ul', null, operations.map((operation) => operationLine(operation, t)))),
      h('section', { key: 'run', style: { marginTop: 16 } },
        h('h2', { style: { fontSize: 15 } }, t.runs),
        runs.length === 0 ? h('p', null, t.none) : h('ul', null, runs.map((run) => runLine(run)))),
      h('p', { key: 'h', style: { opacity: 0.6, marginTop: 18 } }, t.hint),
      h('button', { key: 'r', type: 'button', disabled: busy, onClick: () => void load() }, t.refresh))
  }
}

export function apply(ctx) {
  const disposer = ctx.homeEntries.register({
    id: 'agent-squads',
    placement: 'primary',
    order: 63,
    titleKey: 'Agent squads',
    icon: 'plugin',
    component: makePanel(ctx),
  })
  return () => {
    disposer?.()
  }
}

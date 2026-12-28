import React from 'react'

const h = React.createElement
const S = {
  en: {
    title: 'Agent Squads', squad: 'Squad name', create: 'Create squad', rename: 'Rename', remove: 'Delete',
    member: 'Member name', preset: 'Preset id', brief: 'Brief', add: 'Add member', run: 'Run member',
    goal: 'Task / goal', runSquad: 'Run squad', runs: 'Run history', harnesses: 'Harness profiles',
    hname: 'Profile name', hadapter: 'Adapter', saveHarness: 'Save profile', formations: 'Formations',
    phase: 'phase', confirm: 'Confirm briefing', start: 'Start step', budget: 'Raise token budget',
    empty: 'No squads yet.', exit: 'exit',
  },
  'zh-CN': {
    title: '智能体小队', squad: '小队名称', create: '创建小队', rename: '重命名', remove: '删除',
    member: '成员名称', preset: '预设 id', brief: '成员简报', add: '添加成员', run: '运行成员',
    goal: '任务 / 目标', runSquad: '运行小队', runs: '运行历史', harnesses: 'Harness 配置',
    hname: '配置名称', hadapter: '适配器', saveHarness: '保存配置', formations: '阵型',
    phase: '阶段', confirm: '确认简报', start: '启动步骤', budget: '提高 token 预算',
    empty: '暂无小队。', exit: '退出码',
  },
}

export function apply(ctx) {
  const services = ctx.profile.services
  function AgentsPage() {
    const locale = ctx.locale ? React.useSyncExternalStore(ctx.locale.subscribe, () => ctx.locale.locale) : 'en'
    const t = S[locale] ?? S.en
    const [state, setState] = React.useState({ squads: [], formations: [], harnesses: [], runs: [] })
    const [squadName, setSquadName] = React.useState('')
    const [draft, setDraft] = React.useState({})
    const [goal, setGoal] = React.useState({})
    const [harnessForm, setHarnessForm] = React.useState({ name: '', adapter: 'codex' })
    const [error, setError] = React.useState('')
    const [notice, setNotice] = React.useState('')
    const [busy, setBusy] = React.useState(false)
    const load = React.useCallback(async () => {
      try { setState(await services.query('agents.squads.list', {})) } catch (e) { setError(String(e?.message ?? e)) }
    }, [])
    React.useEffect(() => { load() }, [load])
    const run = async (input) => {
      setBusy(true); setError(''); setNotice('')
      try {
        const deleting = input.action === 'delete-squad' || input.action === 'remove-member'
        const running = input.action === 'run-member' || input.action === 'run-squad'
        const service = deleting ? 'agents.squads.delete' : running ? 'agents.squads.run' : 'agents.squads.apply'
        const payload = deleting
          ? { squadId: input.squadId, ...(input.memberId === undefined ? {} : { memberId: input.memberId }) }
          : input
        const result = await services.effect(service, payload, { operationId: 'agents-' + Date.now() + '-' + Math.random().toString(36).slice(2) })
        setNotice(result?.message?.slice(0, 300) ?? '')
        await load()
      } catch (e) { setError(String(e?.message ?? e)) }
      finally { setBusy(false) }
    }
    const box = { border: '1px solid var(--border, #4444)', borderRadius: 8, padding: 12, marginBottom: 12 }
    const row = { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', margin: '4px 0' }
    const input = (value, onChange, placeholder) => h('input', { value: value ?? '', placeholder, onChange: (e) => onChange(e.target.value) })
    const d = (id) => draft[id] ?? {}
    const setD = (id, patch) => setDraft({ ...draft, [id]: { ...d(id), ...patch } })

    return h('div', { style: { padding: 16, font: 'inherit' } },
      h('h2', null, t.title),
      error ? h('p', { style: { color: 'crimson' } }, error) : null,
      notice ? h('p', { style: { color: '#4a9' } }, notice) : null,
      h('div', { style: box },
        h('div', { style: row }, input(squadName, setSquadName, t.squad), h('button', { disabled: busy || !squadName.trim(), onClick: async () => { await run({ action: 'create-squad', name: squadName }); setSquadName('') } }, t.create))),
      state.squads.length === 0 ? h('p', null, t.empty) : state.squads.map((squad) => {
        const dd = d(squad.id)
        return h('div', { key: squad.id, style: box },
          h('div', { style: row },
            h('input', { value: dd.name ?? squad.name, onChange: (e) => setD(squad.id, { name: e.target.value }) }),
            h('button', { disabled: busy, onClick: () => run({ action: 'update-squad', squadId: squad.id, name: dd.name ?? squad.name }) }, t.rename),
            h('button', { disabled: busy, onClick: () => run({ action: 'delete-squad', squadId: squad.id }) }, t.remove)),
          h('ul', null, (squad.members ?? []).map((m) => h('li', { key: m.id },
            m.name + (m.harness ? ' · ' + m.harness : m.preset ? ' · ' + m.preset : '') + (m.brief ? ' — ' + m.brief.slice(0, 80) : ''),
            h('button', { style: { marginLeft: 6 }, disabled: busy, onClick: () => run({ action: 'remove-member', squadId: squad.id, memberId: m.id }) }, t.remove)))),
          h('div', { style: row },
            input(dd.member, (v) => setD(squad.id, { member: v }), t.member),
            input(dd.preset, (v) => setD(squad.id, { preset: v }), t.preset),
            input(dd.brief, (v) => setD(squad.id, { brief: v }), t.brief),
            h('button', { disabled: busy || !dd.member, onClick: async () => { await run({ action: 'add-member', squadId: squad.id, name: dd.member, preset: dd.preset, brief: dd.brief }); setD(squad.id, { member: '', preset: '', brief: '' }) } }, t.add)),
          h('div', { style: row },
            input(goal[squad.id], (v) => setGoal({ ...goal, [squad.id]: v }), t.goal),
            h('button', { disabled: busy, onClick: () => run({ action: 'run-squad', squadId: squad.id, goal: goal[squad.id] }) }, t.runSquad),
            h('button', { disabled: busy || !dd.member, onClick: () => run({ action: 'run-member', squadId: squad.id, memberId: (squad.members.find((m) => m.name === dd.member) ?? {}).id, goal: goal[squad.id] }) }, t.run)))
      }),
      h('h3', null, t.harnesses),
      h('ul', null, (state.harnesses ?? []).map((p) => h('li', { key: p.id }, p.name + ' · ' + (p.adapter ?? p.command) + (p.enabled === false ? ' · disabled' : '')))),
      h('div', { style: row },
        input(harnessForm.name, (v) => setHarnessForm({ ...harnessForm, name: v }), t.hname),
        h('select', { value: harnessForm.adapter, onChange: (e) => setHarnessForm({ ...harnessForm, adapter: e.target.value }) },
          ['codex', 'claude', 'kimi', 'antigravity'].map((id) => h('option', { key: id, value: id }, id))),
        h('button', { disabled: busy || !harnessForm.name, onClick: async () => { await run({ action: 'save-harness', name: harnessForm.name, adapter: harnessForm.adapter }); setHarnessForm({ name: '', adapter: 'codex' }) } }, t.saveHarness)),
      h('h3', null, t.formations),
      h('ul', null, (state.formations ?? []).map((op) => h('li', { key: op.id },
        op.squadName + ' · ' + op.formation + ' · ' + t.phase + ' ' + op.phase + (op.budgetTokens === undefined ? '' : ' · ' + (op.spendTokens ?? 0) + '/' + op.budgetTokens),
        h('button', { style: { marginLeft: 6 }, disabled: busy || op.phase !== 'briefing', onClick: () => run({ action: 'confirm-formation', operationId: op.id }) }, t.confirm),
        h('button', { style: { marginLeft: 6 }, disabled: busy || op.phase !== 'battle', onClick: () => run({ action: 'start-formation', operationId: op.id }) }, t.start),
        h('button', { style: { marginLeft: 6 }, disabled: busy, onClick: () => run({ action: 'save-formation-budget', operationId: op.id, budgetTokens: (op.spendTokens ?? 0) + 100000 }) }, t.budget)))),
      h('h3', null, t.runs),
      h('ul', null, (state.runs ?? []).map((r) => h('li', { key: r.id },
        (r.kind ?? 'run') + ' · ' + (r.status ?? '') + (r.exitCode === undefined ? '' : ' · ' + t.exit + ' ' + r.exitCode) + (r.harness ? ' · ' + r.harness : '') + (r.goal ? ' · ' + String(r.goal).slice(0, 80) : '')))))
  }
  ctx.homeEntries.register({ id: 'agent-squads', placement: 'secondary', component: AgentsPage })
}

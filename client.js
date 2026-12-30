/**
 * The browser half of the remote task board.
 *
 * The source ships React seats (detail seat, card badge, compose section,
 * settings card, log view). AGH third-party client modules get a home entry and
 * a `publicConfig` record, and this panel is the counterpart of the compose
 * section plus the target form: it holds real state, validates a card target,
 * previews the exact `task_board_ssh` call and hands it to the composer or the
 * clipboard. Run output comes back through the same tool call, and the board
 * projection carries the per-card phase for host surfaces that read projections.
 */
import { createElement as h, useMemo, useState } from 'react'

const TITLE = 'Remote task board (SSH)'

const FALLBACK_CONFIG = {
  actions: 'create,bind,read,run,status,log,followup,cancel',
  modes: 'direct,proxy',
  agents: 'dsh,claude,codex,custom',
  workspaces: 'in-place,git',
}

const ACTIONS = [
  ['create', 'Preflight the host, the agent and the workspace, then make the card and start it'],
  ['run', 'Start a bound card and return the run id, pid and log path'],
  ['status', 'One shape for a running and a settled run: phase, exit, bytes'],
  ['log', 'Tail the last filtered lines, follow a since cursor, or page raw bytes'],
  ['followup', 'Continue the same session, or start a fresh run with the previous summary'],
  ['cancel', 'Signal the recorded process group and record exit 143'],
]

const styles = {
  section: { padding: '24px', font: '15px/1.5 system-ui, sans-serif', color: 'var(--agh-text, #172637)', background: 'var(--agh-surface, #f7f9fc)', minHeight: '340px' },
  label: { display: 'block', marginTop: '12px', fontSize: '13px', color: 'var(--agh-muted, #5a6b82)' },
  input: { width: '100%', padding: '8px 10px', marginTop: '4px', border: '1px solid var(--agh-border, #dde4ef)', borderRadius: '6px', font: 'inherit', background: 'var(--agh-panel, #ffffff)' },
  row: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' },
  button: { marginTop: '14px', padding: '8px 14px', border: 0, borderRadius: '6px', background: 'var(--agh-accent, #204464)', color: '#ffffff', font: 'inherit', cursor: 'pointer' },
  pre: { marginTop: '12px', padding: '12px', background: 'var(--agh-panel, #ffffff)', border: '1px solid var(--agh-border, #dde4ef)', borderRadius: '6px', overflowX: 'auto', fontSize: '13px' },
  table: { borderSpacing: 0, width: '100%', marginTop: '16px', background: 'var(--agh-panel, #ffffff)' },
  th: { textAlign: 'left', padding: '8px 12px', background: 'var(--agh-accent, #204464)', color: '#ffffff', fontWeight: 600, fontSize: '13px' },
  td: { textAlign: 'left', padding: '6px 12px', borderTop: '1px solid var(--agh-border, #dde4ef)' },
  note: { marginTop: '10px', fontSize: '13px', color: 'var(--agh-muted, #5a6b82)' },
}

function readConfig(props) {
  const config = props?.config ?? props?.publicConfig ?? {}
  const pick = (key) => (typeof config[key] === 'string' && config[key] !== '' ? config[key].split(',') : FALLBACK_CONFIG[key].split(','))
  return { modes: pick('modes'), agents: pick('agents'), workspaces: pick('workspaces') }
}

function quote(value) {
  return JSON.stringify(value)
}

function buildCall(form) {
  const parts = ['action: "create"', `host: ${quote(form.host)}`, `mode: ${quote(form.mode)}`, `agent: ${quote(form.agent)}`, `workspaceKind: ${quote(form.workspaceKind)}`]
  if (form.workspaceKind === 'in-place' && form.workspacePath.trim() !== '') parts.push(`workspacePath: ${quote(form.workspacePath.trim())}`)
  if (form.workspaceKind === 'git' && form.repositoryUrl.trim() !== '') parts.push(`repositoryUrl: ${quote(form.repositoryUrl.trim())}`)
  if (form.title.trim() !== '') parts.push(`title: ${quote(form.title.trim())}`)
  if (form.prompt.trim() !== '') parts.push(`prompt: ${quote(form.prompt.trim())}`)
  parts.push('run: true', 'wait: true')
  return `task_board_ssh {${parts.join(', ')}}`
}

function validate(form) {
  const problems = []
  if (form.host.trim() === '') problems.push('host alias is required')
  if (form.prompt.trim() === '') problems.push('prompt is required')
  if (form.workspaceKind === 'in-place' && !form.workspacePath.trim().startsWith('/')) problems.push('workspacePath must be absolute')
  if (form.workspaceKind === 'git' && form.repositoryUrl.trim().startsWith('-')) problems.push('repositoryUrl may not start with "-"')
  return problems
}

function Field({ label, children }) {
  return h('label', { style: styles.label }, label, children)
}

function BoardPanel(props) {
  const options = readConfig(props)
  const [form, setForm] = useState({
    host: '',
    mode: options.modes[0] ?? 'direct',
    agent: options.agents[0] ?? 'dsh',
    workspaceKind: options.workspaces[0] ?? 'in-place',
    workspacePath: '',
    repositoryUrl: '',
    title: '',
    prompt: '',
  })
  const [copied, setCopied] = useState('')
  const problems = useMemo(() => validate(form), [form])
  const call = useMemo(() => buildCall(form), [form])
  const update = (key) => (event) => setForm({ ...form, [key]: event.target.value })

  const copy = () => {
    const text = call
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(text).then(() => setCopied('Copied the call to the clipboard.'), () => setCopied('Select the preview and copy it.'))
        return
      }
    } catch {}
    setCopied('Select the preview and copy it.')
  }

  return h('section', { style: styles.section, 'data-agh-region': 'task-board-ssh', 'data-agh-market-preview': 'sample' },
    h('h1', { style: { margin: '0 0 4px', fontSize: '20px' } }, TITLE),
    h('p', { style: styles.note },
      'Compose a card for a host alias from the configured allowlist. The panel validates the target and shows the exact call the agent runs.'),
    h('div', { style: styles.row },
      h(Field, { label: 'Host alias' }, h('input', { style: styles.input, value: form.host, onChange: update('host'), placeholder: 'build-box' })),
      h(Field, { label: 'Mode' }, h('select', { style: styles.input, value: form.mode, onChange: update('mode') }, options.modes.map((mode) => h('option', { key: mode, value: mode }, mode))))),
    h('div', { style: styles.row },
      h(Field, { label: 'Agent' }, h('select', { style: styles.input, value: form.agent, onChange: update('agent') }, options.agents.map((agent) => h('option', { key: agent, value: agent }, agent)))),
      h(Field, { label: 'Workspace' }, h('select', { style: styles.input, value: form.workspaceKind, onChange: update('workspaceKind') }, options.workspaces.map((kind) => h('option', { key: kind, value: kind }, kind))))),
    form.workspaceKind === 'in-place'
      ? h(Field, { label: 'Remote directory' }, h('input', { style: styles.input, value: form.workspacePath, onChange: update('workspacePath'), placeholder: '~/builds/app' }))
      : h(Field, { label: 'Repository address' }, h('input', { style: styles.input, value: form.repositoryUrl, onChange: update('repositoryUrl'), placeholder: 'git@example.invalid:group/app.git' })),
    h(Field, { label: 'Title' }, h('input', { style: styles.input, value: form.title, onChange: update('title'), placeholder: 'Nightly build' })),
    h(Field, { label: 'Prompt' }, h('textarea', { style: { ...styles.input, minHeight: '72px' }, value: form.prompt, onChange: update('prompt'), placeholder: 'Run the test suite and report failures' })),
    problems.length > 0
      ? h('p', { style: { ...styles.note, color: 'var(--agh-danger, #a1261b)' } }, `Needs: ${problems.join('; ')}`)
      : h('p', { style: styles.note }, 'Target looks valid. Preflight still checks the host, the agent program and the workspace before a card is created.'),
    h('pre', { style: styles.pre, 'aria-label': 'card call preview' }, call),
    h('button', { type: 'button', style: styles.button, onClick: copy, disabled: problems.length > 0 }, 'Copy the card call'),
    copied === '' ? null : h('p', { style: styles.note }, copied),
    h('h2', { style: { fontSize: '16px', margin: '22px 0 0' } }, 'Card actions'),
    h('table', { style: styles.table },
      h('tbody', null, ACTIONS.map(([action, description]) => h('tr', { key: action },
        h('td', { style: styles.td }, h('code', null, action)),
        h('td', { style: styles.td }, description))))))
}

export function apply(ctx) {
  ctx.homeEntries.register({
    id: 'task-board-ssh',
    placement: 'primary',
    order: 55,
    titleKey: TITLE,
    icon: 'plugin',
    component: BoardPanel,
  })
}

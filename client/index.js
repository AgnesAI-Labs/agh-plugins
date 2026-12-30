/* Market workshop — browser module.
 *
 * The upstream package was a card in a settings panel: it browsed skins, pets
 * and presets, showed a category filter and offered one install action per
 * asset. This module keeps that shape as a declared profile page:
 *
 * - three kind tabs, a search field and a category filter over the catalog;
 * - one card per asset with its version, file count and install plan;
 * - the plan rows are computed with the same rules as the host tool
 *   `market_plan`, so what the page shows is exactly what the tool accepts.
 *
 * The page ships a small fictional sample catalog so a fresh install shows the
 * real layout; "刷新目录" replaces it with the published manifest when the
 * market is reachable. Nothing here writes files or sends credentials.
 */

import React from 'react'

const ORIGIN = 'https://dsh-market.com'

const KIND_DIR = { skin: 'skins', pet: 'pets', preset: 'agent-presets', plugin: 'plugins' }
const KIND_MANIFEST = { skin: 'skins', pet: 'pets', preset: 'presets', plugin: 'plugins', picks: 'editor-picks' }
const KIND_ID_RE = {
  skin: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
  pet: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
  preset: /^[a-z0-9][a-z0-9-]*$/,
  plugin: /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]{0,63}$/,
}
const SAFE_REL_RE = /^[A-Za-z0-9._][A-Za-z0-9._\-/]{0,199}$/

const TABS = [
  { kind: 'picks', zh: '精选', en: 'Picks', picked: true },
  { kind: 'skin', zh: '皮肤', en: 'Skins' },
  { kind: 'pet', zh: '宠物', en: 'Pets' },
  { kind: 'plugin', zh: '插件', en: 'Plugins' },
  { kind: 'preset', zh: '预设', en: 'Presets' },
]

/* Fictional sample entries: stable ids, public names, no real user data. */
const SAMPLE = [
  { kind: 'skin', id: 'aurora-dawn', version: '1.2.0', category: 'theme', picked: true, files: ['theme.css', 'preview.png'] },
  { kind: 'skin', id: 'paper-ink', version: '0.9.4', category: 'theme', files: ['theme.css', 'tokens.json'] },
  { kind: 'skin', id: 'midnight-slate', version: '2.0.1', category: 'dark', files: ['theme.css'] },
  { kind: 'pet', id: 'snow-fox', version: '1.0.3', category: 'companion', picked: true, files: ['pet.json', 'idle.png', 'walk.png'] },
  { kind: 'pet', id: 'kettle-cat', version: '0.5.0', category: 'companion', files: ['pet.json', 'idle.png'] },
  { kind: 'pet', id: 'tiny-whale', version: '1.1.0', category: 'ambient', files: ['pet.json', 'swim.png'] },
  { kind: 'preset', id: 'code-reviewer', version: '3.1.0', category: 'work', picked: true, files: ['preset.json', 'README.md'] },
  { kind: 'preset', id: 'release-notes', version: '1.4.2', category: 'work', files: ['preset.json'] },
  { kind: 'preset', id: 'study-buddy', version: '0.8.1', category: 'study', files: ['preset.json', 'prompt.md'] },
  { kind: 'plugin', id: '@sample/market-peek', version: '0.3.2', category: 'work', picked: true, spec: '@sample/market-peek@0.3.2', files: [] },
  { kind: 'plugin', id: '@sample/preset-linter', version: '1.0.0', category: 'work', spec: '@sample/preset-linter@1.0.0', files: [] },
  { kind: 'plugin', id: 'sample-pet-runner', version: '0.6.1', category: 'ambient', spec: 'sample-pet-runner@0.6.1', files: [] },
]

const CATEGORIES = [
  { id: 'all', zh: '全部', en: 'All' },
  { id: 'theme', zh: '主题', en: 'Theme' },
  { id: 'dark', zh: '深色', en: 'Dark' },
  { id: 'companion', zh: '陪伴', en: 'Companion' },
  { id: 'ambient', zh: '环境', en: 'Ambient' },
  { id: 'work', zh: '工作', en: 'Work' },
  { id: 'study', zh: '学习', en: 'Study' },
]

function isSafeRel(rel) {
  if (typeof rel !== 'string' || !SAFE_REL_RE.test(rel)) return false
  if (rel.includes('..') || rel.includes('//') || rel.startsWith('/') || rel.endsWith('/')) return false
  return !rel.split('/').some((seg) => seg === '.' || seg === '')
}

/** Same rules as the host `market_plan` tool: one row per validated file of a
 * file-backed asset kind (skin, pet, preset). */
export function planRows(kind, id, files) {
  const idRule = KIND_ID_RE[kind]
  if (!idRule || !idRule.test(String(id || ''))) return []
  /* Community plugins carry no file list and install from a registry spec, so
     they yield no plan rows here; their spec is validated by the
     market_plugin_resolve tool instead. */
  if (kind === 'plugin') return []
  const rows = []
  const seen = new Set()
  for (const rel of Array.isArray(files) ? files : []) {
    if (!isSafeRel(rel) || seen.has(rel)) return []
    seen.add(rel)
    rows.push({ rel, target: `${KIND_DIR[kind]}/${id}/${rel}`, source: `assets/${KIND_MANIFEST[kind]}/${id}/${rel}` })
  }
  return rows
}

/** Editor picks are references { kind, id } into the other manifests, not
 * catalog entries of their own. Resolve them against the entries already on
 * screen: mark the referenced cards and add a card only for a reference that is
 * not present yet. Returns null when no reference survives validation, so the
 * caller can keep the current catalog instead of emptying it. */
export function applyEditorPicks(current, records) {
  const refs = (Array.isArray(records) ? records : [])
    .map((record) => ({ kind: record && record.kind, id: record && record.id }))
    .filter((ref) => KIND_ID_RE[ref.kind] && typeof ref.id === 'string' && KIND_ID_RE[ref.kind].test(ref.id))
  if (refs.length === 0) return null
  const next = (Array.isArray(current) ? current : []).map((entry) => ({
    ...entry,
    picked: refs.some((ref) => ref.kind === entry.kind && ref.id === entry.id),
  }))
  for (const ref of refs) {
    if (!next.some((entry) => entry.kind === ref.kind && entry.id === ref.id)) {
      next.push({ kind: ref.kind, id: ref.id, version: '', category: 'all', picked: true, spec: '', files: [] })
    }
  }
  return next
}

function kindLabel(kind, lang) {
  const tab = TABS.find((entry) => entry.kind === kind)
  return tab ? (lang === 'en' ? tab.en : tab.zh) : kind
}

function useLang(ctx) {
  let locale = 'zh-CN'
  try {
    locale = (ctx && ctx.locale && ctx.locale.locale) || locale
  } catch {
    /* keep Chinese labels */
  }
  return locale.startsWith('en') ? 'en' : 'zh-CN'
}

function MarketPage(props) {
  const { context } = props
  const lang = useLang(context)
  const [kind, setKind] = React.useState('skin')
  const [query, setQuery] = React.useState('')
  const [category, setCategory] = React.useState('all')
  const [items, setItems] = React.useState(SAMPLE)
  const [live, setLive] = React.useState(false)
  const [status, setStatus] = React.useState('')
  const [openId, setOpenId] = React.useState('')
  const [busy, setBusy] = React.useState('')

  /* One action per card. It validates the entry with the same rules as the host
     `market_plan` tool, then hands the exact `market_install` call to the
     operator: copy it, and the chat side runs it. A page module has no direct
     file access, so this is the honest boundary of the browser half. */
  const install = async (item) => {
    setBusy(item.id)
    const spec = item.kind === 'plugin' ? (item.spec || item.id) : ''
    const call = item.kind === 'plugin'
      ? `market_plugin_resolve { spec: '${spec}' }`
      : `market_install { kind: '${item.kind}', id: '${item.id}', root: '<absolute path>' }`
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(call)
      }
      setStatus(
        label(`已生成安装请求（已复制）：${call}`, `Install request ready (copied): ${call}`),
      )
      setItems((current) => current.map((entry) => (entry === item ? { ...entry, queued: true } : entry)))
    } catch {
      setStatus(label(`安装请求：${call}`, `Install request: ${call}`))
    } finally {
      setBusy('')
    }
  }

  const refresh = async () => {
    const view = kind
    setStatus(lang === 'en' ? 'Reading the published manifest…' : '正在读取集市清单…')
    try {
      const res = await fetch(`${ORIGIN}/manifest/${KIND_MANIFEST[view]}.json`, {
        signal: AbortSignal.timeout(6000),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json()
      const records = (Array.isArray(data.items) ? data.items : []).filter(
        (item) => item && typeof item.id === 'string',
      )

      if (view === 'picks') {
        /* Editor picks resolve against the entries already on screen, so the
           grid and the other tabs keep their cards after a refresh. */
        const resolved = applyEditorPicks(items, records)
        if (resolved === null) throw new Error('empty')
        setItems(resolved)
        setStatus(lang === 'en' ? `Loaded ${resolved.filter((entry) => entry.picked).length} editor picks.` : `已载入 ${resolved.filter((entry) => entry.picked).length} 条编辑精选。`)
      } else {
        const next = records.map((item) => ({
          kind: view,
          id: item.id,
          version: typeof item.version === 'string' ? item.version : '',
          category: typeof item.category === 'string' ? item.category : 'all',
          files: Array.isArray(item.files) ? item.files : [],
          spec: typeof item.spec === 'string' ? item.spec : '',
          picked: item.picked === true,
        }))
        if (next.length === 0) throw new Error('empty')
        /* Replace only this view's entries so the other tabs keep their cards. */
        setItems((current) => [...current.filter((entry) => entry.kind !== view), ...next])
        setStatus(lang === 'en' ? `Loaded ${next.length} entries from the market.` : `已从集市载入 ${next.length} 条。`)
      }
      setLive(true)
    } catch {
      setStatus(
        lang === 'en'
          ? 'The market did not answer; the catalog on screen stays as it is.'
          : '集市没有应答；屏幕上的目录保持不变。',
      )
    }
  }

  const visible = items.filter((item) => {
    if (kind === 'picks' ? item.picked !== true : item.kind !== kind) return false
    if (category !== 'all' && item.category !== category) return false
    const needle = query.trim().toLowerCase()
    return needle === '' || item.id.toLowerCase().includes(needle)
  })

  const label = (zh, en) => (lang === 'en' ? en : zh)

  return React.createElement(
    'section',
    { className: 'market-page', 'data-agh-market-preview': 'sample' },
    React.createElement(
      'header',
      { className: 'market-head' },
      React.createElement('h1', null, label('集市工作坊', 'Market workshop')),
      React.createElement(
        'p',
        null,
        label(
          '浏览皮肤、宠物与预设，先看安装计划，再用 market_install 落盘。',
          'Browse skins, pets and presets, inspect the install plan, then run market_install.',
        ),
      ),
      React.createElement(
        'div',
        { className: 'market-badges' },
        React.createElement(
          'span',
          { className: live ? 'market-tag market-tag-live' : 'market-tag' },
          live ? label('实时目录', 'live catalog') : label('示例目录', 'sample catalog'),
        ),
        React.createElement('span', { className: 'market-tag' }, label('原子安装 + 校验', 'atomic + hashed')),
      ),
    ),
    React.createElement(
      'div',
      { className: 'market-toolbar' },
      React.createElement(
        'div',
        { className: 'market-tabs', role: 'tablist' },
        TABS.map((tab) =>
          React.createElement(
            'button',
            {
              key: tab.kind,
              type: 'button',
              role: 'tab',
              'aria-selected': kind === tab.kind ? 'true' : 'false',
              className: kind === tab.kind ? 'market-tab market-tab-on' : 'market-tab',
              onClick: () => {
                setKind(tab.kind)
                setOpenId('')
              },
            },
            `${label(tab.zh, tab.en)} · ${items.filter((item) => (tab.picked ? item.picked === true : item.kind === tab.kind)).length}`,
          ),
        ),
      ),
      React.createElement('input', {
        className: 'market-search',
        type: 'search',
        value: query,
        placeholder: label('按 id 搜索资产', 'Search assets by id'),
        onChange: (event) => setQuery(event.target.value),
      }),
      React.createElement(
        'button',
        { type: 'button', className: 'market-refresh', onClick: refresh },
        label('刷新目录', 'Refresh catalog'),
      ),
    ),
    React.createElement(
      'div',
      { className: 'market-chips' },
      CATEGORIES.map((chip) =>
        React.createElement(
          'button',
          {
            key: chip.id,
            type: 'button',
            className: category === chip.id ? 'market-chip market-chip-on' : 'market-chip',
            onClick: () => setCategory(chip.id),
          },
          label(chip.zh, chip.en),
        ),
      ),
    ),
    status ? React.createElement('p', { className: 'market-status' }, status) : null,
    React.createElement(
      'div',
      { className: 'market-grid' },
      visible.map((item) => {
        const rows = planRows(item.kind, item.id, item.files)
        const open = openId === item.id
        return React.createElement(
          'article',
          { key: `${item.kind}:${item.id}`, className: 'market-card' },
          React.createElement(
            'div',
            { className: 'market-card-top' },
            React.createElement('strong', null, item.id),
            React.createElement('span', { className: 'market-kind' }, kindLabel(item.kind, lang)),
          ),
          React.createElement(
            'div',
            { className: 'market-meta' },
            React.createElement('span', null, `v${item.version || '—'}`),
            React.createElement('span', null, label(`${item.files.length} 个文件`, `${item.files.length} files`)),
            React.createElement('span', null, item.category),
          ),
          React.createElement(
            'div',
            { className: 'market-actions' },
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'market-plan',
                onClick: () => setOpenId(open ? '' : item.id),
              },
              open ? label('收起计划', 'Hide plan') : label('查看计划', 'Show plan'),
            ),
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'market-install',
                disabled: busy === item.id,
                onClick: () => install(item),
              },
              busy === item.id ? label('安装中…', 'Installing…') : label('一键安装', 'Install'),
            ),
            React.createElement(
              'code',
              null,
              item.kind === 'plugin'
                ? `market_plugin_resolve { spec: '${item.spec || item.id}' }`
                : `market_install { kind: '${item.kind}', id: '${item.id}', root: '<absolute path>' }`,
            ),
          ),
          open
            ? React.createElement(
                'table',
                { className: 'market-plan-table' },
                React.createElement(
                  'thead',
                  null,
                  React.createElement(
                    'tr',
                    null,
                    React.createElement('th', null, '#'),
                    React.createElement('th', null, label('文件', 'file')),
                    React.createElement('th', null, label('安装到', 'installs to')),
                  ),
                ),
                React.createElement(
                  'tbody',
                  null,
                  rows.map((row, index) =>
                    React.createElement(
                      'tr',
                      { key: row.rel },
                      React.createElement('td', null, index + 1),
                      React.createElement('td', null, row.rel),
                      React.createElement('td', null, row.target),
                    ),
                  ),
                ),
              )
            : null,
        )
      }),
    ),
    visible.length === 0
      ? React.createElement(
          'p',
          { className: 'market-status' },
          label('当前筛选下没有条目，换个分类或清空搜索。', 'Nothing matches this filter; pick another category.'),
        )
      : null,
    React.createElement(
      'footer',
      { className: 'market-foot' },
      label(
        '安装会写入本地资产目录，并留下 provenance 文件记录每个文件的 sha256。',
        'Installs land in the local asset directory with a provenance file listing every sha256.',
      ),
    ),
  )
}

export function apply(ctx) {
  let disposeEntry = () => {}
  if (ctx && ctx.homeEntries && typeof ctx.homeEntries.register === 'function') {
    disposeEntry =
      ctx.homeEntries.register({
        id: 'market',
        placement: 'primary',
        icon: 'globe',
        titleKey: 'market.nav',
        order: 58,
        component: () => React.createElement(MarketPage, { context: ctx }),
      }) || (() => {})
  }
  return () => {
    disposeEntry()
  }
}

export const inject = ['slots']

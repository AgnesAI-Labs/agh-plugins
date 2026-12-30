/* Market workshop — browser module (profile page).
 *
 * Port of the upstream in-GUI workshop card. The page reads the published
 * catalog itself, exactly like the card did:
 *
 * - all four catalogs plus the editor-picks list and the site stats load on
 *   mount (one request per manifest, in parallel), and a reload button repeats
 *   the same reads;
 * - the upstream category vocabulary drives the chips per tab (skins and pets
 *   publish no category, so they show no chips);
 * - ranking is device-backed likes first, then the manifest order, and a like
 *   is stored on this browser against an anonymous device id;
 * - each card shows the Workshop install count, the npm download count for
 *   npm-backed plugins, its repository / preview links, and the validated
 *   install call;
 * - a bulk action collects the install calls for everything on screen.
 *
 * A profile page cannot reach the host file system or the host tool surface
 * (the author reference: there is no ctx.tools.invoke from the browser), so
 * the install action hands the exact `market_install` / `market_plugin_resolve`
 * call to the operator through the clipboard and renders the outcome on that
 * card. Nothing here claims to have written anything.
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
  { kind: 'picks', zh: '编辑推荐', en: "Editor's picks", picked: true },
  { kind: 'skin', zh: '皮肤', en: 'Skins' },
  { kind: 'pet', zh: '宠物', en: 'Pets' },
  { kind: 'plugin', zh: '插件', en: 'Plugins' },
  { kind: 'preset', zh: '预设', en: 'Presets' },
]

/* Upstream category ids (src/client/categories.ts): community entries use the
   seven shared ids, presets use the preset set. */
const CATEGORY_IDS = ['ui', 'agent', 'tools', 'knowledge', 'integration', 'security', 'utility']
const PRESET_CATEGORY_IDS = ['roleplay', 'other']
const CATEGORY_LABEL = {
  ui: ['界面', 'UI'],
  agent: ['Agent', 'Agent'],
  tools: ['工具', 'Tools'],
  knowledge: ['知识', 'Knowledge'],
  integration: ['集成', 'Integration'],
  security: ['安全', 'Security'],
  utility: ['实用', 'Utility'],
  roleplay: ['角色扮演', 'Roleplay'],
  other: ['其他', 'Other'],
}

/* Only the market preview renders this fixture, and only when the page is
   opened with the preview query; a normal install starts from the live
   catalog, never from invented ids. */
const SAMPLE = [
  { kind: 'skin', id: 'aurora-dawn', name: '极光黎明', nameEn: 'Aurora Dawn', version: '1.2.0', author: 'sample-studio', description: '柔和的极光主题。', descriptionEn: 'Soft polar light theme.', rank: 1, files: ['theme.css', 'preview.png'], preview: [], repo: 'https://example.com/sample/skins/aurora-dawn', order: 0, picked: true },
  { kind: 'skin', id: 'paper-ink', name: '纸墨', nameEn: 'Paper Ink', version: '0.9.4', author: 'sample-studio', description: '纸与墨的配色。', descriptionEn: 'Paper and ink palettes.', rank: 2, files: ['theme.css', 'tokens.json'], preview: [], repo: 'https://example.com/sample/skins/paper-ink', order: 1 },
  { kind: 'pet', id: 'snow-fox', name: '雪狐', nameEn: 'Snow Fox', version: '1.0.3', author: 'sample-studio', description: '一只小北极狐。', descriptionEn: 'A small arctic fox.', rank: 1, files: ['pet.json', 'idle.png'], preview: [], order: 2 },
  { kind: 'preset', id: 'code-reviewer', name: '代码审阅', nameEn: 'Code reviewer', version: '3.1.0', author: 'sample-studio', description: '审阅一段改动。', descriptionEn: 'Review a diff.', category: 'other', rank: 1, files: ['preset.json'], preview: [], order: 3 },
  { kind: 'plugin', id: '@sample/market-peek', name: '目录速览', nameEn: 'Catalog peek', version: '0.3.2', author: 'sample-studio', description: '只读目录速览。', descriptionEn: 'Read-only catalog peek.', category: 'tools', subcategory: 'dev', npm: '@sample/market-peek@0.3.2', rank: 1, files: [], preview: [], repo: 'https://example.com/sample/market-peek', order: 4 },
]

function isSafeRel(rel) {
  if (typeof rel !== 'string' || !SAFE_REL_RE.test(rel)) return false
  if (rel.includes('..') || rel.includes('//') || rel.startsWith('/') || rel.endsWith('/')) return false
  return !rel.split('/').some((seg) => seg === '.' || seg === '')
}

/** Same rules as the host `market_plan` tool: one row per validated file of a
 * file-backed asset kind (skin, pet, preset). Plugins install by spec. */
export function planRows(kind, id, files) {
  const idRule = KIND_ID_RE[kind]
  if (!idRule || !idRule.test(String(id || ''))) return []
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
 * entries of their own: resolve them against the catalog and mark matches,
 * adding a card only for a reference the catalog does not hold yet. */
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
      next.push({ kind: ref.kind, id: ref.id, files: [], spec: '', picked: true, order: next.length })
    }
  }
  return next
}

/** Rank one tab the way the Workshop site does: vote count first, then the
 * manifest rank (missing rank sorts last). */
export function rankEntries(entries, votes, kind) {
  const bucket = (votes && votes[kind]) || {}
  return (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry.kind === kind)
    .map((entry) => ({ ...entry, votes: Number(bucket[entry.id] ?? 0) || 0 }))
    .sort((a, b) => b.votes - a.votes || (a.rank ?? 999) - (b.rank ?? 999))
}

/** The install spec of a plugin entry: the manifest's npm name, else its
 * repository, else the id (the same order the upstream store uses). */
export function pluginSpec(entry) {
  if (!entry) return ''
  return entry.npm || entry.repo || entry.id
}

/** The install call a page can honestly hand over for one card. */
export function installCall(entry) {
  if (!entry) return ''
  if (entry.kind === 'plugin') {
    return `market_plugin_resolve { spec: '${pluginSpec(entry)}' }`
  }
  return `market_install { kind: '${entry.kind}', id: '${entry.id}', root: '<absolute path>' }`
}

function externalUrl(value) {
  if (typeof value !== 'string' || value === '') return ''
  return /^https?:\/\//i.test(value) ? value : ''
}

/** Preview assets are published as paths relative to the market origin
 * ('a.png', 'previews/idle.gif', '/previews/x.png') as well as absolute URLs. */
function previewUrl(value) {
  if (typeof value !== 'string' || value === '') return ''
  if (/^https?:\/\//i.test(value)) return value
  return `${ORIGIN}/${value.replace(/^\/+/, '')}`
}

/** The per-card preview action the upstream card renders for every kind: the
 * skin simulator for skins, the Workshop site otherwise. */
export function previewAction(entry) {
  if (!entry) return ''
  if (entry.kind === 'skin') {
    return `${ORIGIN}/preview.html?skin=${encodeURIComponent(entry.id)}&theme=light&chrome=0`
  }
  return `${ORIGIN}/`
}

function readJson(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key)
    return raw === null ? fallback : JSON.parse(raw)
  } catch {
    return fallback
  }
}

function writeJson(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* a blocked storage keeps the session's likes in memory only */
  }
}

function deviceId() {
  const key = 'agh-market-device'
  const existing = readJson(key, null)
  if (typeof existing === 'string' && existing !== '') return existing
  let id = ''
  try {
    id = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `d-${Date.now().toString(36)}`
  } catch {
    id = `d-${Date.now().toString(36)}`
  }
  writeJson(key, id)
  return id
}

function previewMode() {
  try {
    return String(window.location.search || '').includes('agh-market-preview=sample')
  } catch {
    return false
  }
}

function categoryList(kind) {
  /* Editor picks are a pinned, hand-curated list: no search box, no chips. */
  if (kind === 'picks') return []
  if (kind === 'preset') return PRESET_CATEGORY_IDS
  if (kind === 'skin' || kind === 'pet') return []
  return CATEGORY_IDS
}

function label(zh, en, lang) {
  return lang === 'en' ? en : zh
}

/** One catalog entry from a manifest record, using the published field names
 * (id, name/nameEn/displayName, description/descriptionEn, rank, version,
 * preview {light,dark}, previews, spritesheet, category, subcategory, npm,
 * repo, tags). */
function normalize(kind, record, index) {
  const id = typeof record && typeof record.id === 'string' ? record.id : ''
  if (!id || !KIND_ID_RE[kind].test(id)) return null
  const preview = record.preview && typeof record.preview === 'object' ? record.preview : null
  const previewUrls = [
    preview && previewUrl(preview.light),
    preview && previewUrl(preview.dark),
    previewUrl(record.spritesheet),
  ].concat(Array.isArray(record.previews) ? record.previews.map(previewUrl) : []).filter(Boolean)
  return {
    kind,
    id,
    name: typeof record.name === 'string' ? record.name : '',
    nameEn: typeof record.nameEn === 'string' ? record.nameEn : '',
    displayName: typeof record.displayName === 'string' ? record.displayName : '',
    version: typeof record.version === 'string' ? record.version : '',
    author: typeof record.author === 'string' ? record.author : '',
    description: typeof record.description === 'string' ? record.description : '',
    descriptionEn: typeof record.descriptionEn === 'string' ? record.descriptionEn : '',
    category: typeof record.category === 'string' ? record.category : '',
    subcategory: typeof record.subcategory === 'string' ? record.subcategory : '',
    rank: Number.isFinite(Number(record.rank)) ? Number(record.rank) : null,
    tags: Array.isArray(record.tags) ? record.tags.filter((tag) => typeof tag === 'string') : [],
    files: Array.isArray(record.files) ? record.files.filter(isSafeRel) : [],
    npm: typeof record.npm === 'string' ? record.npm : '',
    repo: externalUrl(record.repo),
    preview: previewUrls,
    order: index,
  }
}

async function getJson(url) {
  /* No client-side abort: the published manifest is ~190 KiB and can take a
     minute on a slow link, so an arbitrary deadline made a healthy market look
     offline (upstream issue #1941). */
  const res = await fetch(url)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

function useLang(ctx) {
  const read = () => {
    try {
      return (ctx && ctx.locale && ctx.locale.locale) || 'zh-CN'
    } catch {
      return 'zh-CN'
    }
  }
  const locale = ctx && ctx.locale && typeof ctx.locale.subscribe === 'function'
    ? React.useSyncExternalStore(ctx.locale.subscribe, read, read)
    : read()
  return String(locale).startsWith('en') ? 'en' : 'zh-CN'
}

function MarketPage(props) {
  const { context } = props
  const host = binding && binding.locale ? binding : context
  const lang = useLang(host)
  const t = (zh, en) => label(zh, en, lang)

  const [tab, setTab] = React.useState('picks')
  const [query, setQuery] = React.useState('')
  const [category, setCategory] = React.useState('all')
  const [entries, setEntries] = React.useState([])
  const [stats, setStats] = React.useState({ skin: {}, pet: {}, plugin: {}, preset: {}, installs: {}, npm: {} })
  const [liked, setLiked] = React.useState(() => readJson('agh-market-liked', {}))
  const [state, setState] = React.useState('loading')
  const [status, setStatus] = React.useState('')
  const [copied, setCopied] = React.useState({})
  const [openId, setOpenId] = React.useState('')

  const load = React.useCallback(async () => {
    if (previewMode()) {
      setEntries(SAMPLE.map((entry, index) => ({ ...entry, order: index })))
      setStats({ skin: {}, pet: {}, plugin: {}, preset: {}, installs: {}, npm: {} })
      setState('sample')
      return
    }
    setState('loading')
    const kinds = ['skin', 'pet', 'plugin', 'preset']
    const [manifests, picks, installStats, npmStats] = await Promise.all([
      Promise.allSettled(kinds.map((kind) => getJson(`${ORIGIN}/manifest/${KIND_MANIFEST[kind]}.json`))),
      Promise.allSettled([getJson(`${ORIGIN}/manifest/${KIND_MANIFEST.picks}.json`)]),
      Promise.allSettled([getJson(`${ORIGIN}/api/stats`)]),
      Promise.allSettled([getJson(`${ORIGIN}/api/npm-downloads`)]),
    ])
    const next = []
    let answered = 0
    manifests.forEach((result, index) => {
      if (result.status !== 'fulfilled' || !Array.isArray(result.value?.items)) return
      answered += 1
      const kind = kinds[index]
      result.value.items.forEach((record, order) => {
        const entry = normalize(kind, record, order)
        if (entry) next.push(entry)
      })
    })
    const picksResult = picks[0]
    if (picksResult.status === 'fulfilled' && Array.isArray(picksResult.value?.items)) {
      const resolved = applyEditorPicks(next, picksResult.value.items)
      if (resolved) {
        next.length = 0
        next.push(...resolved)
      }
    }
    const rawStats = installStats[0].status === 'fulfilled' ? installStats[0].value || {} : {}
    const votes = { skin: {}, pet: {}, plugin: {}, preset: {}, ...rawStats }
    delete votes.installs
    const downloadBody = npmStats[0].status === 'fulfilled' ? npmStats[0].value || {} : {}
    const npm = downloadBody.downloads && typeof downloadBody.downloads === 'object' ? downloadBody.downloads : downloadBody
    setEntries(next)
    setStats({
      skin: votes.skin || {},
      pet: votes.pet || {},
      plugin: votes.plugin || {},
      preset: votes.preset || {},
      installs: rawStats.installs && typeof rawStats.installs === 'object' ? rawStats.installs : {},
      npm: typeof npm === 'object' ? npm : {},
    })
    setState(answered === 0 ? 'offline' : 'live')
    setStatus(
      answered === 0
        ? t('创意工坊数据不可用，请检查网络后重试。', 'Workshop data is unavailable; check the network and retry.')
        : t(`已从集市载入 ${next.length} 条目录条目。`, `Loaded ${next.length} catalog entries from the Workshop.`),
    )
  }, [lang])

  React.useEffect(() => {
    /* One anonymous device id per browser: likes are per device, never tied to
       a login, exactly like the upstream card's fingerprint. */
    deviceId()
    void load()
  }, [load])

  const votesOf = (entry) => {
    const bucket = stats[entry.kind] || {}
    return Number(bucket[entry.id] ?? 0) || 0
  }

  /** A like is one vote per device, written up front like the upstream card,
   * then confirmed by POST /api/like with this browser's anonymous device id.
   * A failed request puts the previous count back and says so on the card. */
  const like = async (entry) => {
    const marker = `${entry.kind}:${entry.id}`
    if (liked[marker]) return
    const before = votesOf(entry)
    setLiked((current) => ({ ...current, [marker]: true }))
    writeJson('agh-market-liked', { ...liked, [marker]: true })
    setStats((current) => ({ ...current, [entry.kind]: { ...current[entry.kind], [entry.id]: before + 1 } }))
    try {
      const res = await fetch(`${ORIGIN}/api/like`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: entry.kind, asset_id: entry.id, device_fp: deviceId() }),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const out = await res.json()
      const votes = Number(out && out.votes)
      if (Number.isFinite(votes)) {
        setStats((current) => ({ ...current, [entry.kind]: { ...current[entry.kind], [entry.id]: votes } }))
      }
    } catch {
      setStats((current) => ({ ...current, [entry.kind]: { ...current[entry.kind], [entry.id]: before } }))
      setLiked((current) => {
        const next = { ...current }
        delete next[marker]
        writeJson('agh-market-liked', next)
        return next
      })
      setStatus(t('点赞没有提交成功，票数已恢复。', 'The vote could not be submitted; the count was restored.'))
    }
  }

  const copy = async (text, marker) => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text)
        setCopied((current) => ({ ...current, [marker]: 'copied' }))
        setStatus(t('安装指令已复制，可交给会话执行。', 'Install call copied; run it in the conversation.'))
      } else {
        setCopied((current) => ({ ...current, [marker]: 'manual' }))
        setStatus(t('这个浏览器不允许写剪贴板，请手动复制。', 'This browser blocks the clipboard; copy the call manually.'))
      }
    } catch {
      setCopied((current) => ({ ...current, [marker]: 'manual' }))
      setStatus(t('复制失败，请手动复制这条指令。', 'Copy failed; copy the call manually.'))
    }
  }

  const visible = React.useMemo(() => {
    const needle = query.trim().toLowerCase()
    const base = tab === 'picks'
      ? entries.filter((entry) => entry.picked === true)
      : rankEntries(entries, stats, tab)
    return base
      .filter((entry) => category === 'all' || entry.category === category)
      .filter((entry) => {
        if (needle === '') return true
        const hay = lang === 'en'
          ? [entry.id, entry.nameEn, entry.displayName, entry.author, entry.descriptionEn, entry.description, ...entry.tags]
          : [entry.id, entry.name, entry.displayName, entry.author, entry.description, ...entry.tags]
        return hay.some((value) => String(value || '').toLowerCase().includes(needle))
      })
  }, [entries, stats, tab, category, query, lang])

  const nameOf = (entry) => {
    const localized = lang === 'en' ? entry.nameEn || entry.displayName || entry.name : entry.name || entry.displayName || entry.nameEn
    return localized || entry.id
  }

  const installsOf = (entry) => {
    const bucket = (stats.installs && stats.installs[entry.kind]) || {}
    const value = bucket[entry.id]
    return Number.isFinite(Number(value)) ? Number(value) : 0
  }

  /** npm downloads are keyed by the package name the manifest publishes. */
  const downloadsOf = (entry) => {
    if (entry.kind !== 'plugin') return null
    const name = entry.npm
    if (!name) return null
    const value = stats.npm[name]
    return Number.isFinite(Number(value)) ? Number(value) : null
  }

  const compact = (value) => {
    if (value === null || value === undefined) return '—'
    if (value >= 1000000) return `${(value / 1000000).toFixed(1)}m`
    if (value >= 1000) return `${(value / 1000).toFixed(1)}k`
    return String(value)
  }

  const bulkCall = () => visible.map((entry) => installCall(entry)).join('\n')

  return React.createElement(
    'section',
    { className: 'market-page', 'data-agh-market-preview': state === 'sample' ? 'sample' : undefined },
    React.createElement(
      'header',
      { className: 'market-head' },
      React.createElement('h1', null, t('创意工坊', 'Market workshop')),
      React.createElement(
        'p',
        null,
        t(
          '浏览编辑推荐、皮肤、宠物、插件与预设；安装指令校验后交给会话执行。',
          'Browse editor picks, skins, pets, plugins and presets; a validated install call is handed to the conversation.',
        ),
      ),
      React.createElement(
        'div',
        { className: 'market-badges' },
        React.createElement('span', { className: state === 'live' ? 'market-tag market-tag-live' : 'market-tag' }, state === 'live' ? t('实时目录', 'live catalog') : state === 'sample' ? t('示例目录', 'sample catalog') : t('目录不可用', 'catalog unavailable')),
        React.createElement('span', { className: 'market-tag' }, t('设备点赞排序', 'device-backed ranking')),
      ),
    ),
    React.createElement(
      'div',
      { className: 'market-toolbar' },
      React.createElement(
        'div',
        { className: 'market-tabs', role: 'tablist' },
        TABS.map((entry) =>
          React.createElement(
            'button',
            {
              key: entry.kind,
              type: 'button',
              role: 'tab',
              'aria-selected': tab === entry.kind ? 'true' : 'false',
              className: tab === entry.kind ? 'market-tab market-tab-on' : 'market-tab',
              onClick: () => {
                setTab(entry.kind)
                setCategory('all')
                setOpenId('')
              },
            },
            `${t(entry.zh, entry.en)} · ${
              entry.picked ? entries.filter((item) => item.picked === true).length : entries.filter((item) => item.kind === entry.kind).length
            }`,
          ),
        ),
      ),
      tab === 'picks' ? null : React.createElement('input', {
        className: 'market-search',
        type: 'search',
        value: query,
        placeholder: t('搜索名称、作者或描述', 'Search name, author or description'),
        onChange: (event) => setQuery(event.target.value),
      }),
      React.createElement(
        'button',
        { type: 'button', className: 'market-refresh', onClick: () => void load() },
        t('刷新目录', 'Refresh catalog'),
      ),
    ),
    categoryList(tab).length > 0
      ? React.createElement(
          'div',
          { className: 'market-chips', role: 'group' },
          [{ id: 'all', zh: '全部', en: 'All' }]
            .concat(categoryList(tab).map((id) => ({ id, zh: CATEGORY_LABEL[id][0], en: CATEGORY_LABEL[id][1] })))
            .map((chip) =>
              React.createElement(
                'button',
                {
                  key: chip.id,
                  type: 'button',
                  className: category === chip.id ? 'market-chip market-chip-on' : 'market-chip',
                  onClick: () => setCategory(chip.id),
                },
                t(chip.zh, chip.en),
              ),
            ),
        )
      : null,
    status ? React.createElement('p', { className: 'market-status', role: 'status' }, status) : null,
    visible.length > 0
      ? React.createElement(
          'div',
          { className: 'market-bulk' },
          React.createElement(
            'button',
            { type: 'button', className: 'market-refresh', onClick: () => void copy(bulkCall(), 'bulk') },
            t(`复制全部安装指令（${visible.length}）`, `Copy all install calls (${visible.length})`),
          ),
          copied.bulk ? React.createElement('span', { className: 'market-hint' }, copied.bulk === 'copied' ? t('已复制', 'copied') : t('请手动复制', 'copy manually')) : null,
        )
      : null,
    React.createElement(
      'div',
      { className: 'market-grid' },
      visible.map((entry) => {
        const rows = planRows(entry.kind, entry.id, entry.files)
        const open = openId === `${entry.kind}:${entry.id}`
        const call = installCall(entry)
        const marker = `${entry.kind}:${entry.id}`
        const installs = installsOf(entry)
        const downloads = downloadsOf(entry)
        const votes = votesOf(entry)
        const name = nameOf(entry)
        const categoryText = entry.category ? (CATEGORY_LABEL[entry.category] ? t(CATEGORY_LABEL[entry.category][0], CATEGORY_LABEL[entry.category][1]) : entry.category) : ''
        const description = lang === 'en' ? entry.descriptionEn || entry.description : entry.description || entry.descriptionEn
        const titleNode = entry.repo
          ? React.createElement('a', { className: 'market-name', href: entry.repo, target: '_blank', rel: 'noopener noreferrer', title: entry.repo }, name)
          : React.createElement('strong', { className: 'market-name' }, name)
        return React.createElement(
          'article',
          { key: marker, className: 'market-card' },
          React.createElement(
            'div',
            { className: 'market-card-top' },
            titleNode,
            entry.picked ? React.createElement('span', { className: 'market-tag' }, t('编辑推荐', "Editor's pick")) : null,
          ),
          React.createElement(
            'div',
            { className: 'market-meta' },
            React.createElement('span', { title: entry.id }, entry.id),
            React.createElement('span', null, `v${entry.version || '—'}`),
            entry.author ? React.createElement('span', null, entry.author) : null,
            categoryText ? React.createElement('span', null, categoryText) : null,
            React.createElement('span', null, t(`${entry.files.length} 个文件`, `${entry.files.length} files`)),
          ),
          description ? React.createElement('p', { className: 'market-desc' }, description) : null,
          React.createElement(
            'div',
            { className: 'market-stats' },
            installs > 0 ? React.createElement('span', null, t(`安装 ${compact(installs)}`, `${compact(installs)} installs`)) : null,
            downloads === null ? null : React.createElement('span', null, t(`npm 近 30 天 ${compact(downloads)}`, `npm ${compact(downloads)} last 30d`)),
            React.createElement(
              'button',
              {
                type: 'button',
                className: liked[marker] ? 'market-like market-like-on' : 'market-like',
                'aria-pressed': liked[marker] ? 'true' : 'false',
                onClick: () => void like(entry),
              },
              `${t('赞', 'Like')} ${votes}`,
            ),
          ),
          React.createElement(
            'div',
            { className: 'market-actions' },
            React.createElement('button', { type: 'button', className: 'market-plan', onClick: () => setOpenId(open ? '' : marker) }, open ? t('收起计划', 'Hide plan') : t('查看计划', 'Show plan')),
            React.createElement(
              'button',
              { type: 'button', className: 'market-install', onClick: () => void copy(call, marker) },
              copied[marker] ? t('已复制指令', 'Call copied') : t('复制安装指令', 'Copy install call'),
            ),
            React.createElement(
              'a',
              { className: 'market-link', href: previewAction(entry), target: '_blank', rel: 'noopener noreferrer' },
              t('预览', 'Preview'),
            ),
            (entry.kind === 'plugin' || entry.kind === 'skin') && entry.repo
              ? React.createElement('a', { className: 'market-link', href: entry.repo, target: '_blank', rel: 'noopener noreferrer' }, t('源码仓库', 'Source repository'))
              : null,
            entry.preview.length > 0
              ? React.createElement('a', { className: 'market-link', href: entry.preview[0], target: '_blank', rel: 'noopener noreferrer' }, t('预览图', 'Preview image'))
              : null,
            entry.kind === 'plugin'
              ? React.createElement('a', { className: 'market-link', href: `${ORIGIN}/plugins/${encodeURIComponent(entry.id)}`, target: '_blank', rel: 'noopener noreferrer' }, t('工坊页面', 'Workshop page'))
              : null,
          ),
          React.createElement('code', { className: 'market-call' }, call),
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
                    React.createElement('th', null, t('文件', 'file')),
                    React.createElement('th', null, t('安装到', 'installs to')),
                  ),
                ),
                React.createElement(
                  'tbody',
                  null,
                  rows.length === 0
                    ? React.createElement(
                        'tr',
                        null,
                        React.createElement('td', { colSpan: 3 }, t('插件按 npm 规格安装，没有文件清单。', 'Plugins install from a registry spec and declare no files.')),
                      )
                    : rows.map((row, index) =>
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
          state === 'loading'
            ? t('正在读取创意工坊目录…', 'Reading the Workshop catalog…')
            : state === 'offline'
              ? t('创意工坊数据不可用，请检查网络后点「刷新目录」。', 'Workshop data is unavailable; check the network and refresh.')
              : t('当前筛选下没有条目，换个分类或清空搜索。', 'Nothing matches this filter; pick another category.'),
        )
      : null,
    React.createElement(
      'footer',
      { className: 'market-foot' },
      t(
        '安装由宿主工具完成：market_install 写入资产目录并留下 provenance 文件；社区插件交给宿主插件管理器。',
        'Installs run through host tools: market_install writes the asset directory with a provenance file; community plugins go to the host plugin manager.',
      ),
    ),
  )
}

/** The client binding captured in apply(), used as the locale fallback when a
 * renderer mounts the page without a context prop. */
let binding = null

const DICTIONARY = {
  en: { 'market.nav': 'Market workshop' },
  'zh-CN': { 'market.nav': '集市工作坊' },
}

export function apply(ctx) {
  binding = ctx || null
  const disposers = []
  if (ctx && ctx.locale && typeof ctx.locale.register === 'function') {
    try {
      disposers.push(ctx.locale.register('@linxin666/agh-client-ui-market', DICTIONARY) || (() => {}))
    } catch {
      /* a duplicate namespace keeps the bilingual labels */
    }
  }
  if (ctx && ctx.homeEntries && typeof ctx.homeEntries.register === 'function') {
    disposers.push(
      ctx.homeEntries.register({
        id: 'market',
        placement: 'primary',
        icon: 'globe',
        titleKey: 'market.nav',
        order: 58,
        component: (props) => React.createElement(MarketPage, { context: (props && props.context) || ctx }),
      }) || (() => {}),
    )
  }
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        /* an unloaded page must not throw during teardown */
      }
    }
  }
}

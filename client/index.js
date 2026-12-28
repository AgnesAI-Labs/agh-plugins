/* Workshop market — browser panel (workbench.panel).
 *
 * The upstream half is a settings-page store card. This module mounts the same
 * card as a workbench panel: it loads the four catalogs, the vote/install
 * counters, the editor picks and the npm download counts from the published
 * origin, then renders tabs (picks first), a search box, rows with their
 * counters and one install hint per row. Ranking is the site's own: votes
 * descending, then the manifest `rank`, then published order.
 *
 * The panel owns no filesystem access, so installation stays with the
 * `market_install` / `market_install_all` tools; every asset row names the
 * exact call to run, and plugin rows show their npm spec instead.
 *
 * Everything DOM-related runs inside the component, never at module scope, so
 * the module stays safe to load on the host side.
 */

const KINDS = ['picks', 'skin', 'pet', 'plugin', 'preset']
const KIND_LABEL = { picks: '编辑推荐', skin: '皮肤', pet: '宠物', plugin: '插件', preset: '预设' }
const DEFAULTS = { origin: 'https://dsh-market.com', initialKind: 'skin', limit: 24, showPicks: true }

function settingsFrom(config) {
  const publicConfig = (config && config.publicConfig) || {}
  const origin = typeof publicConfig.origin === 'string' && publicConfig.origin.trim() ? publicConfig.origin.trim() : DEFAULTS.origin
  return {
    origin: origin.replace(/\/+$/, ''),
    initialKind: KINDS.includes(publicConfig.initialKind) ? publicConfig.initialKind : DEFAULTS.initialKind,
    limit: Number(publicConfig.limit) > 0 ? Number(publicConfig.limit) : DEFAULTS.limit,
    showPicks: publicConfig.showPicks !== false,
  }
}

const votesOf = (stats, kind, id) => Number(stats && stats[kind] && stats[kind][id]) || 0
const installsOf = (stats, kind, id) => Number(stats && stats.installs && stats.installs[kind] && stats.installs[kind][id]) || 0

/** Votes desc, then manifest rank (missing rank last), then published order. */
export function sortItems(items, votes) {
  const rankOf = (value) => (Number.isFinite(Number(value)) ? Number(value) : 999)
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const va = votesOf({ k: votes }, 'k', a.item && a.item.id)
      const vb = votesOf({ k: votes }, 'k', b.item && b.item.id)
      if (va !== vb) return vb - va
      const ra = rankOf(a.item && a.item.rank)
      const rb = rankOf(b.item && b.item.rank)
      if (ra !== rb) return ra - rb
      return a.index - b.index
    })
    .map((entry) => entry.item)
}

async function getJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json' } })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

async function getOptional(url) {
  try {
    return await getJson(url)
  } catch {
    return null
  }
}

async function loadCatalog(origin) {
  const [skins, pets, plugins, presets, stats, picks, downloads] = await Promise.all([
    getJson(`${origin}/manifest/skins.json`),
    getJson(`${origin}/manifest/pets.json`),
    getJson(`${origin}/manifest/plugins.json`),
    getOptional(`${origin}/manifest/presets.json`),
    getJson(`${origin}/api/stats`),
    getOptional(`${origin}/manifest/editor-picks.json`),
    getOptional(`${origin}/api/npm-downloads`),
  ])
  const list = (value) => (value && Array.isArray(value.items) ? value.items : [])
  const bucket = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {})
  return {
    items: { skin: list(skins), pet: list(pets), plugin: list(plugins), preset: list(presets) },
    stats: {
      skin: bucket(stats && stats.skin),
      pet: bucket(stats && stats.pet),
      plugin: bucket(stats && stats.plugin),
      preset: bucket(stats && stats.preset),
      installs: {
        skin: bucket(stats && stats.installs && stats.installs.skin),
        pet: bucket(stats && stats.installs && stats.installs.pet),
        plugin: bucket(stats && stats.installs && stats.installs.plugin),
        preset: bucket(stats && stats.installs && stats.installs.preset),
      },
    },
    picks: list(picks),
    downloads: bucket(downloads && downloads.downloads ? downloads.downloads : downloads),
  }
}

function matches(item, query) {
  if (!query) return true
  const haystack = [item && item.id, item && item.name, item && item.nameEn, item && item.displayName, item && item.author, item && item.description, item && Array.isArray(item.tags) ? item.tags.join(' ') : '']
    .filter((value) => typeof value === 'string')
    .join(' ')
    .toLowerCase()
  return haystack.includes(query.toLowerCase())
}

function pickRows(data) {
  const seen = new Set()
  const out = []
  for (const entry of data.picks) {
    const kind = entry && entry.kind
    if (kind !== 'skin' && kind !== 'pet' && kind !== 'plugin') continue
    const id = entry && entry.id
    if (!id || seen.has(kind + ':' + id)) continue
    const item = (data.items[kind] || []).find((candidate) => candidate && candidate.id === id)
    if (!item) continue
    seen.add(kind + ':' + id)
    out.push({ kind, item })
  }
  return out
}

function hintOf(kind, item) {
  if (kind === 'plugin') return item && item.npm ? `社区插件：npm 规格 ${item.npm}，安装交给宿主包管理器。` : '社区插件：未提供 npm 规格。'
  return `让会话执行 market_install(kind="${kind}", id="${item && item.id}") 即可装到本机。`
}

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

/**
 * Mounts the store card into the panel host and returns the root element.
 * Re-renders replace the row list in place; tab and search state stay local.
 */
export function createPanel(settings) {
  const state = { kind: settings.showPicks ? 'picks' : settings.initialKind, query: '', data: null, error: '', loading: true }
  const root = el('section', 'market-panel')
  root.setAttribute('data-market-panel', 'workshop')

  const head = el('div', 'market-head')
  head.appendChild(el('strong', 'market-title', '创意工坊'))
  head.appendChild(el('span', 'market-source', settings.origin.replace(/^https?:\/\//, '')))

  const tabs = el('div', 'market-tabs')
  tabs.setAttribute('role', 'tablist')

  const search = el('input', 'market-search')
  search.type = 'search'
  search.placeholder = '搜索名称、作者、描述或标签'
  search.addEventListener('input', () => {
    state.query = search.value
    renderBody()
  })

  const body = el('div', 'market-body')
  const foot = el('p', 'market-foot', '计数来自市场统计接口；安装与来源核对由 market_* 工具完成。')

  root.appendChild(head)
  root.appendChild(tabs)
  root.appendChild(search)
  root.appendChild(body)
  root.appendChild(foot)

  function renderTabs() {
    tabs.textContent = ''
    const visible = settings.showPicks ? KINDS : KINDS.slice(1)
    for (const value of visible) {
      const button = el('button', 'market-tab' + (state.kind === value ? ' market-tab-on' : ''), KIND_LABEL[value])
      button.type = 'button'
      button.setAttribute('role', 'tab')
      button.setAttribute('aria-selected', state.kind === value ? 'true' : 'false')
      button.addEventListener('click', () => {
        state.kind = value
        renderTabs()
        renderBody()
      })
      tabs.appendChild(button)
    }
    search.style.display = state.kind === 'picks' ? 'none' : ''
  }

  function rowNode(kind, item) {
    const card = el('li', 'market-card')
    card.appendChild(el('div', 'market-name', (item && (item.name || item.displayName || item.nameEn)) || (item && item.id) || 'unnamed'))
    card.appendChild(el('div', 'market-id', `${kind}/${item && item.id}${item && item.version ? ' · v' + item.version : ''}`))
    const meta = [`票 ${votesOf(state.data.stats, kind, item && item.id)}`, `安装 ${installsOf(state.data.stats, kind, item && item.id)}`]
    if (kind === 'plugin' && item && typeof item.npm === 'string' && Number.isFinite(Number(state.data.downloads[item.npm]))) {
      meta.push(`npm 30 天下载 ${Number(state.data.downloads[item.npm])}`)
    }
    if (item && item.category) meta.push(`${item.category}${item.subcategory ? '/' + item.subcategory : ''}`)
    card.appendChild(el('div', 'market-meta', meta.join(' · ')))
    if (item && item.description) card.appendChild(el('p', 'market-desc', String(item.description).slice(0, 200)))
    card.appendChild(el('p', 'market-hint', hintOf(kind, item)))
    return card
  }

  function renderBody() {
    body.textContent = ''
    if (state.loading) {
      body.appendChild(el('p', 'market-note', '正在加载目录…'))
      return
    }
    if (state.error) {
      body.appendChild(el('p', 'market-error', state.error))
      return
    }
    let rows = []
    if (state.kind === 'picks') {
      rows = pickRows(state.data)
    } else {
      rows = sortItems(state.data.items[state.kind] || [], state.data.stats[state.kind] || {})
        .filter((item) => matches(item, state.query))
        .slice(0, settings.limit)
        .map((item) => ({ kind: state.kind, item }))
    }
    if (rows.length === 0) {
      body.appendChild(el('p', 'market-note', state.kind === 'picks' ? '这次部署没有可解析的编辑推荐。' : '没有匹配的条目。'))
      return
    }
    const list = el('ul', 'market-list')
    for (const row of rows) list.appendChild(rowNode(row.kind, row.item))
    body.appendChild(list)
  }

  renderTabs()
  renderBody()
  loadCatalog(settings.origin)
    .then((data) => {
      state.data = data
      state.loading = false
      state.error = ''
      renderBody()
    })
    .catch((err) => {
      state.loading = false
      state.error = `目录加载失败：${(err && err.message) || err}。检查网络或代理后重试。`
      renderBody()
    })

  return root
}

export function apply(ctx, config) {
  const settings = settingsFrom(config)
  ctx.slots.register('workbench.panel', function WorkshopMarketPanel() {
    return createPanel(settings)
  })
}

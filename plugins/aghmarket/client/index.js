/* aghmarket — browser half.
 *
 * A market panel in the right sidebar: search the public community index,
 * filter by category, star favorites (kept in local storage), read an entry,
 * and see the exact install target together with the agnes-manifest gate.
 *
 * The panel is read-only by design: an install changes the machine and needs
 * the host' own package manager, so the panel prints the two commands and never
 * runs them. The host-side tools do the catalog reads and the gated install.
 */

import React from 'react'

const SLOT_NAME = 'sidebar.right.pane.tab'
const ENTRY_KEY = 'aghmarket'
const FALLBACK_CATALOG = 'https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json'

const h = React.createElement

function loadFavorites(key) {
  try {
    const raw = window.localStorage.getItem(key)
    const parsed = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

function saveFavorites(key, set) {
  try {
    window.localStorage.setItem(key, JSON.stringify([...set]))
  } catch {
    /* storage may be denied; favorites simply do not persist */
  }
}

function text(value, max) {
  if (typeof value === 'string') return value.slice(0, max)
  if (!value || typeof value !== 'object') return ''
  const zh = typeof value.zh === 'string' ? value.zh : typeof value['zh-CN'] === 'string' ? value['zh-CN'] : ''
  const en = typeof value.en === 'string' ? value.en : typeof value['en-US'] === 'string' ? value['en-US'] : ''
  return (zh || en).slice(0, max)
}

function parseVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(value)
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre: match[4] ? match[4].split('.') : [] }
}

/** Upstream `asSafeHttpUrl`: http(s) only, no embedded credentials. */
function safeHttpUrl(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed === '') return ''
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return ''
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return ''
  if (parsed.username !== '' || parsed.password !== '') return ''
  return parsed.href
}

/** Same subpath rule as the host tools: trimmed, no empty/./.. segments, limited charset. */
function cleanSubpath(raw) {
  if (typeof raw !== 'string') return null
  const cleaned = raw.trim().replace(/^\/+|\/+$/gu, '')
  if (cleaned === '') return ''
  if (!/^[A-Za-z0-9._/-]+$/u.test(cleaned)) return null
  if (cleaned.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) return null
  return cleaned
}

function gitTarget(source) {
  if (typeof source.url !== 'string' || typeof source.commit !== 'string') return null
  const commit = source.commit.trim().toLowerCase()
  if (!/^[0-9a-f]{40}$/u.test(commit)) return null
  let parsed
  try {
    parsed = new URL(source.url.trim())
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') return null
  let subpath = ''
  if (source.path !== undefined) {
    const cleaned = cleanSubpath(source.path)
    if (cleaned === null) return null
    subpath = cleaned
  }
  return `git+${parsed.href}#${commit}${subpath !== '' ? `&path:/${subpath}` : ''}`
}

function comparePrerelease(a, b) {
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    const left = a[i]
    const right = b[i]
    if (left === undefined) return -1
    if (right === undefined) return 1
    const leftNum = /^\d+$/u.test(left)
    const rightNum = /^\d+$/u.test(right)
    if (leftNum && rightNum) {
      const diff = Number(left) - Number(right)
      if (diff !== 0) return diff
    } else if (leftNum) return -1
    else if (rightNum) return 1
    else if (left !== right) return left < right ? -1 : 1
  }
  return 0
}

/** Same SemVer order the host tools use: prerelease below its release, publishTimestamp as tiebreak. */
function compareVersions(a, b) {
  const left = parseVersion(a.version)
  const right = parseVersion(b.version)
  if (left === null || right === null) return 0
  if (left.major !== right.major) return left.major - right.major
  if (left.minor !== right.minor) return left.minor - right.minor
  if (left.patch !== right.patch) return left.patch - right.patch
  // Ascending comparator (a > b => positive), so the tiebreak must subtract in
  // the same orientation: the later publish outranks the earlier one.
  if (left.pre.length === 0 && right.pre.length === 0) return normalizeTs(a) - normalizeTs(b)
  if (left.pre.length === 0) return 1
  if (right.pre.length === 0) return -1
  const pre = comparePrerelease(left.pre, right.pre)
  return pre !== 0 ? pre : normalizeTs(a) - normalizeTs(b)
}

function normalizeTs(raw) {
  const value = raw && raw.publishTimestamp
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return value > 1e12 ? value : value * 1000
}

function targetOf(entry) {
  const name = typeof entry.name === 'string' ? entry.name : ''
  if (!/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/u.test(name)) return null
  const versions = Array.isArray(entry.versions) ? entry.versions : []
  let best = null
  for (const raw of versions) {
    if (!raw || typeof raw.version !== 'string') continue
    const version = raw.version.trim()
    if (parseVersion(version) === null) continue
    const candidate = { version, publishTimestamp: raw.publishTimestamp }
    if (raw.source && raw.source.type === 'npm') {
      candidate.target = name
      candidate.kind = 'npm'
    } else if (raw.source && raw.source.type === 'git') {
      const target = gitTarget(raw.source)
      if (target === null) continue
      candidate.target = target
      candidate.kind = 'git'
    } else {
      continue
    }
    if (best === null || compareVersions(candidate, best) > 0) best = candidate
  }
  return best === null ? null : { version: best.version, target: best.target, kind: best.kind }
}

function MarketPanel(props) {
  const config = (props && props.config) || {}
  const catalogUrl = typeof config.catalogUrl === 'string' && config.catalogUrl ? config.catalogUrl : FALLBACK_CATALOG
  const favoritesKey = typeof config.favoritesKey === 'string' ? config.favoritesKey : 'aghmarket:favorites'
  const [entries, setEntries] = React.useState([])
  const [status, setStatus] = React.useState('loading')
  const [query, setQuery] = React.useState('')
  const [category, setCategory] = React.useState('')
  const [favorites, setFavorites] = React.useState(() => loadFavorites(favoritesKey))
  const [onlyFavorites, setOnlyFavorites] = React.useState(false)

  React.useEffect(() => {
    let live = true
    fetch(catalogUrl, { headers: { accept: 'application/json' } })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
      .then((payload) => {
        if (!live) return
        const list = Array.isArray(payload && payload.plugins) ? payload.plugins : []
        setEntries(list.map((raw) => {
          const categories = Array.isArray(raw?.metadata?.category) ? raw.metadata.category : [raw?.metadata?.category]
          const target = targetOf(raw)
          return {
            name: String(raw?.name || ''),
            summary: text(raw?.description, 240) || text(raw?.title, 160),
            categories: categories.filter((c) => typeof c === 'string' && c),
            repo: safeHttpUrl(raw?.repository?.url),
            stars: Number(raw?.metadata?.sortKeys?.stars ?? raw?.metadata?.sortKeys?.github_stars ?? -1),
            downloads: Number(raw?.metadata?.sortKeys?.downloads ?? raw?.metadata?.sortKeys?.downloads_30d ?? -1),
            target,
          }
        }).filter((entry) => entry.name && entry.target))
        setStatus('ready')
      })
      .catch((error) => {
        if (live) setStatus(`error: ${error && error.message ? error.message : 'catalog unreachable'}`)
      })
    return () => { live = false }
  }, [catalogUrl])

  const categories = React.useMemo(() => {
    const counts = new Map()
    for (const entry of entries) for (const c of entry.categories) counts.set(c, (counts.get(c) || 0) + 1)
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 24)
  }, [entries])

  const shown = React.useMemo(() => {
    const needle = query.trim().toLowerCase()
    return entries.filter((entry) => {
      if (onlyFavorites && !favorites.has(entry.name)) return false
      if (category && !entry.categories.includes(category)) return false
      if (!needle) return true
      return `${entry.name} ${entry.summary} ${entry.categories.join(' ')} ${entry.repo}`.toLowerCase().includes(needle)
    }).sort((a, b) => Math.max(b.stars, b.downloads) - Math.max(a.stars, a.downloads)).slice(0, 60)
  }, [entries, query, category, favorites, onlyFavorites])

  const toggleFavorite = (name) => {
    const next = new Set(favorites)
    if (next.has(name)) next.delete(name); else next.add(name)
    setFavorites(next)
    saveFavorites(favoritesKey, next)
  }

  return h('div', { className: 'aghmarket' },
    h('div', { className: 'aghmarket-head' },
      h('strong', null, typeof config.title === 'string' ? config.title : '插件市场'),
      h('button', {
        type: 'button',
        className: onlyFavorites ? 'aghmarket-chip is-on' : 'aghmarket-chip',
        onClick: () => setOnlyFavorites(!onlyFavorites),
      }, `收藏 ${favorites.size}`),
    ),
    h('input', {
      className: 'aghmarket-search',
      type: 'search',
      placeholder: '搜索名称、说明、分类或仓库',
      value: query,
      onChange: (event) => setQuery(event.target.value),
    }),
    h('div', { className: 'aghmarket-chips' }, [
      h('button', { key: '', type: 'button', className: category ? 'aghmarket-chip' : 'aghmarket-chip is-on', onClick: () => setCategory('') }, '全部'),
      ...categories.map(([id, count]) => h('button', {
        key: id,
        type: 'button',
        className: category === id ? 'aghmarket-chip is-on' : 'aghmarket-chip',
        onClick: () => setCategory(category === id ? '' : id),
      }, `${id} ${count}`)),
    ]),
    status === 'loading' ? h('p', { className: 'aghmarket-note' }, '正在读取目录…') : null,
    status.startsWith('error') ? h('p', { className: 'aghmarket-note is-error' }, `目录读取失败：${status.slice(7)}。检查网络或代理后重试。`) : null,
    status === 'ready' ? h('p', { className: 'aghmarket-note' }, `${shown.length} / ${entries.length} 条，均来自面向另一个宿主的目录。`) : null,
    h('ul', { className: 'aghmarket-list' }, shown.map((entry) => h('li', {
      key: entry.name,
      className: 'aghmarket-card',
    },
    h('div', { className: 'aghmarket-row' },
      h('strong', null, entry.name),
      h('span', { className: 'aghmarket-version' }, `v${entry.target.version}`),
      h('button', {
        type: 'button',
        className: favorites.has(entry.name) ? 'aghmarket-star is-on' : 'aghmarket-star',
        title: favorites.has(entry.name) ? '取消收藏' : '收藏',
        onClick: () => toggleFavorite(entry.name),
      }, '★'),
    ),
    entry.summary ? h('p', { className: 'aghmarket-summary' }, entry.summary) : null,
    h('div', { className: 'aghmarket-meta' },
      entry.stars >= 0 ? h('span', null, `${entry.stars} stars`) : null,
      entry.downloads >= 0 ? h('span', null, `${entry.downloads} 次下载`) : null,
      entry.categories.length ? h('span', null, entry.categories.join('/')) : null,
    ),
    h('code', { className: 'aghmarket-target' }, entry.target.target),
    h('div', { className: 'aghmarket-install' },
      h('span', null, '先在终端确认清单：'),
      h('code', null, `agh package inspect ${entry.target.target}`),
      h('span', null, '通过后：'),
      h('code', null, `agh plugins add ${entry.target.target}`),
    ),
    entry.repo ? h('a', { className: 'aghmarket-repo', href: entry.repo, target: '_blank', rel: 'noreferrer noopener' }, '仓库') : null,
    ))),
  )
}

export function apply(ctx, config) {
  if (!ctx || !ctx.slots || typeof ctx.slots.register !== 'function') return () => {}
  const register = () => ctx.slots.register(
    { name: SLOT_NAME, key: ENTRY_KEY, id: 'aghmarket' },
    function AghMarketPanel(props) {
      return h(MarketPanel, { ...props, config })
    },
  )
  const dispose = typeof ctx.slots.inject === 'function' ? ctx.slots.inject(SLOT_NAME, register) : register()
  return typeof dispose === 'function' ? dispose : () => {}
}

export { targetOf, safeHttpUrl }

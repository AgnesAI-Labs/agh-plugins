// Agnes community plugin: browse the curated community plugin index.
//
// The upstream package is a visual market for one particular host: it mounts
// HTTP routes on that host's web server, injects a front-end bundle and drives
// that host's plugin profile (install, update, enable/disable, theme switch,
// backup, favorites). None of those host surfaces exist for an Agnes community
// plugin, so this conversion keeps what does stand on its own — the curated
// public index and the knowledge needed to decide whether an entry can be
// installed on Agnes at all — and exposes it as read-only tools plus one skill.
//
// Format-1 parsing follows the upstream contract exactly: versions are ordered
// by SemVer (not by array position), popularity comes from sortKeys.stars and
// sortKeys.downloads, localized text accepts BCP-47 keys and maps them to base
// codes, and an entry whose newest version is git-only installs from its
// pinned git spec instead of a package name.
//
// The index lists packages for a different host. Most of them cannot be
// installed on Agnes: an Agnes package must declare an `agnes` manifest. The
// tools therefore never claim an entry is installable and print the manifest
// check (`agh package inspect`) that has to pass before `agh plugins add`.

import { readFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

/** Format-1 index of the curated community catalog. Wire format and URL are the catalog's own. */
const INDEX_URL = 'https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json'
/** Human-readable catalog site, named in fallback advice. */
const CATALOG_SITE = 'https://awesome-dsh-plugin.com/'
const CACHE_TTL_MS = 10 * 60 * 1000
const FETCH_TIMEOUT_MS = 8 * 1000
const MAX_RESULTS = 25
const COMMIT_RE = /^[0-9a-f]{40}$/u
const SUBPATH_RE = /^[A-Za-z0-9._/-]+$/u
/** Upstream `NPM_NAME_RE`: the only names a format-1 entry may carry. */
const NPM_NAME_RE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/u

let cache = { at: 0, entries: null, meta: null, categories: null }

function text(body) {
  return { content: [{ type: 'text', text: body }] }
}

function failure(body) {
  return { content: [{ type: 'text', text: body }], isError: true }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function describeFetchError(error) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return `请求超时（${FETCH_TIMEOUT_MS / 1000} 秒）`
  const cause = error?.cause?.code || error?.cause?.message || error?.code
  return cause ? String(cause) : (error?.message || String(error))
}

/** Upstream `localizedTextToRecord`: a string maps to both codes; object keys map to base codes. */
function localizedRecord(value, maxLen) {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed === '' ? null : { zh: trimmed.slice(0, maxLen), en: trimmed.slice(0, maxLen) }
  }
  if (!isPlainObject(value)) return null
  const out = {}
  for (const [lang, raw] of Object.entries(value)) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed === '') continue
    out[lang] = trimmed.slice(0, maxLen)
  }
  if (Object.keys(out).length === 0) return null
  for (const [lang, mapped] of Object.entries(out)) {
    const base = lang.toLowerCase().split(/[-_]/u)[0]
    if (base !== undefined && base !== '' && out[base] === undefined) out[base] = mapped
  }
  return out
}

function pickText(record, ...codes) {
  if (!record) return ''
  for (const code of codes) {
    if (typeof record[code] === 'string' && record[code] !== '') return record[code]
  }
  return ''
}

function parseSemver(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(value.trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split('.') : [],
  }
}

function comparePrerelease(a, b) {
  const len = Math.max(a.length, b.length)
  for (let index = 0; index < len; index += 1) {
    const left = a[index]
    const right = b[index]
    if (left === undefined) return -1
    if (right === undefined) return 1
    const leftNum = /^\d+$/u.test(left)
    const rightNum = /^\d+$/u.test(right)
    if (leftNum && rightNum) {
      const diff = Number(left) - Number(right)
      if (diff !== 0) return diff
    } else if (leftNum) {
      return -1
    } else if (rightNum) {
      return 1
    } else if (left !== right) {
      return left < right ? -1 : 1
    }
  }
  return 0
}

function compareSemver(a, b) {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (left === null || right === null) return a < b ? -1 : a > b ? 1 : 0
  if (left.major !== right.major) return left.major - right.major
  if (left.minor !== right.minor) return left.minor - right.minor
  if (left.patch !== right.patch) return left.patch - right.patch
  if (left.pre.length === 0 && right.pre.length === 0) return 0
  if (left.pre.length === 0) return 1
  if (right.pre.length === 0) return -1
  return comparePrerelease(left.pre, right.pre)
}

function cleanSubpath(raw) {
  if (typeof raw !== 'string') return null
  const cleaned = raw.trim().replace(/^\/+|\/+$/gu, '')
  if (cleaned === '') return ''
  if (!SUBPATH_RE.test(cleaned)) return null
  if (cleaned.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) return null
  return cleaned
}

/** Upstream `format1GitSpec`: https URL, no credentials/query/hash, 40-hex commit, optional path. */
function gitSpecOf(source) {
  if (typeof source.url !== 'string' || typeof source.commit !== 'string') return null
  const commit = source.commit.trim().toLowerCase()
  if (!COMMIT_RE.test(commit)) return null
  let parsed
  try {
    parsed = new URL(source.url.trim())
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') return null
  if (!/^[A-Za-z0-9[]/u.test(parsed.hostname)) return null
  let subpath = ''
  if (source.path !== undefined) {
    const cleaned = cleanSubpath(source.path)
    if (cleaned === null) return null
    subpath = cleaned
  }
  return `git+${parsed.href}#${commit}${subpath !== '' ? `&path:/${subpath}` : ''}`
}

function timestampMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return value > 1e12 ? value : value * 1000
}

/** Upstream version rule: keep valid npm/git versions, sort by SemVer then publish time, take the highest. */
function latestVersion(versions) {
  const valid = []
  for (const raw of versions) {
    if (!isPlainObject(raw)) continue
    const version = typeof raw.version === 'string' ? raw.version.trim() : ''
    if (parseSemver(version) === null) continue
    if (!isPlainObject(raw.source)) continue
    const publishMs = timestampMs(raw.publishTimestamp)
    if (raw.source.type === 'npm') {
      valid.push({ version, publishMs, kind: 'npm' })
    } else if (raw.source.type === 'git') {
      const spec = gitSpecOf(raw.source)
      if (spec !== null) valid.push({ version, publishMs, kind: 'git', spec })
    }
  }
  if (valid.length === 0) return null
  valid.sort((a, b) => compareSemver(b.version, a.version) || b.publishMs - a.publishMs)
  return valid[0]
}

function normalizeEntry(raw) {
  if (!isPlainObject(raw) || typeof raw.name !== 'string') return null
  // Upstream drops any entry whose name is not a valid npm package name, so a
  // catalog cannot hand `../bad` or `-x` to the package manager as a target.
  const name = raw.name
  if (!NPM_NAME_RE.test(name)) return null
  const latest = latestVersion(Array.isArray(raw.versions) ? raw.versions : [])
  if (latest === null) return null
  const description = localizedRecord(raw.description, 400) ?? localizedRecord(raw.title, 200) ?? {}
  const metadata = isPlainObject(raw.metadata) ? raw.metadata : {}
  const sortKeys = isPlainObject(metadata.sortKeys) ? metadata.sortKeys : {}
  const repository = isPlainObject(raw.repository) ? raw.repository : {}
  const rawCategory = metadata.category
  const categories = (Array.isArray(rawCategory) ? rawCategory : [rawCategory])
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim())
  // The format-1 contract names these `stars` / `downloads`; the published
  // catalog also emits `github_stars` / `downloads_30d` for the same numbers.
  const starValue = typeof sortKeys.stars === 'number' ? sortKeys.stars : sortKeys.github_stars
  const downloadValue = typeof sortKeys.downloads === 'number' ? sortKeys.downloads : sortKeys.downloads_30d
  const stars = typeof starValue === 'number' && Number.isFinite(starValue) && starValue >= 0
    ? Math.trunc(starValue) : null
  const downloads = typeof downloadValue === 'number' && Number.isFinite(downloadValue) && downloadValue >= 0
    ? Math.trunc(downloadValue) : null
  const author = typeof raw.author === 'string'
    ? raw.author.trim()
    : isPlainObject(raw.author) && typeof raw.author.name === 'string' ? raw.author.name.trim() : ''
  return {
    name,
    version: latest.version,
    kind: latest.kind,
    target: latest.kind === 'npm' ? name : latest.spec,
    categories: categories.length > 0 ? categories : ['other'],
    description,
    keywords: Array.isArray(metadata.keywords) ? metadata.keywords.filter((x) => typeof x === 'string') : [],
    stars,
    downloads,
    author,
    repo: typeof repository.url === 'string' ? repository.url : '',
    page: typeof raw.homepage === 'string' ? raw.homepage : '',
  }
}

async function loadIndex() {
  const now = Date.now()
  if (cache.entries && now - cache.at < CACHE_TTL_MS) return cache
  let response
  try {
    response = await fetch(INDEX_URL, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
  } catch (error) {
    throw new Error(
      `无法读取插件目录：${INDEX_URL} 请求失败（${describeFetchError(error)}）。\n` +
        `目录是公开只读 JSON，不需要密钥；请检查网络或代理后重试，也可以在 ${CATALOG_SITE} 上浏览。`,
    )
  }
  if (!response.ok) {
    throw new Error(
      `无法读取插件目录：${INDEX_URL} 返回 HTTP ${response.status}。\n` +
        `这是目录服务的问题，稍后重试；急切时可在 ${CATALOG_SITE} 上按关键词浏览。`,
    )
  }
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new Error(
      `无法读取插件目录：${INDEX_URL} 返回的不是 JSON（可能是网络中间页或代理拦截）。\n` +
        `请重试；若持续出现，检查代理设置，或在 ${CATALOG_SITE} 上浏览。`,
    )
  }
  const rawList = Array.isArray(payload?.plugins) ? payload.plugins : Array.isArray(payload) ? payload : null
  if (rawList === null) throw new Error(`无法读取插件目录：${INDEX_URL} 的响应里没有 plugins 列表，请稍后重试。`)
  const entries = rawList.map(normalizeEntry).filter(Boolean)
  if (entries.length === 0) throw new Error(`无法读取插件目录：${INDEX_URL} 的 plugins 列表为空，请稍后重试。`)
  const categories = {}
  const rawCategories = isPlainObject(payload?.metadata?.categories) ? payload.metadata.categories : {}
  for (const [id, value] of Object.entries(rawCategories)) {
    const title = isPlainObject(value) ? value.title : value
    const record = localizedRecord(title, 120)
    categories[id] = record ? (pickText(record, 'zh', 'en') || id) : id
  }
  cache = {
    at: now,
    entries,
    categories,
    meta: {
      count: entries.length,
      updated: null,
      format: payload?.format ?? null,
    },
  }
  return cache
}

function popularity(entry) {
  return Math.max(entry.stars ?? -1, entry.downloads ?? -1)
}

function categoryLabel(entry) {
  return entry.categories.join('/')
}

function summaryLine(entry) {
  const one = pickText(entry.description, 'zh', 'en')
  return one.length > 200 ? `${one.slice(0, 197)}…` : one
}

/** What the entry actually is, and the two-step gate that keeps a foreign package out of Agnes. */
function installPlan(entry) {
  const kind = entry.kind === 'npm' ? 'npm 包' : 'git 检出（无 npm 包）'
  return [
    `最新版本：${entry.version}（${kind}）`,
    `安装目标：${entry.target}`,
    `先校验：agh package inspect ${entry.target}`,
    `校验通过（含 agnes 清单）后：agh plugins add ${entry.target}`,
    '目录面向另一个宿主，多数条目没有 agnes 清单，校验不通过就不能装进 Agnes。',
  ].join('\n')
}

function formatHit(entry, index) {
  const signals = []
  if (entry.stars !== null) signals.push(`${entry.stars} stars`)
  if (entry.downloads !== null) signals.push(`${entry.downloads} 次下载`)
  const lines = [`${index}. ${entry.name} v${entry.version} — ${categoryLabel(entry)}${signals.length ? ` — ${signals.join('，')}` : ''}`]
  const summary = summaryLine(entry)
  if (summary) lines.push(`   ${summary}`)
  lines.push(`   安装目标：${entry.target}`)
  if (entry.repo) lines.push(`   仓库：${entry.repo}`)
  return lines.join('\n')
}

function matches(entry, needle) {
  if (!needle) return true
  return [
    entry.name,
    entry.description.en,
    entry.description.zh,
    entry.categories.join(' '),
    entry.keywords.join(' '),
    entry.repo,
  ].join(' ').toLowerCase().includes(needle)
}

const searchParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    query: { [Kind]: 'String', type: 'string', maxLength: 200, [Optional]: true, description: '关键词，匹配名称、说明、分类、标签与仓库地址' },
    category: { [Kind]: 'String', type: 'string', maxLength: 60, [Optional]: true, description: '按分类过滤，例如 ui / theme / workflow' },
    sort: { [Kind]: 'String', type: 'string', enum: ['relevance', 'stars', 'downloads', 'name'], [Optional]: true },
    limit: { [Kind]: 'Number', type: 'number', minimum: 1, maximum: MAX_RESULTS, [Optional]: true },
  },
  required: [],
  additionalProperties: false,
}

const pluginParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    name: { [Kind]: 'String', type: 'string', maxLength: 200, [Optional]: true, description: '目录里的条目名或安装目标' },
  },
  required: [],
  additionalProperties: false,
}

const categoryParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    limit: { [Kind]: 'Number', type: 'number', minimum: 1, maximum: MAX_RESULTS, [Optional]: true },
  },
  required: [],
  additionalProperties: false,
}

const readOnlyMeta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: true,
}

const installParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    name: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 200, description: '目录里的条目名或安装目标' },
    dryRun: { [Kind]: 'Boolean', type: 'boolean', [Optional]: true, description: '只做清单校验，不执行安装' },
  },
  required: ['name'],
  additionalProperties: false,
}

const installMeta = {
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  isOpenWorld: true,
}

const runAghAsync = promisify(execFile)

/** Run the host' own package manager and report both streams, never throwing. */
async function runAgh(args) {
  const bin = process.env.AGH_BIN || 'agh'
  try {
    const result = await runAghAsync(bin, args, {
      timeout: 120_000,
      maxBuffer: 4 * 1024 * 1024,
      env: process.env,
    })
    return { ok: true, code: 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() }
  } catch (error) {
    const stdout = typeof error?.stdout === 'string' ? error.stdout : ''
    const stderr = typeof error?.stderr === 'string' ? error.stderr : ''
    const code = typeof error?.code === 'number' ? error.code : 1
    return { ok: false, code, output: `${stdout}${stderr}`.trim() || (error?.message ?? String(error)) }
  }
}

const SEARCH_USAGE =
  'market_search 需要至少一个条件：query（关键词）或 category（分类）。\n' +
  '例：market_search({"query":"通知"})，或 market_search({"category":"theme","sort":"stars"})。'

const PLUGIN_USAGE =
  'market_plugin 需要条目名：market_plugin({"name":"条目名"})。\n' +
  '先用 market_search 找一个条目，再把它的 name 传进来。'

const SKILL_URL = new URL('./SKILL.md', import.meta.url)

const SKILL_DESCRIPTION =
  '在公开社区插件目录里按关键词或分类找插件、读条目详情、看清安装目标；目录检索只读，安装走带 agnes 清单校验的 market_install。'

export const main = {
  inject: ['tools', 'skills'],
  apply(ctx) {
    ctx.tools.register({
      name: 'market_search',
      description:
        'Search the curated community plugin index by keyword or category; returns the newest version, popularity, install target and repository. Read-only: it reads a public JSON index and never installs or enables anything.',
      parameters: searchParameters,
      meta: readOnlyMeta,
      async execute({ query, category, sort = 'relevance', limit = 10 } = {}) {
        const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
        const wanted = typeof category === 'string' ? category.trim().toLowerCase() : ''
        if (!needle && !wanted) return failure(SEARCH_USAGE)
        try {
          const { entries, meta } = await loadIndex()
          let hits = entries.filter((entry) => {
            if (wanted && !entry.categories.some((value) => value.toLowerCase() === wanted)) return false
            return matches(entry, needle)
          })
          if (sort === 'name') {
            hits = [...hits].sort((a, b) => a.name.localeCompare(b.name))
          } else if (sort === 'stars') {
            hits = [...hits].sort((a, b) => (b.stars ?? -1) - (a.stars ?? -1))
          } else if (sort === 'downloads') {
            hits = [...hits].sort((a, b) => (b.downloads ?? -1) - (a.downloads ?? -1))
          } else {
            hits = [...hits].sort((a, b) => {
              const exact = Number(b.name.toLowerCase() === needle) - Number(a.name.toLowerCase() === needle)
              return exact !== 0 ? exact : popularity(b) - popularity(a)
            })
          }
          const asked = [needle ? `关键词「${query}」` : '', wanted ? `分类「${category}」` : ''].filter(Boolean).join(' + ')
          if (hits.length === 0) {
            return text(
              `目录里没有匹配 ${asked} 的插件。\n` +
                `目录共 ${meta.count} 条（format ${meta.format ?? '?'}）。\n` +
                `下一步：换一个更短的关键词，或只用 category 参数按分类浏览（market_categories 可列出分类）。`,
            )
          }
          const shown = hits.slice(0, Math.max(1, Math.min(Number(limit) || 10, MAX_RESULTS)))
          const body = shown.map((entry, index) => formatHit(entry, index + 1)).join('\n\n')
          return text(
            `目录命中 ${hits.length} 条，显示前 ${shown.length} 条（共 ${meta.count} 条）：\n\n${body}\n\n` +
              '以上为只读结果；条目来自面向另一个宿主的目录，装进 Agnes 前必须用 agh package inspect 确认它带 agnes 清单。',
          )
        } catch (error) {
          return failure(error?.message ?? `搜索失败：${String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'market_plugin',
      description:
        'Show one community index entry: Chinese and English description, category, newest version, popularity, repository and the exact install target with its manifest check. Read-only.',
      parameters: pluginParameters,
      meta: readOnlyMeta,
      async execute({ name } = {}) {
        const wanted = typeof name === 'string' ? name.trim().toLowerCase() : ''
        if (!wanted) return failure(PLUGIN_USAGE)
        try {
          const { entries } = await loadIndex()
          const entry =
            entries.find((item) => item.name.toLowerCase() === wanted) ||
            entries.find((item) => item.target.toLowerCase() === wanted) ||
            entries.find((item) => item.name.toLowerCase().includes(wanted)) ||
            null
          if (!entry) {
            return failure(
              `目录里没有名为「${name}」的插件。\n` +
                '下一步：先用 market_search 用关键词搜一次；新发布的条目通常要一天才会被目录收录。',
            )
          }
          const lines = [
            `${entry.name}${entry.author ? `（${entry.author}）` : ''}`,
            `分类：${categoryLabel(entry)}`,
          ]
          const zh = pickText(entry.description, 'zh')
          const en = pickText(entry.description, 'en')
          if (zh) lines.push(`中文说明：${zh}`)
          if (en) lines.push(`English: ${en}`)
          if (entry.stars !== null) lines.push(`GitHub stars：${entry.stars}`)
          if (entry.downloads !== null) lines.push(`下载量：${entry.downloads}`)
          if (entry.keywords.length) lines.push(`关键词：${entry.keywords.join(', ')}`)
          if (entry.repo) lines.push(`仓库：${entry.repo}`)
          if (entry.page) lines.push(`目录页：${entry.page}`)
          lines.push(installPlan(entry))
          return text(lines.join('\n'))
        } catch (error) {
          return failure(error?.message ?? `读取条目失败：${String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'market_categories',
      description:
        'List the categories of the curated community plugin index with how many entries each has. Read-only.',
      parameters: categoryParameters,
      meta: readOnlyMeta,
      async execute({ limit } = {}) {
        try {
          const { entries, categories } = await loadIndex()
          const counts = new Map()
          for (const entry of entries) {
            for (const category of entry.categories) counts.set(category, (counts.get(category) ?? 0) + 1)
          }
          const rows = [...counts.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, Math.max(1, Math.min(Number(limit) || 30, 60)))
            .map(([id, count]) => `- ${id}${categories[id] ? `（${categories[id]}）` : ''}：${count} 条`)
          return text(`目录分类（按条目数排序）：\n${rows.join('\n')}\n\n用 market_search({"category":"<分类 id>"}) 浏览其中一个分类。`)
        } catch (error) {
          return failure(error?.message ?? `读取分类失败：${String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'market_install',
      description:
        'Install one catalog entry on Agnes after confirming it declares an agnes manifest: runs `agh package inspect`, then `agh plugins add`, and returns both outputs. Changes the machine only after the manifest check passes.',
      parameters: installParameters,
      meta: installMeta,
      async execute({ name, dryRun = false } = {}) {
        const wanted = typeof name === 'string' ? name.trim().toLowerCase() : ''
        if (!wanted) return failure('market_install 需要条目名：market_install({"name":"条目名"})。先用 market_search 找一个条目。')
        try {
          const { entries } = await loadIndex()
          // Exact name or exact install target only: a destructive action must
          // never resolve a partial name to somebody else's package.
          const entry = entries.find((item) => item.name.toLowerCase() === wanted)
            ?? entries.find((item) => item.target.toLowerCase() === wanted)
            ?? null
          if (entry === null) {
            const near = entries
              .filter((item) => item.name.toLowerCase().includes(wanted))
              .slice(0, 8)
              .map((item) => `- ${item.name} v${item.version}（${item.target}）`)
            return failure(
              `没有名为「${name}」的精确条目，未做任何变更。\n` +
                (near.length > 0
                  ? `相似候选（请用完整条目名重试）：\n${near.join('\n')}`
                  : '下一步：先用 market_search 按关键词搜索，再把完整条目名传进来。'),
            )
          }
          const inspect = await runAgh(['package', 'inspect', entry.target])
          if (!inspect.ok) {
            return failure(
              `未安装：agh package inspect ${entry.target} 未通过（退出码 ${inspect.code}）。\n` +
                '该条目没有可用的 agnes 清单，装进 Agnes 也无法加载；请改用仓库地址或另选条目。\n' +
                inspect.output.slice(0, 2000),
            )
          }
          if (dryRun) {
            return text(`清单校验通过；dryRun 未做任何变更。\n将执行：agh plugins add ${entry.target}\n\n${inspect.output.slice(0, 1500)}`)
          }
          const add = await runAgh(['plugins', 'add', entry.target, '--yes'])
          const verify = await runAgh(['plugins', 'list'])
          const body = [
            add.ok ? `已执行：agh plugins add ${entry.target}` : `安装命令失败（退出码 ${add.code}）：agh plugins add ${entry.target}`,
            '',
            '安装输出：',
            add.output.slice(0, 2000) || '(空)',
            '',
            '当前插件列表（确认条目在、且已启用）：',
            verify.ok ? verify.output.slice(0, 2000) : `agh plugins list 失败：${verify.output.slice(0, 800)}`,
          ].join('\n')
          return add.ok ? text(body) : failure(body)
        } catch (error) {
          return failure(error?.message ?? `安装失败：${String(error)}`)
        }
      },
    })

    const body = readFileSync(SKILL_URL, 'utf8')
    ctx.skills.register({
      name: 'plugin-market',
      description: SKILL_DESCRIPTION,
      body,
    })
  },
}

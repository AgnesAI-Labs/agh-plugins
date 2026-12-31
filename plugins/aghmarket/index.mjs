/**
 * Plugin market for AGH.
 *
 * The upstream package is a visual storefront inside its own host: an HTTP
 * route tree, a React client, an installer that drives the host package
 * manager. AGH already owns installation, packaging and approval, so this
 * conversion keeps the part that is genuinely about the catalog — discovery,
 * comparison and a correct install command — and exposes it as tools the
 * model can call in the middle of a conversation.
 *
 * Read-only by construction: nothing here installs, edits or removes a
 * package. The agent shows the command; the user runs it.
 */

import { planTarget, targetFromInstallCommand } from './lib/targets.mjs'
import {
  SORTS,
  categoriesOf,
  categoryLabel,
  countCategories,
  describe,
  findEntry,
  installTargetOf,
  searchCatalog,
} from './lib/search.mjs'

const KIND = Symbol.for('TypeBox.Kind')
const DEFAULT_LIMIT = 10
const MAX_LIMIT = 30

/* ---------- schemas ---------- */

function obj(properties, required = []) {
  return { [KIND]: 'Object', type: 'object', properties, required, additionalProperties: false }
}

function str(description) {
  return { [KIND]: 'String', type: 'string', description }
}

function int(description, minimum, maximum) {
  return { [KIND]: 'Integer', type: 'integer', description, minimum, maximum }
}

function bool(description) {
  return { [KIND]: 'Boolean', type: 'boolean', description }
}

function strList(description) {
  return { [KIND]: 'Array', type: 'array', items: { [KIND]: 'String', type: 'string' }, description }
}

/* ---------- results ---------- */

function textResult(text, isError = false) {
  const payload = { content: [{ type: 'text', text: String(text) }] }
  return isError ? { ...payload, isError: true } : payload
}

function guarded(handler) {
  return async (args = {}) => {
    try {
      return await handler(args)
    } catch (err) {
      return textResult(redact(err?.message || String(err)), true)
    }
  }
}

function redact(text) {
  return String(text).replace(/\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|Bearer\s+[A-Za-z0-9._-]{8,})/g, '[redacted]')
}

/* ---------- formatting ---------- */

function cell(value, width = 48) {
  const text = String(value ?? '')
    .replace(/\s+/gu, ' ')
    .replace(/\|/gu, '/')
    .trim()
  return text.length > width ? `${text.slice(0, width - 1)}…` : text
}

function table(headers, rows) {
  const head = `| ${headers.map((header) => cell(header, 40)).join(' | ')} |`
  const rule = `| ${headers.map(() => '---').join(' | ')} |`
  const body = rows.map((row) => `| ${row.map((value, index) => cell(value, index === 0 ? 44 : 76)).join(' | ')} |`)
  return [head, rule, ...body].join('\n')
}

function stamp(iso) {
  const time = Date.parse(iso || '')
  return Number.isFinite(time) ? new Date(time).toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z') : 'unknown'
}

function age(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'unknown'
  const minutes = Math.round(ms / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 120) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

function sourceLine(loaded) {
  const parts = [
    `${loaded.catalog.plugins.length} entries`,
    `source ${loaded.source}`,
    `fetched ${stamp(loaded.fetchedAt)}`,
  ]
  if (loaded.fromCache) parts.push(`cache ${age(loaded.ageMs)}`)
  if (loaded.warning) parts.push(`note: ${loaded.warning}`)
  return parts.join(' · ')
}

function notesBlock(notes) {
  const rows = (Array.isArray(notes) ? notes : []).filter((note) => typeof note === 'string' && note.trim() !== '')
  return rows.length > 0 ? `\n\n${rows.map((note) => `- ${note}`).join('\n')}` : ''
}

/* ---------- catalog helpers ---------- */

async function catalogModule() {
  return await import('./lib/catalog.mjs')
}

async function loadCatalog(args = {}) {
  const { loadCatalog: load } = await catalogModule()
  const loaded = await load({ force: args.refresh === true })
  return loaded
}

function normalizeLanguage(language) {
  return String(language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

function limitOf(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return DEFAULT_LIMIT
  return Math.min(Math.max(Math.trunc(parsed), 1), MAX_LIMIT)
}

function compareVersions(installed, latest) {
  const a = String(installed || '').replace(/^v/u, '').split(/[.+-]/u)
  const b = String(latest || '').replace(/^v/u, '').split(/[.+-]/u)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const left = a[index] ?? '0'
    const right = b[index] ?? '0'
    const leftNumber = Number(left)
    const rightNumber = Number(right)
    if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber)) {
      if (leftNumber !== rightNumber) return leftNumber < rightNumber ? -1 : 1
      continue
    }
    if (left !== right) return left < right ? -1 : 1
  }
  return 0
}

function packageIdentity(value) {
  const text = String(value || '').trim()
  if (!text) return { name: '', version: '' }
  const withoutPrefix = text.toLowerCase().startsWith('npm:') ? text.slice(4) : text
  // Split on the last `@` that is not the leading scope marker.
  const at = withoutPrefix.indexOf('@', withoutPrefix.startsWith('@') ? withoutPrefix.indexOf('/') + 1 : 0)
  if (at <= 0) return { name: withoutPrefix, version: '' }
  return { name: withoutPrefix.slice(0, at), version: withoutPrefix.slice(at + 1) }
}

/* ---------- tool handlers ---------- */

async function searchTool(args = {}) {
  const lang = normalizeLanguage(args.language)
  const loaded = await loadCatalog(args)
  const query = typeof args.query === 'string' ? args.query.trim() : ''
  const category = typeof args.category === 'string' ? args.category.trim() : ''
  const capability = typeof args.capability === 'string' ? args.capability.trim() : ''
  const sort = query ? args.sort || 'relevance' : args.sort || 'downloads'
  const limit = limitOf(args.limit)

  const result = searchCatalog(loaded.catalog, { query, category, capability, sort, limit, lang })
  const header = `${sourceLine(loaded)}`
  const context = [
    query ? `terms: ${result.terms.join(', ')}` : sort === 'downloads' ? 'browse: most downloaded first' : 'browse: no query, filtered only',
    category ? `category: ${category}` : null,
    capability ? `declared capability: ${capability}` : null,
    `sort: ${SORTS.includes(sort) ? sort : 'relevance'}`,
  ]
    .filter(Boolean)
    .join(' · ')

  if (result.hits.length === 0) {
    return textResult(
      `${header}\n${context}\n\nNo catalog entry matched this request. Try fewer terms, a category id from market_categories, or drop the capability filter.`,
    )
  }

  const rows = result.hits.map((hit) => [
    hit.entry.name,
    hit.categories.join(', ') || 'uncategorised',
    hit.entry.version ? String(hit.entry.version) : 'unlisted',
    typeof hit.entry.stars === 'number' ? hit.entry.stars : 'n/a',
    typeof hit.entry.downloads === 'number' ? hit.entry.downloads : 'n/a',
    installTargetOf(hit.entry) || 'unknown',
  ])

  const reasons = result.hits
    .slice(0, 5)
    .map((hit) => `- ${hit.entry.name}: ${hit.description || 'no description in the catalog'}`)
    .join('\n')

  return textResult(
    [
      header,
      context,
      `showing ${result.hits.length} of ${result.matched} matches`,
      '',
      table(['Plugin', 'Category', 'Version', 'Stars', 'Downloads', 'Install target'], rows),
      '',
      reasons,
      '',
      'Open one entry with market_show for declared capabilities, then market_target for the exact install command.',
    ].join('\n'),
  )
}

async function showTool(args = {}) {
  const lang = normalizeLanguage(args.language)
  const loaded = await loadCatalog(args)
  const wanted = typeof args.name === 'string' ? args.name.trim() : ''
  if (!wanted) return textResult('market_show needs a plugin name, npm package name or owner/repo.', true)

  const entry = findEntry(loaded.catalog, wanted)
  if (!entry) {
    const near = searchCatalog(loaded.catalog, { query: wanted, limit: 5, lang })
    const guess = near.hits.length > 0
      ? `\n\nClosest catalog names: ${near.hits.map((hit) => hit.entry.name).join(', ')}.`
      : ''
    return textResult(`No catalog entry matches "${wanted}".${guess}\n\n${sourceLine(loaded)}`)
  }

  const categories = loaded.catalog.categories || {}
  const label = (id) => categoryLabel(categories, id, lang)
  const capabilities = Array.isArray(entry.capabilities) && entry.capabilities.length > 0
    ? entry.capabilities.join(', ')
    : 'none declared'
  const redLines = Array.isArray(entry.capabilityRedLines) && entry.capabilityRedLines.length > 0
    ? entry.capabilityRedLines.join(', ')
    : 'none declared'
  const target = installTargetOf(entry)
  const planned = target ? planTarget({ target, version: entry.npm ? entry.version || '' : '' }) : { ok: false, error: 'the catalog entry has no install target' }

  const lines = [
    `## ${entry.name}`,
    '',
    `- category: ${categoriesOf(entry).map(label).join(', ') || 'uncategorised'}`,
    `- repository: ${entry.url || 'unknown'}`,
    `- catalog page: ${entry.page || 'unknown'}`,
    `- npm package: ${entry.npm || 'none (installs from the repository)'}`,
    `- catalog version: ${entry.version || 'unlisted'}`,
    `- stars: ${typeof entry.stars === 'number' ? entry.stars : 'n/a'} · 30-day downloads: ${typeof entry.downloads === 'number' ? entry.downloads : 'n/a'}`,
    `- added to the catalog: ${entry.added || 'unknown'}`,
    `- declared capabilities: ${capabilities}`,
    `- declared red lines: ${redLines}`,
    `- upstream install target: ${target || 'unknown'}`,
    `- AGH command: ${planned.ok ? planned.command : `cannot be derived (${planned.error})`}`,
    '',
    `Description (${lang}): ${describe(entry, lang)}`,
    `Description (${lang === 'zh' ? 'en' : 'zh'}): ${describe(entry, lang === 'zh' ? 'en' : 'zh')}`,
    '',
    sourceLine(loaded),
  ]

  if (Array.isArray(entry.screenshots) && entry.screenshots.length > 0) {
    lines.splice(lines.length - 2, 0, `- screenshots: ${entry.screenshots.slice(0, 3).join(' ')}`)
  }
  if (entry.deprecated) {
    lines.splice(lines.length - 2, 0, `- deprecated: ${entry.replacement ? `suggested replacement ${entry.replacement}` : 'the catalog marks this entry deprecated'}`)
  }
  return textResult(lines.join('\n'))
}

async function categoriesTool(args = {}) {
  const lang = normalizeLanguage(args.language)
  const loaded = await loadCatalog(args)
  const categories = loaded.catalog.categories || {}
  const counts = countCategories(loaded.catalog)
  const cap = args.limit === undefined ? MAX_LIMIT : limitOf(args.limit)
  const rows = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, cap)
    .map(([id, count]) => [categoryLabel(categories, id, lang), id, count])
  const missing = Object.keys(categories).filter((id) => !counts.has(id))
  if (missing.length > 0) rows.push(...missing.map((id) => [categoryLabel(categories, id, lang), id, 0]))

  return textResult(
    [
      sourceLine(loaded),
      '',
      table(['Category', 'Id', 'Plugins'], rows),
      '',
      'Pass one of these ids to market_search as `category`.',
    ].join('\n'),
  )
}

function targetTool(args = {}) {
  const planned = planTarget({ target: args.target, version: args.version })
  if (!planned.ok) return textResult(`Cannot map this target: ${planned.error}`, true)
  return textResult(
    [
      table(['Field', 'Value'], planned.rows),
      notesBlock(planned.notes),
      '',
      'Nothing was installed. Run the command yourself after reading the capabilities.',
    ].join('\n'),
  )
}

async function updatesTool(args = {}) {
  const requested = Array.isArray(args.packages) ? args.packages.filter((item) => typeof item === 'string' && item.trim() !== '') : []
  if (requested.length === 0) {
    return textResult('Pass the installed packages to compare, for example ["example-plugin@1.2.0"]. The catalog version is read once and compared without touching the installation.')
  }
  const loaded = await loadCatalog(args)
  const rows = []
  const unknown = []
  for (const item of requested.slice(0, MAX_LIMIT)) {
    const { name, version } = packageIdentity(item)
    const entry = findEntry(loaded.catalog, name)
    if (!entry) {
      unknown.push(name)
      continue
    }
    const latest = entry.version || ''
    if (!latest) {
      unknown.push(name)
      continue
    }
    if (version && compareVersions(version, latest) >= 0) continue
    const target = installTargetOf(entry)
    const planned = target ? planTarget({ target, version: entry.npm ? latest : '' }) : { ok: false }
    rows.push([entry.name, version || 'unrecorded', latest, planned.ok ? planned.command : 'map the target with market_target'])
  }

  const head = sourceLine(loaded)
  if (rows.length === 0) {
    return textResult(`${head}\n\nEvery listed package is at the catalog version${unknown.length > 0 ? `; not in the catalog: ${unknown.join(', ')}` : ''}.`)
  }
  return textResult(
    [
      head,
      '',
      table(['Plugin', 'Installed', 'Catalog', 'Command'], rows),
      unknown.length > 0 ? `\nNot in the catalog: ${unknown.join(', ')}` : '',
      '',
      'The catalog version is what its maintainers publish, not a promise about this machine.',
    ]
      .filter(Boolean)
      .join('\n'),
  )
}

async function statusTool() {
  const { catalogStatus } = await catalogModule()
  const status = catalogStatus()
  const lines = [
    '## Catalog source',
    `- URLs tried in order: ${status.config.urls.join(', ')}`,
    status.config.file ? `- local file override: ${status.config.file}` : '- local file override: none',
    `- cache file: ${status.cacheFile}`,
    `- cache state: ${status.cached ? `present, ${age(status.ageMs)}` : 'empty'}`,
    `- freshness window: ${Math.round(status.config.ttlMs / 60_000)}m`,
    `- request timeout: ${Math.round(status.config.timeoutMs / 1000)}s`,
  ]
  if (status.config.file) {
    lines.push('- the local file override is in force; the cache copy is neither read nor refreshed')
  } else if (status.meta) {
    lines.push(`- last fetch: ${stamp(status.meta.fetchedAt)} from ${status.meta.source}${status.meta.count ? ` (${status.meta.count} entries)` : ''}`)
    lines.push(`- next read: ${status.fresh ? 'serves the cached copy as is' : 'refetches, because the copy is older than the window'}`)
  } else {
    lines.push('- next read: fetches the catalog, because no copy exists yet')
  }
  lines.push('', 'Run market_search to fill or refresh the copy.')
  return textResult(lines.join('\n'))
}

/* ---------- plugin ---------- */

const readMeta = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true }
const localMeta = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }

export const main = {
  name: 'market',
  apply(ctx) {
    ctx.tools.register({
      name: 'market_search',
      description:
        'Search the public community plugin catalog by what the user wants ("notifications", "图片生成"), narrowing by category id or a declared capability. Returns a ranked table with the install target of each entry. Reads the live catalog, or a cached copy up to AGHMARKET_CACHE_TTL_MS old.',
      parameters: obj(
        {
          query: str('What the plugin should do, in English or Chinese. Filler words are dropped and common intents expand to their synonyms.'),
          category: str('Category id from market_categories, for example "ui".'),
          capability: str('Only entries that declare this capability: shell, network, fs-read, fs-write, env or llm.'),
          language: str('Description language for the extra lines: "en" (default) or "zh".'),
          sort: str('relevance (default when a query is given), stars, downloads (default without a query) or fresh.'),
          limit: int('Rows to return, 1-30 (default 10).', 1, MAX_LIMIT),
          refresh: bool('Refetch the catalog instead of using the cached copy.'),
        },
        [],
      ),
      meta: readMeta,
      execute: guarded(searchTool),
    })

    ctx.tools.register({
      name: 'market_show',
      description:
        'Show one catalog entry in full: repository, npm package, catalog version, stars, downloads, declared capabilities and red lines, plus the AGH install command derived from its install target.',
      parameters: obj(
        {
          name: str('Plugin name, npm package name or owner/repo.'),
          language: str('Preferred description language: "en" (default) or "zh".'),
          refresh: bool('Refetch the catalog instead of using the cached copy.'),
        },
        ['name'],
      ),
      meta: readMeta,
      execute: guarded(showTool),
    })

    ctx.tools.register({
      name: 'market_categories',
      description: 'List the catalog categories with the number of plugins in each, so a search can be narrowed by category id.',
      parameters: obj(
        {
          language: str('Label language: "en" (default) or "zh".'),
          limit: int('Rows to return, up to 30.', 1, MAX_LIMIT),
          refresh: bool('Refetch the catalog instead of using the cached copy.'),
        },
        [],
      ),
      meta: readMeta,
      execute: guarded(categoriesTool),
    })

    ctx.tools.register({
      name: 'market_target',
      description:
        'Map a catalog install target to the exact AGH install command, without any network call: npm name, npm:name@version, owner/repo, Git URL, release archive or local folder. Reports the source kind, the pinned version and the review step.',
      parameters: obj(
        {
          target: str('Catalog install target: npm name, owner/repo, Git URL, archive URL or local path.'),
          version: str('Optional version or tag to pin, for npm targets.'),
        },
        ['target'],
      ),
      meta: localMeta,
      execute: guarded(targetTool),
    })

    ctx.tools.register({
      name: 'market_updates',
      description:
        'Compare installed packages with the versions the catalog publishes and return an install command per update. Read-only: it never changes an installation.',
      parameters: obj(
        {
          packages: strList('Installed packages as "name", "name@version" or "npm:name@version".'),
          refresh: bool('Refetch the catalog instead of using the cached copy.'),
        },
        ['packages'],
      ),
      meta: readMeta,
      execute: guarded(updatesTool),
    })

    ctx.tools.register({
      name: 'market_status',
      description:
        'Report the catalog source, cache file, freshness window and last fetch, without any network request. Use it when a search refused for lack of a catalog.',
      parameters: obj({}),
      meta: localMeta,
      execute: guarded(statusTool),
    })

    try {
      const body = readSkillBody()
      if (body && ctx.skills && typeof ctx.skills.register === 'function') {
        ctx.skills.register({
          name: 'market-browse-install',
          description: 'Browse the plugin catalog by intent, check declared capabilities, and hand the user an exact install command instead of installing for them.',
          body,
        })
      }
    } catch (err) {
      ctx.logger?.warn?.(`market-browse-install skill was not registered: ${err?.message || err}`)
    }
  },
}

/**
 * Read the bundled skill text at apply time.
 *
 * The builtin lookup keeps this module free of static `node:` imports, which
 * is what lets the same file be imported for the offline market replay. When
 * no filesystem is reachable the skill is simply skipped, and the tools still
 * register.
 */
function readSkillBody() {
  if (typeof process === 'undefined' || typeof process.getBuiltinModule !== 'function') return null
  const fs = process.getBuiltinModule('node:fs')
  const path = process.getBuiltinModule('node:path')
  const url = process.getBuiltinModule('node:url')
  if (!fs || !path || !url) return null
  const here = path.dirname(url.fileURLToPath(import.meta.url))
  return fs.readFileSync(path.join(here, 'skills', 'market-browse-install', 'SKILL.md'), 'utf8')
}

export const plugin = main

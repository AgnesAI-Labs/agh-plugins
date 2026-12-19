import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { slugRe } from './roots.mjs'

// Remote skill catalogs. Upstream shipped two catalog providers (ClawHub and skills.sh) plus an
// install flow that materialises the chosen catalog skill into a managed root. The same two
// providers are used here with their documented wire paths; an unreachable catalog returns
// readable error text instead of failing the tool call.

export const CATALOGS = {
  clawhub: { id: 'clawhub', label: 'ClawHub', searchUrl: 'https://clawhub.ai/api/v1/search', skillUrl: 'https://clawhub.ai/api/v1/skills' },
  'skills-sh': { id: 'skills-sh', label: 'skills.sh', searchUrl: 'https://skills.sh/api/search', skillUrl: 'https://skills.sh/api/skills' },
}

async function getJson(url, timeoutMs = 15000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { accept: 'application/json', 'user-agent': 'agh-skills-manager' },
    })
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

function normalizeItem(item, catalog) {
  const slug = item.slug || item.id || item.name || ''
  return {
    catalog,
    slug: String(slug),
    name: String(item.name || item.title || slug),
    description: String(item.description || item.summary || ''),
    author: String(item.author || item.owner || item.publisher || ''),
    stars: Number(item.stars || item.starCount || 0) || 0,
    installs: Number(item.installs || item.downloads || 0) || 0,
  }
}

export async function searchCatalog(catalogId, query, limit = 20) {
  const catalog = CATALOGS[catalogId] || CATALOGS.clawhub
  const url = new URL(catalog.searchUrl)
  if (query) url.searchParams.set('q', query)
  url.searchParams.set('limit', String(Math.min(Math.max(limit, 1), 50)))
  const payload = await getJson(url.toString())
  const items = Array.isArray(payload) ? payload : payload.items || payload.skills || payload.results || []
  return { catalog: catalog.id, url: url.toString(), items: items.slice(0, limit).map((item) => normalizeItem(item, catalog.id)) }
}

export async function fetchCatalogSkill(catalogId, slug) {
  const catalog = CATALOGS[catalogId] || CATALOGS.clawhub
  if (!slugRe(slug)) throw new Error(`invalid catalog slug: ${slug}`)
  const url = `${catalog.skillUrl}/${encodeURIComponent(slug)}`
  const payload = await getJson(url)
  const body = payload.body || payload.content || payload.skillMarkdown || payload.readme || ''
  if (!body.trim()) throw new Error(`catalog skill ${slug} has no SKILL.md body`)
  const description = String(payload.description || '').replace(/\s+/g, ' ').trim() || `Imported from ${catalog.label}: ${slug}`
  return { catalog: catalog.id, slug, url, description, body: String(body), source: payload.source || payload.repo || null }
}

export function installCatalogSkill(detail, rootPath, name) {
  const dirName = name || detail.slug
  if (!slugRe(dirName)) throw new Error(`invalid target folder name: ${dirName}`)
  const target = join(rootPath, dirName)
  if (existsSync(target)) throw new Error(`skill already exists: ${target}`)
  mkdirSync(target, { recursive: false })
  const frontmatter = `---\nname: ${dirName}\ndescription: ${detail.description}\n---\n\n`
  writeFileSync(join(target, 'SKILL.md'), `${frontmatter}${detail.body}`, 'utf8')
  return { target, skillFile: join(target, 'SKILL.md') }
}

export function readInstallRecord(file) {
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

export function removeTree(path) {
  rmSync(path, { recursive: true, force: true })
}

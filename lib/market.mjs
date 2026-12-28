/* Workshop market — catalog, download planning and atomic asset install.
 *
 * Faithful host-side port of the upstream installer core: the catalog always
 * comes from the published market origin (the caller never supplies URLs or
 * file lists), every manifest path is checked against a conservative
 * whitelist, downloads are staged in a dot-prefixed sibling directory and
 * renamed into place, and a provenance file pins the sha256 of every byte.
 * A failed download therefore never leaves a half-written asset directory.
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const MARKET_ORIGIN = 'https://dsh-market.com'

export const PROVENANCE_FILENAME = 'market.provenance.json'

/** Asset kinds that own a directory under the AGH home. */
export const ASSET_KINDS = ['skin', 'pet', 'preset']

/** Catalog kinds: the three asset kinds plus the community plugin index. */
export const CATALOG_KINDS = ['skin', 'pet', 'plugin', 'preset']

export const MANIFEST_MAX_BYTES = 1024 * 1024
export const MAX_FILES_PER_ASSET = 2000
export const FILE_MAX_BYTES = 200 * 1024 * 1024
export const DEFAULT_TIMEOUT_MS = 20_000
export const DEFAULT_RETRIES = 2
export const RETRY_BASE_DELAY_MS = 500

const KIND_DIR = { skin: 'skins', pet: 'pets', preset: 'agent-presets' }
const KIND_MANIFEST = { skin: 'skins', pet: 'pets', preset: 'presets', plugin: 'plugins' }
const KIND_ID_RE = {
  skin: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
  pet: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
  preset: /^[a-z0-9][a-z0-9-]*$/,
}
const SAFE_REL_RE = /^[A-Za-z0-9._][A-Za-z0-9._\-/]{0,199}$/

export class MarketError extends Error {
  /** @param {'manifest'|'download'|'conflict'|'write'|'blocked'|'catalog'} code */
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

export function homeDir(env = process.env) {
  const base = env.AGH_HOME && String(env.AGH_HOME).trim()
  return base ? path.resolve(base) : path.join(os.homedir(), '.agh')
}

export function catalogFile(env = process.env) {
  return path.join(homeDir(env), 'market', 'catalog.json')
}

export function assetDir(home, kind, id) {
  return path.join(home, KIND_DIR[kind], id)
}

export function isSafeRel(rel) {
  if (typeof rel !== 'string' || !SAFE_REL_RE.test(rel)) return false
  if (rel.includes('..') || rel.includes('//') || rel.startsWith('/') || rel.endsWith('/')) return false
  return !rel.split('/').some((segment) => segment === '.' || segment === '')
}

export function isValidId(kind, id) {
  const re = KIND_ID_RE[kind]
  return typeof id === 'string' && re !== undefined && re.test(id)
}

export function manifestUrl(kind) {
  return `${MARKET_ORIGIN}/manifest/${KIND_MANIFEST[kind]}.json`
}

export function assetBase(kind, id) {
  return `${MARKET_ORIGIN}/assets/${KIND_MANIFEST[kind]}/${encodeURIComponent(id)}/`
}

export function planDownload(kind, id, files) {
  if (!KIND_ID_RE[kind]) throw new MarketError('manifest', `kind cannot host assets: ${kind}`)
  if (!isValidId(kind, id)) throw new MarketError('manifest', `invalid asset id: ${id}`)
  if (!Array.isArray(files) || files.length === 0) throw new MarketError('manifest', `asset ${id} declares no files`)
  if (files.length > MAX_FILES_PER_ASSET) {
    throw new MarketError('manifest', `asset ${id} declares too many files (${files.length}, max ${MAX_FILES_PER_ASSET})`)
  }
  const base = assetBase(kind, id)
  const plan = []
  const seen = new Set()
  for (const rel of files) {
    if (!isSafeRel(rel)) throw new MarketError('manifest', `unsafe manifest path: ${rel}`)
    if (seen.has(rel)) throw new MarketError('manifest', `duplicate manifest path: ${rel}`)
    seen.add(rel)
    plan.push({ rel, url: base + rel.split('/').map((segment) => encodeURIComponent(segment)).join('/') })
  }
  return plan
}

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

function isAbortError(err) {
  const name = err && typeof err === 'object' ? err.name : undefined
  return name === 'AbortError' || name === 'TimeoutError'
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500
}

/** A proxy challenge page can never be cleared by retrying. */
function isChallenge(res) {
  if (res.headers.get('cf-mitigated') === 'challenge') return true
  const server = res.headers.get('server') ?? ''
  return (res.status === 403 || res.status === 503) && server.toLowerCase().includes('cloudflare')
}

async function fetchWithRetry(url, { fetchImpl = fetch, code, what, timeoutMs, retries, baseDelayMs = RETRY_BASE_DELAY_MS }) {
  const attempts = Math.max(1, Math.floor(retries) + 1)
  for (let attempt = 1; ; attempt += 1) {
    const last = attempt >= attempts
    let res
    try {
      res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) })
    } catch (err) {
      if (isAbortError(err)) {
        if (!last) { await sleep(baseDelayMs * 3 ** (attempt - 1)); continue }
        throw new MarketError(code, `${what} timed out after ${timeoutMs}ms (${attempt} attempt(s)): ${url}`)
      }
      if (!last) { await sleep(baseDelayMs * 3 ** (attempt - 1)); continue }
      throw new MarketError(code, `${what} failed: ${(err && err.message) || err}`)
    }
    if (res.ok) return res
    if (isChallenge(res)) {
      throw new MarketError('blocked', `${what} was intercepted by a network challenge (HTTP ${res.status}): switch network or disable the proxy, then retry`)
    }
    if (!last && isRetryableStatus(res.status)) { await sleep(baseDelayMs * 3 ** (attempt - 1)); continue }
    throw new MarketError(code, `${what} failed: HTTP ${res.status}`)
  }
}

async function readBodyLimited(res, maxBytes, code, what, timeoutMs) {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new MarketError(code, `${what} exceeds ${maxBytes} bytes (content-length: ${declared})`)
  }
  const body = res.body
  if (body === null) {
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.byteLength > maxBytes) throw new MarketError(code, `${what} exceeds ${maxBytes} bytes (received: ${buf.byteLength})`)
    return buf
  }
  const reader = body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) throw new MarketError(code, `${what} exceeds ${maxBytes} bytes (received: ${total})`)
      chunks.push(value)
    }
  } catch (err) {
    if (isAbortError(err)) throw new MarketError(code, `${what} read timed out after ${timeoutMs}ms`)
    throw err
  } finally {
    try { await reader.cancel() } catch { /* body already drained */ }
  }
  return Buffer.concat(chunks, total)
}

/** Fetch one catalog index. Shape is validated so a bad answer never reaches the tools. */
export async function fetchManifest(kind, options = {}) {
  if (!KIND_MANIFEST[kind]) throw new MarketError('catalog', `unknown catalog kind: ${kind}`)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const retries = options.retries ?? DEFAULT_RETRIES
  const url = manifestUrl(kind)
  const res = await fetchWithRetry(url, { fetchImpl: options.fetchImpl, code: 'manifest', what: `${kind} catalog`, timeoutMs, retries })
  const body = await readBodyLimited(res, options.maxBytes ?? MANIFEST_MAX_BYTES, 'manifest', `${kind} catalog`, timeoutMs)
  let data
  try {
    data = JSON.parse(body.toString('utf8'))
  } catch {
    throw new MarketError('manifest', `${kind} catalog is not valid JSON`)
  }
  if (!data || !Array.isArray(data.items)) throw new MarketError('manifest', `${kind} catalog shape invalid (missing items)`)
  return { items: data.items, fetchedAt: new Date().toISOString() }
}

export function readCatalog(env = process.env) {
  const file = catalogFile(env)
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (!data || typeof data !== 'object' || typeof data.kinds !== 'object') return null
    return data
  } catch {
    return null
  }
}

export function writeCatalog(data, env = process.env) {
  const file = catalogFile(env)
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`)
  renameSync(tmp, file)
  return file
}

/**
 * Rank exactly like the market site: device votes first (they come from
 * `/api/stats`, never from the catalog item), then the manifest `rank`
 * tiebreak (missing rank sorts last), then published order.
 */
export function rankItems(items, votes = {}) {
  const rankOf = (value) => (Number.isFinite(Number(value)) ? Number(value) : 999)
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const votesA = Number(votes?.[a.item?.id]) || 0
      const votesB = Number(votes?.[b.item?.id]) || 0
      if (votesA !== votesB) return votesB - votesA
      const rankA = rankOf(a.item?.rank)
      const rankB = rankOf(b.item?.rank)
      if (rankA !== rankB) return rankA - rankB
      return a.index - b.index
    })
    .map((entry) => entry.item)
}

async function fetchSmallJson(pathname, options, what) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const retries = options.retries ?? DEFAULT_RETRIES
  const url = MARKET_ORIGIN + pathname
  const res = await fetchWithRetry(url, { fetchImpl: options.fetchImpl, code: 'manifest', what, timeoutMs, retries })
  const body = await readBodyLimited(res, options.maxBytes ?? MANIFEST_MAX_BYTES, 'manifest', what, timeoutMs)
  try {
    return JSON.parse(body.toString('utf8'))
  } catch {
    throw new MarketError('manifest', `${what} is not valid JSON`)
  }
}

/** Per-kind vote counts and install counts (/api/stats). */
export async function fetchStats(options = {}) {
  const data = await fetchSmallJson('/api/stats', options, 'vote statistics')
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new MarketError('manifest', 'vote statistics shape invalid')
  }
  const bucket = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {})
  return {
    skin: bucket(data.skin),
    pet: bucket(data.pet),
    plugin: bucket(data.plugin),
    preset: bucket(data.preset),
    installs: {
      skin: bucket(data.installs?.skin),
      pet: bucket(data.installs?.pet),
      plugin: bucket(data.installs?.plugin),
      preset: bucket(data.installs?.preset),
    },
  }
}

/** The curated editor-picks list; optional on older deployments. */
export async function fetchPicks(options = {}) {
  try {
    const data = await fetchSmallJson('/manifest/editor-picks.json', options, 'editor picks')
    return Array.isArray(data?.items) ? data.items : []
  } catch {
    return []
  }
}

/** Public npm download counts for npm-backed plugins; optional. */
export async function fetchNpmDownloads(options = {}) {
  try {
    const data = await fetchSmallJson('/api/npm-downloads', options, 'npm download counts')
    const table = data?.downloads && typeof data.downloads === 'object' ? data.downloads : data
    if (!table || typeof table !== 'object' || Array.isArray(table)) return {}
    const out = {}
    for (const [name, count] of Object.entries(table)) {
      const value = Number(count)
      if (typeof name === 'string' && name && Number.isFinite(value)) out[name] = value
    }
    return out
  } catch {
    return {}
  }
}

export function matchItem(item, { query, category, subcategory }) {
  if (!item || typeof item !== 'object') return false
  if (category && String(item.category ?? 'other') !== category) return false
  if (subcategory && String(item.subcategory ?? '') !== subcategory) return false
  if (!query) return true
  const needle = String(query).toLowerCase()
  const haystack = [
    item.id,
    item.name,
    item.nameEn,
    item.displayName,
    item.author,
    item.description,
    item.descriptionEn,
    Array.isArray(item.tags) ? item.tags.join(' ') : '',
  ]
    .filter((value) => typeof value === 'string')
    .join(' ')
    .toLowerCase()
  return haystack.includes(needle)
}

export function summarizeItem(item) {
  const name = item?.name || item?.displayName || item?.nameEn || item?.id || 'unnamed'
  const bits = [String(name), `id=${item?.id ?? '?'}`]
  if (item?.version) bits.push(`v${item.version}`)
  if (item?.author) bits.push(`@${item.author}`)
  if (item?.category) bits.push(`category=${item.category}${item.subcategory ? '/' + item.subcategory : ''}`)
  if (Number.isFinite(Number(item?.likes))) bits.push(`likes=${Number(item.likes)}`)
  if (item?.npm) bits.push(`npm=${item.npm}`)
  if (item?.repo) bits.push(`repo=${item.repo}`)
  if (Array.isArray(item?.files)) bits.push(`files=${item.files.length}`)
  if (item?.description) bits.push(String(item.description).slice(0, 160))
  return bits.join(' · ')
}

export async function installAsset(kind, id, options = {}) {
  const home = options.home ?? homeDir()
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const retries = options.retries ?? DEFAULT_RETRIES
  const manifest = options.manifest ?? (await fetchManifest(kind, { fetchImpl, timeoutMs, retries }))
  const item = manifest.items.find((entry) => entry && entry.id === id)
  if (!item) throw new MarketError('manifest', `asset not in catalog: ${kind}/${id}`)
  const plan = planDownload(kind, id, item.files ?? [])

  const dest = assetDir(home, kind, id)
  const exists = (() => {
    try { statSync(dest); return true } catch { return false }
  })()
  if (exists && options.force !== true) {
    throw new MarketError('conflict', `destination already exists: ${dest} (pass force to replace it)`)
  }

  const parent = path.dirname(dest)
  const tmp = path.join(
    parent,
    `.${path.basename(dest)}.install-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
  )
  mkdirSync(parent, { recursive: true })
  try {
    mkdirSync(tmp, { recursive: true })
    const hashes = new Array(plan.length).fill('')
    const madeDirs = new Set()
    const concurrency = Math.min(8, Math.max(1, plan.length))
    let cursor = 0
    let failed = false
    let firstError = null
    const worker = async () => {
      for (;;) {
        if (failed) return
        const index = cursor
        cursor += 1
        if (index >= plan.length) return
        const entry = plan[index]
        try {
          const res = await fetchWithRetry(entry.url, { fetchImpl, code: 'download', what: entry.url, timeoutMs, retries })
          if (failed) { try { await res.body?.cancel() } catch { /* body already failed */ } return }
          const buf = await readBodyLimited(res, options.fileMaxBytes ?? FILE_MAX_BYTES, 'download', entry.url, timeoutMs)
          if (failed) return
          const segments = entry.rel.split('/')
          const target = path.join(tmp, ...segments)
          if (segments.length > 1) {
            const dirPath = path.join(tmp, ...segments.slice(0, -1))
            if (!madeDirs.has(dirPath)) {
              await mkdir(dirPath, { recursive: true })
              madeDirs.add(dirPath)
            }
          }
          if (failed) return
          await writeFile(target, buf)
          hashes[index] = createHash('sha256').update(buf).digest('hex')
        } catch (err) {
          if (!failed) { failed = true; firstError = err }
          return
        }
      }
    }
    await Promise.allSettled(Array.from({ length: concurrency }, () => worker()))
    if (failed) throw firstError

    const files = {}
    for (let i = 0; i < plan.length; i += 1) files[plan[i].rel] = hashes[i]
    const provenance = {
      version: 1,
      source: MARKET_ORIGIN,
      kind,
      id,
      installedAt: new Date().toISOString(),
      ...(typeof item.version === 'string' && item.version !== '' ? { assetVersion: item.version } : {}),
      files,
    }
    writeFileSync(path.join(tmp, PROVENANCE_FILENAME), `${JSON.stringify(provenance, null, 2)}\n`)
    if (exists) rmSync(dest, { recursive: true, force: true })
    renameSync(tmp, dest)
    return { ok: true, kind, id, files: plan.length, dest, replaced: exists, installedAt: provenance.installedAt }
  } catch (err) {
    try { rmSync(tmp, { recursive: true, force: true }) } catch { /* staging already gone */ }
    if (err instanceof MarketError) throw err
    throw new MarketError('write', (err && err.message) || String(err))
  }
}

export function listInstalled(home = homeDir()) {
  const result = { skin: [], pet: [], preset: [] }
  for (const kind of ASSET_KINDS) {
    const base = path.join(home, KIND_DIR[kind])
    let entries = []
    try {
      entries = readdirSync(base, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const dir = path.join(base, entry.name)
      let provenance = null
      try {
        const parsed = JSON.parse(readFileSync(path.join(dir, PROVENANCE_FILENAME), 'utf8'))
        if (parsed && typeof parsed === 'object') provenance = parsed
      } catch {
        provenance = null
      }
      result[kind].push({
        id: entry.name,
        path: dir,
        files: provenance && typeof provenance.files === 'object' && provenance.files !== null ? Object.keys(provenance.files).length : null,
        installedAt: typeof provenance?.installedAt === 'string' ? provenance.installedAt : null,
        assetVersion: typeof provenance?.assetVersion === 'string' ? provenance.assetVersion : null,
        verified: Boolean(provenance && provenance.source === MARKET_ORIGIN),
      })
    }
    result[kind].sort((a, b) => a.id.localeCompare(b.id))
  }
  return result
}

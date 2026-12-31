/**
 * Catalog access for the plugin market.
 *
 * The catalog is one public JSON document that lists every community plugin,
 * its description in both languages, its declared capabilities and the
 * install target its authors publish. This module reads it once, keeps a copy
 * on disk for a while, and reports exactly where the copy came from so a
 * screen full of results is traceable to a source and a fetch time.
 *
 * Overrides, all optional:
 *   AGHMARKET_CATALOG_URL   comma-separated catalog URLs, tried in order
 *   AGHMARKET_CATALOG_FILE  read a local catalog file and skip the network
 *   AGHMARKET_CACHE_DIR     where the copy lives (default: temp directory)
 *   AGHMARKET_CACHE_TTL_MS  how long a copy stays fresh (default: 30 minutes)
 *   AGHMARKET_TIMEOUT_MS    per-request timeout (default: 15 seconds)
 */

import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

export const DEFAULT_CATALOG_URL = 'https://awesome-dsh-plugin.com/plugins.json'

const DEFAULTS = { ttlMs: 30 * 60 * 1000, timeoutMs: 15_000 }

function env() {
  return (typeof process !== 'undefined' && process.env) || {}
}

function numberFrom(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

export function catalogConfig() {
  const e = env()
  const urls = String(e.AGHMARKET_CATALOG_URL || '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '')
  return {
    urls: urls.length > 0 ? urls : [DEFAULT_CATALOG_URL],
    file: String(e.AGHMARKET_CATALOG_FILE || '').trim(),
    cacheDir: String(e.AGHMARKET_CACHE_DIR || '').trim() || path.join(os.tmpdir(), 'aghmarket-catalog'),
    ttlMs: numberFrom(e.AGHMARKET_CACHE_TTL_MS, DEFAULTS.ttlMs),
    timeoutMs: numberFrom(e.AGHMARKET_TIMEOUT_MS, DEFAULTS.timeoutMs),
  }
}

function cacheFiles(config) {
  return { catalog: path.join(config.cacheDir, 'catalog.json'), meta: path.join(config.cacheDir, 'catalog.meta.json') }
}

function readJsonFile(file) {
  const raw = readFileSync(file, 'utf8')
  return JSON.parse(raw)
}

function readMeta(file) {
  try {
    const meta = JSON.parse(readFileSync(file, 'utf8'))
    return meta && typeof meta === 'object' ? meta : null
  } catch {
    return null
  }
}

function assertCatalog(document, source) {
  if (!document || typeof document !== 'object' || !Array.isArray(document.plugins)) {
    throw new Error(`${source} is not a plugin catalog: it has no plugins array`)
  }
  return document
}

function writeCache(config, text, meta) {
  try {
    mkdirSync(config.cacheDir, { recursive: true })
    const files = cacheFiles(config)
    const stamp = `${process.pid}-${randomBytes(4).toString('hex')}`
    const tmpCatalog = `${files.catalog}.${stamp}.tmp`
    const tmpMeta = `${files.meta}.${stamp}.tmp`
    writeFileSync(tmpCatalog, text, 'utf8')
    writeFileSync(tmpMeta, JSON.stringify(meta, null, 2), 'utf8')
    renameSync(tmpCatalog, files.catalog)
    renameSync(tmpMeta, files.meta)
  } catch {
    /* a read-only cache directory only costs a refetch, never a result */
  }
}

async function fetchText(url, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { accept: 'application/json', 'user-agent': 'aghmarket/1.89.4' },
      redirect: 'follow',
    })
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`)
    return await response.text()
  } catch (err) {
    if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
      throw new Error(`${url} did not answer within ${Math.round(timeoutMs / 1000)}s`)
    }
    const message = err?.message || String(err)
    throw new Error(`${url} could not be read (${message})`)
  } finally {
    clearTimeout(timer)
  }
}

let memory = null

/**
 * Read the catalog, preferring a fresh local copy.
 *
 * @param {{ force?: boolean }} options `force` skips the freshness check
 * @returns {Promise<{ catalog: object, source: string, fetchedAt: string,
 *   fromCache: boolean, ageMs: number, warning: string | null }>}
 */
export async function loadCatalog(options = {}) {
  const config = catalogConfig()
  const force = options.force === true

  if (config.file) {
    const document = assertCatalog(readJsonFile(config.file), config.file)
    const info = statSync(config.file)
    return {
      catalog: document,
      source: `file:${config.file}`,
      fetchedAt: info.mtime.toISOString(),
      fromCache: false,
      ageMs: Date.now() - info.mtimeMs,
      warning: null,
    }
  }

  const files = cacheFiles(config)
  const meta = readMeta(files.meta)
  const cacheAge = meta?.fetchedAt ? Date.now() - Date.parse(meta.fetchedAt) : Number.POSITIVE_INFINITY

  if (!force && memory && Date.now() - Date.parse(memory.fetchedAt) < config.ttlMs) {
    return { ...memory, fromCache: true, ageMs: Date.now() - Date.parse(memory.fetchedAt) }
  }

  if (!force && Number.isFinite(cacheAge) && cacheAge < config.ttlMs) {
    try {
      const catalog = assertCatalog(readJsonFile(files.catalog), files.catalog)
      memory = { catalog, source: meta.source || 'cache', fetchedAt: meta.fetchedAt, warning: null }
      return { ...memory, fromCache: true, ageMs: cacheAge }
    } catch {
      /* an unreadable copy is treated as absent */
    }
  }

  const failures = []
  for (const url of config.urls) {
    try {
      const text = await fetchText(url, config.timeoutMs)
      const catalog = assertCatalog(JSON.parse(text), url)
      const fetchedAt = new Date().toISOString()
      memory = { catalog, source: url, fetchedAt, warning: null }
      writeCache(config, text, { source: url, fetchedAt, bytes: Buffer.byteLength(text), count: catalog.plugins.length })
      return { ...memory, fromCache: false, ageMs: 0 }
    } catch (err) {
      failures.push(err?.message || String(err))
    }
  }

  // Offline, but a copy may still be there. Say so, and say how old it is.
  if (meta?.fetchedAt) {
    try {
      const catalog = assertCatalog(readJsonFile(files.catalog), files.catalog)
      memory = { catalog, source: meta.source || 'cache', fetchedAt: meta.fetchedAt, warning: null }
      return {
        ...memory,
        fromCache: true,
        ageMs: Math.max(0, Date.now() - Date.parse(meta.fetchedAt)),
        warning: `catalog refresh did not succeed (${failures.join('; ')}); using the local copy from ${meta.fetchedAt}`,
      }
    } catch {
      /* fall through to the error below */
    }
  }

  throw new Error(`the plugin catalog could not be loaded: ${failures.join('; ')}`)
}

/** Catalog origin, entry count and cache state, without any network request. */
export function catalogStatus() {
  const config = catalogConfig()
  const files = cacheFiles(config)
  const meta = readMeta(files.meta)
  const ageMs = meta?.fetchedAt ? Math.max(0, Date.now() - Date.parse(meta.fetchedAt)) : null
  let cached = false
  try {
    cached = statSync(files.catalog).isFile()
  } catch {
    cached = false
  }
  return {
    config,
    cacheFile: files.catalog,
    meta,
    cached,
    ageMs,
    fresh: ageMs !== null && ageMs < config.ttlMs,
  }
}

/** Drop the local copy, so the next read goes to the network. */
export function clearCache() {
  const config = catalogConfig()
  const files = cacheFiles(config)
  for (const file of [files.catalog, files.meta]) {
    try {
      unlinkSync(file)
    } catch {
      /* absent is already the goal */
    }
  }
  memory = null
}

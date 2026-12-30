/* Market planning rules, shared by every host tool.
 *
 * The rules are the published catalog contract: an id per kind, a manifest that
 * lists a files array, and paths that must stay inside the asset directory.
 * Everything here is pure — no network, no disk — so a plan can be reproduced
 * and compared before anything is fetched.
 */

export const MARKET_ORIGIN = 'https://dsh-market.com'

export const PROVENANCE_FILENAME = 'market.provenance.json'

export const MANIFEST_MAX_BYTES = 1024 * 1024

export const MAX_FILES_PER_ASSET = 2000

export const FILE_MAX_BYTES = 200 * 1024 * 1024

export const FETCH_TIMEOUT_MS = 120_000

export const DEFAULT_INSTALL_RETRIES = 2

export const RETRY_BASE_DELAY_MS = 500

export const KINDS = ['skin', 'pet', 'preset']

/** Catalog views: the three asset kinds plus the community plugin list and
 * the editorial picks, which the upstream card fetched from their own
 * manifests. */
export const CATALOG_KINDS = ['skin', 'pet', 'preset', 'plugin', 'picks']

export const KIND_DIR = {
  skin: 'skins',
  pet: 'pets',
  preset: 'agent-presets',
  plugin: 'plugins',
}

export const KIND_MANIFEST = {
  skin: 'skins',
  pet: 'pets',
  preset: 'presets',
  plugin: 'plugins',
  picks: 'editor-picks',
}

/** Asset id rule per kind: presets must match the catalog's preset directory rule. */
export const KIND_ID_RE = {
  skin: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
  pet: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
  preset: /^[a-z0-9][a-z0-9-]*$/,
  plugin: /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]{0,63}$/,
}

const SAFE_REL_RE = /^[A-Za-z0-9._][A-Za-z0-9._\-/]{0,199}$/

export function isSafeRel(rel) {
  if (typeof rel !== 'string' || !SAFE_REL_RE.test(rel)) return false
  if (rel.includes('..') || rel.includes('//') || rel.startsWith('/') || rel.endsWith('/')) return false
  return !rel.split('/').some((seg) => seg === '.' || seg === '')
}

export function isKind(kind) {
  return typeof kind === 'string' && Object.hasOwn(KIND_DIR, kind)
}

export function isCatalogKind(kind) {
  return typeof kind === 'string' && CATALOG_KINDS.includes(kind)
}

export function isKindId(kind, id) {
  return isKind(kind) && typeof id === 'string' && KIND_ID_RE[kind].test(id)
}

export function assetBase(kind, id) {
  return `${MARKET_ORIGIN}/assets/${KIND_MANIFEST[kind]}/${encodeURIComponent(id)}/`
}

/** Community plugins install by package spec, not by file list: the market
 * entry names the registry spec the plugin manager resolves. */
export function pluginSpec(id) {
  return id.startsWith('@') ? id : id
}

export function manifestUrl(kind) {
  return `${MARKET_ORIGIN}/manifest/${KIND_MANIFEST[kind]}.json`
}

/** One plan entry per manifest file, already validated and de-duplicated. */
export function planDownload(kind, id, files) {
  if (!isKind(kind)) throw new Error(`unknown asset kind: ${kind}`)
  if (!isKindId(kind, id)) throw new Error(`invalid asset id: ${id}`)
  if (!Array.isArray(files) || files.length === 0) throw new Error(`asset ${id} declares no files`)
  if (files.length > MAX_FILES_PER_ASSET) {
    throw new Error(`asset ${id} declares too many files (${files.length}, max ${MAX_FILES_PER_ASSET})`)
  }
  const base = assetBase(kind, id)
  const plan = []
  const seen = new Set()
  for (const rel of files) {
    if (!isSafeRel(rel)) throw new Error(`unsafe manifest path: ${String(rel)}`)
    if (seen.has(rel)) throw new Error(`duplicate manifest path: ${rel}`)
    seen.add(rel)
    plan.push({ rel, url: base + rel.split('/').map(encodeURIComponent).join('/') })
  }
  return plan
}

export function targetDir(root, kind, id) {
  return `${root.replace(/[\\/]+$/, '')}/${KIND_DIR[kind]}/${id}`
}

/** Human-readable plan table rows (no network, no absolute paths). */
export function planRows(kind, id, files) {
  return planDownload(kind, id, files).map((entry, index) => ({
    序号: index + 1,
    文件: entry.rel,
    安装路径: `${KIND_DIR[kind]}/${id}/${entry.rel}`,
    集市来源: `assets/${KIND_MANIFEST[kind]}/${id}/${entry.rel}`,
  }))
}

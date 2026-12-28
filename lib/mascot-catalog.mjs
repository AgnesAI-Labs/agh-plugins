// Roof mascot atlas catalog: the read side of the upstream
// `GET <base>/composer-mascots/manifest` and
// `GET/HEAD <base>/composer-mascots/atlas` routes.
//
// Safety rules carried over unchanged:
//   * a harness id must exist in catalog.json before any file name is used, so
//     an arbitrary query value never becomes a path;
//   * every resolved atlas path must stay strictly inside the assets tree
//     (`path.relative` check, absolute and `..` results refused);
//   * a missing atlas is reported as missing (hasAtlas / hasSeasonalAtlas) and
//     never replaced by a placeholder.
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

export const MASCOT_PACKS = Object.freeze(['base', 'seasonal'])
export const MAX_INLINE_BYTES = 4 * 1024 * 1024

/** Resolve `segments` under `baseDir`, or null when the result escapes it. */
export function resolveInsideDir(baseDir, ...segments) {
  if (typeof baseDir !== 'string' || !baseDir.trim()) return null
  const root = path.resolve(baseDir)
  const abs = path.resolve(root, ...segments)
  const rel = path.relative(root, abs)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  if (path.dirname(abs) === abs) return null
  return abs
}

function statFile(file) {
  try {
    const st = statSync(file)
    return st.isFile() ? { bytes: st.size, modifiedAt: new Date(st.mtimeMs).toISOString() } : null
  } catch {
    return null
  }
}

/** Load catalog.json and annotate every entry with atlas availability. */
export function loadMascotCatalog(assetsDir) {
  const catalogPath = resolveInsideDir(assetsDir, 'catalog.json')
  if (!catalogPath) return { ok: false, code: 'ASSETS_DIR_UNAVAILABLE', message: 'assets directory is not configured' }
  let raw
  try {
    raw = JSON.parse(readFileSync(catalogPath, 'utf8'))
  } catch (error) {
    return {
      ok: false,
      code: existsSync(catalogPath) ? 'CATALOG_INVALID' : 'CATALOG_MISSING',
      message: error && error.message ? String(error.message) : String(error),
    }
  }
  const list = Array.isArray(raw && raw.mascots) ? raw.mascots : []
  const mascots = list.map((entry) => {
    const row = entry && typeof entry === 'object' ? entry : {}
    const baseAbs = row.atlasFile ? resolveInsideDir(assetsDir, 'atlases', row.atlasFile) : null
    const seasonalAbs = row.seasonalAtlasFile ? resolveInsideDir(assetsDir, 'atlases', row.seasonalAtlasFile) : null
    return {
      ...row,
      hasAtlas: Boolean(baseAbs && statFile(baseAbs)),
      hasSeasonalAtlas: Boolean(seasonalAbs && statFile(seasonalAbs)),
    }
  })
  return {
    ok: true,
    catalogPath,
    manifest: { ...raw, mascots },
    mascots,
  }
}

/**
 * Pick one atlas for a harness id and pack. The id is matched against the
 * catalog first; a name that is not in the table never becomes a path.
 */
export function resolveMascotAtlas(assetsDir, harnessId, pack = 'base') {
  const wantedId = typeof harnessId === 'string' ? harnessId.trim().toLowerCase() : ''
  const wantedPack = typeof pack === 'string' && pack.trim() ? pack.trim().toLowerCase() : 'base'
  const catalog = loadMascotCatalog(assetsDir)
  if (!catalog.ok) return { ok: false, code: catalog.code, message: catalog.message }
  if (!MASCOT_PACKS.includes(wantedPack)) {
    return {
      ok: false,
      code: 'INVALID_PACK',
      message: `pack must be one of ${MASCOT_PACKS.join(', ')}`,
      allowed: MASCOT_PACKS.slice(),
    }
  }
  const entry = catalog.mascots.find((row) => row && row.harnessId === wantedId)
  if (!entry) {
    return {
      ok: false,
      code: 'UNKNOWN_HARNESS',
      message: `harnessId "${wantedId}" is not in the mascot catalog`,
      allowed: catalog.mascots.map((row) => row.harnessId).filter(Boolean),
    }
  }
  const relFile = wantedPack === 'seasonal' ? entry.seasonalAtlasFile : entry.atlasFile
  const absPath = relFile ? resolveInsideDir(assetsDir, 'atlases', relFile) : null
  if (!absPath) {
    return { ok: false, code: 'ATLAS_UNRESOLVED', message: `atlas file for "${wantedId}" (${wantedPack}) is not inside the assets tree` }
  }
  const stat = statFile(absPath)
  if (!stat) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      message: `atlas for "${wantedId}" (${wantedPack}) is not installed`,
      harnessId: wantedId,
      pack: wantedPack,
      relativePath: relFile,
    }
  }
  return {
    ok: true,
    harnessId: wantedId,
    pack: wantedPack,
    path: absPath,
    relativePath: relFile,
    bytes: stat.bytes,
    modifiedAt: stat.modifiedAt,
    spec: wantedPack === 'seasonal' ? catalog.manifest.seasonalAtlasSpec || null : catalog.manifest.atlasSpec || null,
    entry,
  }
}

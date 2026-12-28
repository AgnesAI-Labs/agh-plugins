// Whitelist-guarded access to the images that ship with the Wallpaper Engine
// desktop shell's About tab.
//
// The upstream host half served these files over HTTP:
//   GET/HEAD <base>/about-qr/<name>   (whitelisted names only, everything else 404)
// AGH has no HTTP route surface, so the same contract is exposed as a tool:
//
//   * the URL segment never becomes a path by concatenation: a name is looked up
//     in a fixed table first, and only a table hit is joined onto the directory;
//   * containment is re-checked with path.relative() (separator agnostic - a
//     startsWith(dir + '/') check breaks on Windows backslash paths);
//   * unknown names, traversal segments and absolute paths are refused before
//     the filesystem is touched at all.
import { statSync } from 'node:fs'
import path from 'node:path'

/** The only three names the About tab ever asks for. */
export const ABOUT_ASSET_NAMES = Object.freeze(['qq-group.png', 'douyin-group.png', 'update-notice.jpg'])

const ABOUT_ASSET_MIME = Object.freeze({
  'qq-group.png': 'image/png',
  'douyin-group.png': 'image/png',
  'update-notice.jpg': 'image/jpeg',
})

export function isWhitelistedAsset(name) {
  const wanted = String(name ?? '')
  return ABOUT_ASSET_NAMES.some((file) => file === wanted)
}

export function mimeTypeOf(name) {
  return ABOUT_ASSET_MIME[String(name)] || 'application/octet-stream'
}

/**
 * Map a requested name onto an absolute path inside `aboutDir`.
 * Returns `{ ok: false, code, message }` for anything that is not a table hit.
 */
export function resolveAboutAsset(name, aboutDir) {
  const wanted = String(name ?? '')
  if (!isWhitelistedAsset(wanted)) {
    return {
      ok: false,
      code: 'NOT_WHITELISTED',
      message: `"${wanted}" is not one of the About images; allowed names: ${ABOUT_ASSET_NAMES.join(', ')}`,
    }
  }
  const dir = path.resolve(aboutDir)
  const abs = path.resolve(dir, wanted)
  const rel = path.relative(dir, abs)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return {
      ok: false,
      code: 'ESCAPES_DIRECTORY',
      message: `"${wanted}" does not resolve to a direct child of the About directory`,
    }
  }
  return { ok: true, name: wanted, dir, path: abs, mimeType: mimeTypeOf(wanted) }
}

/** Stat a resolved asset; `null` when it is absent (or not a regular file). */
export function statAboutAsset(resolved) {
  try {
    const stat = statSync(resolved.path)
    if (!stat.isFile()) return null
    return { bytes: stat.size, modifiedAt: new Date(stat.mtimeMs).toISOString() }
  } catch {
    return null
  }
}

/** Inventory of the whitelisted About images: present, missing, sizes, paths. */
export function aboutInventory(aboutDir) {
  const dir = path.resolve(aboutDir)
  const entries = ABOUT_ASSET_NAMES.map((name) => {
    const resolved = resolveAboutAsset(name, dir)
    const stat = resolved.ok ? statAboutAsset(resolved) : null
    return {
      name,
      path: resolved.ok ? resolved.path : null,
      mimeType: mimeTypeOf(name),
      present: Boolean(stat),
      bytes: stat ? stat.bytes : null,
      modifiedAt: stat ? stat.modifiedAt : null,
    }
  })
  return {
    dir,
    entries,
    present: entries.filter((entry) => entry.present).map((entry) => entry.name),
    missing: entries.filter((entry) => !entry.present).map((entry) => entry.name),
  }
}

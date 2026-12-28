// Media store for the Wallpaper Engine "mascot & avatar" family.
//
// Upstream these directories belonged to the desktop shell's plugin data dir and
// were served over HTTP. AGH has no HTTP route surface, so the directories and
// the file rules are kept and the routes become tool actions:
//
//   mascot/    one image, named `mascot-<stamp>.<ext>`     (mascotDir)
//   avatars/   two images, `user-<stamp>.<ext>` and
//              `ai-<stamp>.<ext>`                          (avatarDir)
//   avatars/   per-model images, `model-<stamp>.<ext>`
//   avatar-model-refs.json  key -> file name (the reference set GC reads)
//
// The name shapes are load-bearing: the reader resolves "the current image" by
// prefix, so every publish must remove its siblings only after the new file is
// safely on disk, and every name that arrives from outside must pass a whitelist
// regular expression before it is joined to a path.
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

/** MIME whitelist, image/jpeg -> jpg. Kept identical to the upstream route table. */
export const MASCOT_EXT = Object.freeze({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' })
export const AVATAR_EXT = MASCOT_EXT
export const AVATAR_SIDES = Object.freeze(['user', 'ai'])

/** Upstream cap: 8 MiB per image; the client downscaled to 512px before uploading. */
export const MASCOT_MAX_BYTES = 8 * 1024 * 1024
export const AVATAR_MAX_BYTES = 8 * 1024 * 1024

/** A published model avatar name. Anything else is refused before a path exists. */
export const MODEL_AVATAR_FILE_RE = /^model-[0-9a-z]{4,32}\.(?:jpg|png|webp)$/
/** Model key shape: `<provider>/<model>`. */
export const MODEL_AVATAR_KEY_RE = /^[A-Za-z0-9._-]{1,64}\/[A-Za-z0-9._-]{1,64}$/
/** GC protection window for freshly written or freshly claimed files. */
export const MODEL_AVATAR_PROTECT_MS = 5 * 60 * 1000

const MASCOT_PREFIX = 'mascot-'
const STAMP_RE = /^[0-9a-z]{1,16}$/

export function pickString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

/** Timestamp-in-name: `Date.now()` in base 36 plus four random base-36 chars. */
export function stamp() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
}

/**
 * Where the media lives. Explicit config wins, then the environment, then the
 * harness home, so an installed plugin never writes inside its own package.
 */
export function resolveMediaRoot(settings = {}) {
  const explicit = pickString(settings.dataDir) || pickString(process.env.WALLPAPER_ENGINE_DATA_DIR)
  if (explicit) return { root: path.resolve(explicit), source: 'config' }
  const home = pickString(process.env.AGH_HOME) || path.join(homedir(), '.agh')
  return { root: path.join(path.resolve(home), 'wallpaper-engine'), source: 'agh-home' }
}

export function mediaDirs(settings = {}) {
  const { root, source } = resolveMediaRoot(settings)
  return {
    root,
    source,
    mascotDir: path.join(root, 'mascot'),
    avatarDir: path.join(root, 'avatars'),
    refsFile: path.join(root, 'avatar-model-refs.json'),
  }
}

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Publish bytes atomically inside `dir`: write `.<name>.<rand>.tmp`, then rename.
 * A half written image must never be readable as the current image.
 */
export async function atomicWriteFileP(dir, name, bytes) {
  ensureDir(dir)
  const target = path.join(dir, name)
  const tmp = path.join(dir, `.${name}.${randomBytes(4).toString('hex')}.tmp`)
  try {
    await writeFile(tmp, bytes, { mode: 0o600 })
    await rename(tmp, target)
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
  return target
}

/**
 * Process-level publish lock per (dir, prefix), so two concurrent writes cannot
 * interleave "write new -> remove old" and delete each other's fresh file.
 */
const ASSET_FAMILY_LOCKS_KEY = Symbol.for('wallpaper-engine.asset-family-locks')
export function withAssetFamilyLock(dir, prefix, task) {
  let locks = globalThis[ASSET_FAMILY_LOCKS_KEY]
  if (!locks) {
    locks = new Map()
    globalThis[ASSET_FAMILY_LOCKS_KEY] = locks
  }
  const key = prefix + '\u0000' + String(dir)
  const prev = locks.get(key) || Promise.resolve()
  const run = prev.then(task, task)
  const tail = run.then(() => {}, () => {})
  locks.set(key, tail)
  tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key)
  })
  return run
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/** Newest file whose name starts with `prefix`, or null. */
export function findCurrent(dir, prefix) {
  let best = null
  for (const name of safeReaddir(dir)) {
    if (!name.startsWith(prefix) || name.includes('.tmp')) continue
    const full = path.join(dir, name)
    try {
      const stat = statSync(full)
      if (!stat.isFile()) continue
      if (!best || stat.mtimeMs > best.mtimeMs) best = { name, path: full, stat }
    } catch {
      /* vanished between readdir and stat */
    }
  }
  return best
}

/** Remove every sibling of `prefix` except `keep` (old file and stale `.tmp`). */
export function removeFamilyExcept(dir, prefix, keep) {
  const removed = []
  for (const name of safeReaddir(dir)) {
    if (name === keep) continue
    if (!name.startsWith(prefix)) continue
    try {
      unlinkSync(path.join(dir, name))
      removed.push(name)
    } catch {
      /* already gone */
    }
  }
  return removed
}

export function removeFile(dir, name) {
  try {
    unlinkSync(path.join(dir, name))
    return true
  } catch {
    return false
  }
}

const IMAGE_EXTS = new Set(['jpg', 'png', 'webp'])

/**
 * Whitelist lookup for a declared MIME type. Own properties only: `constructor`,
 * `__proto__`, `hasOwnProperty` and friends are inherited Object.prototype keys,
 * not MIME types. Returning one of them as an extension used to build a file
 * name such as `mascot-<stamp>.function Object() { [native code] }` and then
 * delete the previous valid image - the exact bypass the upstream routes guard
 * with `Object.prototype.hasOwnProperty.call(AVATAR_EXT, ctype)`.
 */
export function extForMime(mimeType) {
  const declared = pickString(mimeType).split(';')[0].trim().toLowerCase()
  if (!declared) return { declared: false, ext: '' }
  if (!Object.hasOwn(MASCOT_EXT, declared)) return { declared: true, ext: '' }
  const ext = MASCOT_EXT[declared]
  return { declared: true, ext: IMAGE_EXTS.has(ext) ? ext : '' }
}

/** Extension of a source file name, limited to the same three formats. */
export function extFromName(sourceName) {
  const ext = path.extname(pickString(sourceName)).slice(1).toLowerCase()
  if (ext === 'jpg' || ext === 'jpeg') return 'jpg'
  if (ext === 'png' || ext === 'webp') return ext
  return ''
}

/**
 * Resolve the extension for an import. `declared: true` with an empty `ext`
 * means the caller named a MIME type that is not on the whitelist and the import
 * must be refused - no sniffing, no extension guessing. Sniffing is only for the
 * case where nothing was declared at all.
 */
export function resolveExt(mimeType, sourceName) {
  const byMime = extForMime(mimeType)
  if (byMime.declared) return byMime
  return { declared: false, ext: extFromName(sourceName) }
}

/** Content sniffing for callers that pass raw bytes without a declared MIME type. */
export function sniffExt(bytes) {
  if (!bytes || bytes.length < 12) return ''
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg'
  const riff = bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'
  return riff ? 'webp' : ''
}

export function mimeForExt(ext) {
  if (ext === 'jpg') return 'image/jpeg'
  return 'image/' + ext
}

export function extensionOf(name) {
  return path.extname(name).slice(1).toLowerCase()
}

/** Whitelist + containment check for a name that came from outside. */
export function modelAvatarPath(dir, name) {
  if (!MODEL_AVATAR_FILE_RE.test(name)) return null
  const full = path.join(dir, name)
  const rel = path.relative(dir, full)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) return null
  return full
}

/**
 * Read the saved key table and say what state it is in.
 *   state 'ok'      - keys read and validated
 *   state 'missing' - no table has ever been written (nothing is referenced yet)
 *   state 'corrupt' - present but unreadable or not shaped like a table
 * Missing and corrupt are deliberately distinct: a missing table is an empty
 * reference set, while a corrupt one must never be treated as "references
 * nothing" because that would delete images a saved table still names.
 */
export function readModelRefs(refsFile) {
  if (!existsSync(refsFile)) return { state: 'missing', keys: {} }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(refsFile, 'utf8'))
  } catch {
    return { state: 'corrupt', keys: null }
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.keys !== 'object' || parsed.keys === null) {
    return { state: 'corrupt', keys: null }
  }
  const out = {}
  for (const [key, value] of Object.entries(parsed.keys)) {
    if (!MODEL_AVATAR_KEY_RE.test(key)) return { state: 'corrupt', keys: null }
    if (typeof value !== 'string' || !MODEL_AVATAR_FILE_RE.test(value)) return { state: 'corrupt', keys: null }
    out[key] = value
  }
  return { state: 'ok', keys: out }
}

function writeRefs(refsFile, keys) {
  ensureDir(path.dirname(refsFile))
  const tmp = refsFile + '.' + randomBytes(4).toString('hex') + '.tmp'
  writeFileSync(tmp, JSON.stringify({ version: 1, keys }, null, 2) + '\n', { mode: 0o600 })
  try {
    renameSync(tmp, refsFile)
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    throw error
  }
}

export function listModelRefs(refsFile) {
  const table = readModelRefs(refsFile)
  return table.state === 'corrupt' ? null : table.keys
}

/** Replace the table only when it is absent or valid; a corrupt table is never overwritten. */
export function setModelRef(refsFile, key, name) {
  const table = readModelRefs(refsFile)
  if (table.state === 'corrupt') {
    const error = new Error('the saved avatar key table is unreadable; refusing to replace it')
    error.code = 'CANNOT_READ_REFERENCES'
    throw error
  }
  const keys = { ...table.keys, [key]: name }
  writeRefs(refsFile, keys)
  return keys
}

export function clearModelRef(refsFile, key) {
  const table = readModelRefs(refsFile)
  if (table.state === 'corrupt') return { changed: false, keys: null, corrupt: true }
  if (!(key in table.keys)) return { changed: false, keys: table.keys, corrupt: false }
  const keys = { ...table.keys }
  delete keys[key]
  writeRefs(refsFile, keys)
  return { changed: true, keys, corrupt: false }
}

/**
 * Reference-set GC, not reference counting: the truth is "which files does the
 * saved table still name", recomputed every run, so the sweep is idempotent.
 * A file younger than the protection window is kept, because its reference may
 * not be saved yet.
 */
export function sweepModelAvatars({ avatarDir, refsFile, protectMs = MODEL_AVATAR_PROTECT_MS, now = Date.now() }) {
  const table = readModelRefs(refsFile)
  // A readable table is a precondition: without one, every file would look like
  // an orphan. Skip the whole round instead of guessing (the source does the same
  // when the settings section or its mapping is missing).
  if (table.state !== 'ok') return { skipped: true, reason: table.state, removed: [], kept: [] }
  const referenced = new Set(Object.values(table.keys))
  const removed = []
  const kept = []
  for (const name of safeReaddir(avatarDir)) {
    if (!name.startsWith('model-') || name.includes('.tmp')) continue
    if (referenced.has(name)) {
      kept.push(name)
      continue
    }
    const full = path.join(avatarDir, name)
    try {
      const stat = statSync(full)
      if (!stat.isFile()) continue
      if (now - stat.mtimeMs < protectMs) {
        kept.push(name)
        continue
      }
      unlinkSync(full)
      removed.push(name)
    } catch {
      /* vanished between readdir and stat */
    }
  }
  return { skipped: false, reason: null, removed, kept }
}

/** Reuse claim: refresh the mtime so the GC protection window restarts now. */
export function claimModelAvatar(avatarDir, name) {
  const full = modelAvatarPath(avatarDir, name)
  if (!full) return { ok: false, code: 'BAD_NAME' }
  try {
    const stat = statSync(full)
    if (!stat.isFile()) return { ok: false, code: 'NOT_FOUND' }
    const now = new Date()
    utimesSync(full, now, now)
    return { ok: true, path: full, bytes: stat.size }
  } catch {
    return { ok: false, code: 'NOT_FOUND' }
  }
}

export function digestOf(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

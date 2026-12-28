// Roof mascot configuration: the same whitelist that guarded the upstream
// `PUT <base>/composer-mascots/config` route, without an HTTP listener.
//
// Rules carried over unchanged:
//   * every field is optional; a value outside the whitelist is ignored rather
//     than stored, so a broken client can never persist a state the renderer
//     cannot draw;
//   * mode is peek-first | full, size is 48 | 64 | 80 px, the horizontal
//     position is clamped to 0.04-0.84 and rounded to three decimals (the
//     renderer's own MASCOT_MIN/MAX_POSITION_RATIO);
//   * an override harness id must match ^[a-z0-9-]{2,32}$, and an empty string
//     means "no override" (auto pick);
//   * the file is written atomically (same-directory temporary file + rename),
//     and a corrupt or partially written file reads back as the defaults.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const MASCOT_DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  mode: 'peek-first',
  sizePx: 64,
  positionXRatio: 0.72,
  overrideHarnessId: null,
  seasonalInteractionEnabled: true,
})

export const MASCOT_MODES = Object.freeze(['peek-first', 'full'])
export const MASCOT_SIZES = Object.freeze([48, 64, 80])
export const MASCOT_HARNESS_ID_RE = /^[a-z0-9-]{2,32}$/
export const MASCOT_MIN_POSITION_RATIO = 0.04
export const MASCOT_MAX_POSITION_RATIO = 0.84
export const MASCOT_CONFIG_FILENAME = 'composer-mascots-config.json'
export const MASCOT_CONFIG_DIRNAME = 'wallpaper-engine-composer-mascots'

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Keep only whitelisted values, starting from `base` (the values already on
 * disk, or the defaults). Returns `{ config, ignored }` where `ignored` names
 * the supplied keys that the whitelist refused.
 */
export function sanitizeMascotConfig(raw, base = MASCOT_DEFAULT_CONFIG) {
  if (!isPlainObject(raw)) {
    return { config: { ...MASCOT_DEFAULT_CONFIG }, ignored: ['<body>'] }
  }
  const out = { ...MASCOT_DEFAULT_CONFIG, ...base }
  const ignored = []
  const supplied = (key) => Object.prototype.hasOwnProperty.call(raw, key)

  if (supplied('enabled')) {
    if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled
    else ignored.push('enabled')
  }
  if (supplied('mode')) {
    if (typeof raw.mode === 'string' && MASCOT_MODES.includes(raw.mode)) out.mode = raw.mode
    else ignored.push('mode')
  }
  if (supplied('sizePx')) {
    if (typeof raw.sizePx === 'number' && MASCOT_SIZES.includes(raw.sizePx)) out.sizePx = raw.sizePx
    else ignored.push('sizePx')
  }
  if (supplied('positionXRatio')) {
    if (typeof raw.positionXRatio === 'number' && Number.isFinite(raw.positionXRatio)) {
      out.positionXRatio = Math.max(
        MASCOT_MIN_POSITION_RATIO,
        Math.min(MASCOT_MAX_POSITION_RATIO, Math.round(raw.positionXRatio * 1000) / 1000),
      )
    } else {
      ignored.push('positionXRatio')
    }
  }
  if (supplied('overrideHarnessId')) {
    if (raw.overrideHarnessId === null || raw.overrideHarnessId === '') {
      out.overrideHarnessId = null
    } else if (typeof raw.overrideHarnessId === 'string' && MASCOT_HARNESS_ID_RE.test(raw.overrideHarnessId)) {
      out.overrideHarnessId = raw.overrideHarnessId
    } else {
      ignored.push('overrideHarnessId')
    }
  }
  if (supplied('seasonalInteractionEnabled')) {
    if (typeof raw.seasonalInteractionEnabled === 'boolean') {
      out.seasonalInteractionEnabled = raw.seasonalInteractionEnabled
    } else {
      ignored.push('seasonalInteractionEnabled')
    }
  }
  return { config: out, ignored }
}

/**
 * Resolve the directory the configuration file lives in.
 *
 * Order: an explicit `dataDir` setting, then the data locations the host hands
 * to a plugin (`ctx.paths.storages`, `ctx.paths.dataDir`, `ctx.storage.dir`),
 * then an explicit `AGH_MASCOTS_DATA_DIR`, and only when the host exposes no
 * location at all, the conventional plugin-data directory under AGH_HOME. The
 * host-provided paths are preferred so the plugin does not go looking through
 * the home directory on its own.
 */
export function resolveMascotDataDir({ dataDir, hostPaths } = {}) {
  const explicit = typeof dataDir === 'string' && dataDir.trim() ? dataDir.trim() : ''
  if (explicit) return { dir: path.resolve(explicit), source: 'config' }
  const host = hostPaths && typeof hostPaths === 'object' ? hostPaths : {}
  for (const [key, value] of [
    ['host-storages', host.storages],
    ['host-data', host.dataDir],
    ['host-storage-dir', host.storageDir],
  ]) {
    if (typeof value === 'string' && value.trim()) {
      return { dir: path.resolve(value.trim(), MASCOT_CONFIG_DIRNAME), source: key }
    }
  }
  const fromEnv = typeof process.env.AGH_MASCOTS_DATA_DIR === 'string' ? process.env.AGH_MASCOTS_DATA_DIR.trim() : ''
  if (fromEnv) return { dir: path.resolve(fromEnv), source: 'env' }
  const aghHome = typeof process.env.AGH_HOME === 'string' && process.env.AGH_HOME.trim()
    ? path.resolve(process.env.AGH_HOME.trim())
    : path.join(os.homedir(), '.agh')
  return {
    dir: path.join(aghHome, 'plugin-data', 'agh-plugin-wallpaper-engine-composer-mascots'),
    source: 'agh-home-fallback',
  }
}

/**
 * Read the persisted configuration. A missing file, unreadable file or a body
 * that is not a JSON object all fall back to the defaults, exactly like the
 * upstream route.
 */
export function readMascotConfig(file) {
  if (!existsSync(file)) return { config: { ...MASCOT_DEFAULT_CONFIG }, source: 'defaults', error: null }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const { config } = sanitizeMascotConfig(parsed)
    return { config, source: 'file', error: null }
  } catch (error) {
    const message = error && error.message ? String(error.message) : String(error)
    return { config: { ...MASCOT_DEFAULT_CONFIG }, source: 'defaults', error: message }
  }
}

/** Atomic write: temporary file in the same directory, then rename. */
export function writeMascotConfig(file, config) {
  const dir = path.dirname(file)
  mkdirSync(dir, { recursive: true })
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}.tmp`,
  )
  try {
    writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, file)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* the temporary file is already gone */
    }
    throw error
  }
  return file
}

/** Apply a partial update on top of the current file and persist the result. */
export function updateMascotConfig(file, patch, { reset = false } = {}) {
  const current = readMascotConfig(file)
  const base = reset ? { ...MASCOT_DEFAULT_CONFIG } : current.config
  const { config, ignored } = sanitizeMascotConfig(patch, base)
  writeMascotConfig(file, config)
  return { config, ignored, previous: current.config, path: file }
}

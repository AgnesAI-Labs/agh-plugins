/**
 * fx settings store — the durable half of the settings island.
 *
 * Upstream the island renders fourteen `fx*` keys that live in the wallpaper engine's flat
 * settings store. Here the same keys live in one JSON document under the AGH home directory,
 * with the same ranges and defaults the island's sliders and segmented pickers use, and with
 * a write path that clamps every value before it touches disk.
 *
 * Ranges and option tables below are the upstream ones: clicking size 40..400 px (step 10),
 * glow 0..100 %, trail life 80..2000 ms (step 20), trail width 1..12 px, opacity 10..100 %,
 * three click styles, two trail styles, five blend modes and three colour modes.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const CLICK_STYLES = ['ripple', 'spark', 'both']
export const TRAIL_STYLES = ['comet', 'dust']
export const BLEND_MODES = ['screen', 'normal', 'overlay', 'multiply', 'lighten']
export const COLOR_MODES = ['accent', 'rainbow', 'custom']

/** Upstream fallback colour: the accent used when the theme token cannot be read. */
export const FALLBACK_COLOR = '#4f8cff'

/** Numeric ranges shared with the island sliders (min, max, step, default). */
export const RANGES = Object.freeze({
  fxClickSize: { min: 40, max: 400, step: 10, fallback: 140 },
  fxClickGlow: { min: 0, max: 100, step: 1, fallback: 60 },
  fxTrailLength: { min: 80, max: 2000, step: 20, fallback: 420 },
  fxTrailWidth: { min: 1, max: 12, step: 1, fallback: 3 },
  fxTrailGlow: { min: 0, max: 100, step: 1, fallback: 60 },
  fxOpacity: { min: 10, max: 100, step: 1, fallback: 85 },
})

export const DEFAULTS = Object.freeze({
  fxEnabled: true,
  fxClick: true,
  fxClickStyle: 'ripple',
  fxClickSize: 140,
  fxClickGlow: 60,
  fxTrail: true,
  fxTrailStyle: 'comet',
  fxTrailLength: 420,
  fxTrailWidth: 3,
  fxTrailGlow: 60,
  fxOpacity: 85,
  fxBlend: 'screen',
  fxColorMode: 'accent',
  fxColor: FALLBACK_COLOR,
})

/** Home directory for AGH state; every path decision stays inside it. */
export function stateRoot(env = process.env) {
  const home = typeof env.AGH_HOME === 'string' && env.AGH_HOME.trim()
    ? env.AGH_HOME.trim()
    : path.join(os.homedir(), '.agh')
  return path.join(home, 'agh-plugin-wallpaper-engine-fx')
}

export function settingsFile(env = process.env) {
  return path.join(stateRoot(env), 'settings.json')
}

/** Clamp one numeric key; a non-finite or missing value falls back to the upstream default. */
export function clampNumber(key, value) {
  const range = RANGES[key]
  if (!range) return null
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return range.fallback
  return Math.min(range.max, Math.max(range.min, n))
}

function pick(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback
}

function normalizeColor(value) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : FALLBACK_COLOR
}

/** Accept a partial document and return a complete, clamped settings object. */
export function normalizeSettings(input = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const out = {}
  out.fxEnabled = typeof src.fxEnabled === 'boolean' ? src.fxEnabled : DEFAULTS.fxEnabled
  out.fxClick = typeof src.fxClick === 'boolean' ? src.fxClick : DEFAULTS.fxClick
  out.fxClickStyle = pick(src.fxClickStyle, CLICK_STYLES, DEFAULTS.fxClickStyle)
  for (const key of Object.keys(RANGES)) {
    out[key] = clampNumber(key, src[key] === undefined ? DEFAULTS[key] : src[key])
  }
  out.fxTrail = typeof src.fxTrail === 'boolean' ? src.fxTrail : DEFAULTS.fxTrail
  out.fxTrailStyle = pick(src.fxTrailStyle, TRAIL_STYLES, DEFAULTS.fxTrailStyle)
  out.fxBlend = pick(src.fxBlend, BLEND_MODES, DEFAULTS.fxBlend)
  out.fxColorMode = pick(src.fxColorMode, COLOR_MODES, DEFAULTS.fxColorMode)
  out.fxColor = normalizeColor(src.fxColor === undefined ? DEFAULTS.fxColor : src.fxColor)
  return out
}

/** Read the store; a missing file yields defaults, an unreadable one reports why. */
export function readSettings(env = process.env) {
  const file = settingsFile(env)
  try {
    const raw = fs.readFileSync(file, 'utf8')
    return { settings: normalizeSettings(JSON.parse(raw)), file, existed: true, warning: null }
  } catch (err) {
    const missing = err && err.code === 'ENOENT'
    return {
      settings: normalizeSettings({}),
      file,
      existed: false,
      warning: missing ? null : `settings file could not be read (${err.message}); defaults in effect`,
    }
  }
}

/** Atomic replace: write a sibling temp file, then rename it over the store. */
export function writeSettings(settings, env = process.env) {
  const file = settingsFile(env)
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const body = `${JSON.stringify(settings, null, 2)}\n`
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, body, 'utf8')
  fs.renameSync(tmp, file)
  return { file, bytes: Buffer.byteLength(body) }
}

/** Patch helper: merge, clamp, return both the merged document and the changed keys. */
export function mergeSettings(current, patch) {
  const merged = normalizeSettings({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) })
  const changed = Object.keys(merged).filter((key) => merged[key] !== current[key])
  return { merged, changed }
}

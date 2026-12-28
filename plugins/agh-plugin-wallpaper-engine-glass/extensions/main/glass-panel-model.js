/**
 * Liquid glass — panel model (pure, no React, no DOM).
 *
 * Kept apart from client.js so the recipe, the optics math and the persisted snapshot can be
 * exercised by the package test instead of being grepped out of the component.
 */

export const FLOOR = { light: 0.45, dark: 0.59 }
export const SURFACES = ['sidebar', 'rightbar', 'workbench-right', 'topbar', 'workbench-bottom', 'conversation', 'transcript', 'composer-input', 'dialog', 'settings-pane', 'approval']
export const MODES = ['inherit', 'custom', 'native', 'solid']
export const GLASS_PROPERTIES = ['--glass-alpha', '--glass-blur', '--glass-sheen', '--glass-floor-light', '--glass-floor-dark', '--glass-tint-light', '--glass-tint-dark']
export const DEFAULTS = { transparency: 0, blur: 20, colorLight: '#ffffff', colorDark: '#0d1524', sheen: 100, fidelity: 100 }
export const STATE_KEY = 'agh.glass.state'
export const OPTICS_KEY = 'agh.glass.optics'
export const PRESET_KEY = 'agh.glass.presets'

export function alphaOf(transparency) {
  return Math.max(0.1, 0.25 - (Math.min(100, Math.max(0, Number(transparency) || 0)) / 100) * 0.15)
}

export function declarationsFor(state, skin = 'liquid-glass') {
  const boost = skin === 'liquid-glass-lowpower' ? 2.2 : 1
  const blurScale = skin === 'liquid-glass-lowpower' ? 0 : 1
  const fidelity = Math.min(100, Math.max(0, Number(state.fidelity))) / 100
  return {
    '--glass-alpha': String(Number((alphaOf(state.transparency) * boost).toFixed(3))),
    '--glass-blur': `${Number((Number(state.blur) * blurScale).toFixed(2))}px`,
    '--glass-sheen': String(Math.min(200, Math.max(0, Number(state.sheen))) / 100),
    '--glass-floor-light': `${Math.round(FLOOR.light * fidelity * 100)}%`,
    '--glass-floor-dark': `${Math.round(FLOOR.dark * fidelity * 100)}%`,
    '--glass-tint-light': state.colorLight,
    '--glass-tint-dark': state.colorDark,
  }
}

export function regionState(state, region) {
  const own = region && typeof region === 'object' ? region : {}
  return {
    transparency: own.transparency ?? state.transparency,
    blur: own.blur ?? state.blur,
    sheen: own.sheen ?? state.sheen,
    fidelity: own.fidelity ?? state.fidelity,
    colorLight: own.colorLight ?? state.colorLight,
    colorDark: own.colorDark ?? state.colorDark,
  }
}

/** A region is refracting when its stored flag is true (boolean or {optics:true}). */
export function opticsEnabled(region) {
  if (region === true) return true
  return Boolean(region && typeof region === 'object' && region.optics === true)
}

/** Displacement map + filter markup for one region; feTurbulence keeps it same-document. */
export function lensFilterMarkup(region, scale) {
  const filterId = 'glass-lens-' + region
  const numericScale = Math.round(Math.min(200, Math.max(0, Number(scale) || 0)) / 5)
  return [
    '<filter id="' + filterId + '" x="-10%" y="-10%" width="120%" height="120%" color-interpolation-filters="sRGB">',
    '<feTurbulence type="fractalNoise" baseFrequency="0.012 0.02" numOctaves="1" seed="7" result="map"/>',
    '<feDisplacementMap in="SourceGraphic" in2="map" scale="' + numericScale + '" xChannelSelector="R" yChannelSelector="G"/>',
    '</filter>',
  ].join('')
}

export function glareOpacity(optics) {
  const brightness = Number(optics && typeof optics === 'object' ? optics.brightness : optics) || 0
  return Math.min(1, Math.max(0, brightness / 100))
}

export function lensOpacity(optics) {
  return glareOpacity(optics)
}

export function glareShape(shape) {
  if (shape === 'circle') return 'circle at 50% 40%'
  if (shape === 'tall') return 'ellipse 40% 70% at 50% 30%'
  return 'ellipse 70% 35% at 50% 20%'
}

function safeStorage(storage) {
  if (storage) return storage
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

export function loadTuning(storage) {
  const store = safeStorage(storage)
  let state = null
  let optics = null
  try {
    state = store ? JSON.parse(store.getItem(STATE_KEY) || 'null') : null
  } catch {
    state = null
  }
  try {
    optics = store ? JSON.parse(store.getItem(OPTICS_KEY) || 'null') : null
  } catch {
    optics = null
  }
  const savedSkin = Boolean(state && typeof state.skin === 'string' && state.skin)
  return {
    saved: savedSkin,
    settings: { ...DEFAULTS, ...((state && state.settings) || {}) },
    skin: savedSkin ? state.skin : 'liquid-glass',
    surfaces: (state && state.surfaces) || {},
    optics: { brightness: 0, scale: 100, shape: 'wide', regions: {}, ...(optics || {}) },
  }
}

export function saveTuning(storage, snapshot) {
  const store = safeStorage(storage)
  if (!store) return false
  try {
    store.setItem(STATE_KEY, JSON.stringify({ schemaVersion: 1, settings: snapshot.settings, skin: snapshot.skin, surfaces: snapshot.surfaces }))
    store.setItem(OPTICS_KEY, JSON.stringify(snapshot.optics))
    return true
  } catch {
    return false
  }
}

/** Software renderers cannot run the backdrop filter or the displacement pass comfortably. */
export function opticsAllowed(renderMode) {
  return renderMode !== 'software'
}

/**
 * Decide the first paint: an explicit saved skin always wins; otherwise a software renderer
 * falls back to the low-power glaze and loses the optics opt-in, matching the source's
 * fallback gate and its "当前使用软件渲染" notice.
 */
export function resolveInitialTuning(tuning, softwareDetected) {
  const renderMode = softwareDetected ? 'software' : 'hardware'
  if (tuning && tuning.saved) {
    return {
      skin: tuning.skin,
      renderMode,
      optics: Boolean(tuning.optics && tuning.optics.brightness > 0) && opticsAllowed(renderMode),
      note: softwareDetected ? '检测到软件渲染，已关闭折射与追光 / software rendering: refraction and glare stay off' : '硬件加速 / hardware rendering detected',
    }
  }
  return {
    skin: softwareDetected ? 'liquid-glass-lowpower' : 'liquid-glass',
    renderMode,
    optics: false,
    note: softwareDetected
      ? '检测到软件渲染，已切到低功耗皮肤并关闭折射与追光 / software rendering detected: low-power glaze, refraction off'
      : '硬件加速 / hardware rendering detected',
  }
}

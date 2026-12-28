/**
 * fx engine — the DOM-free half of the canvas layer.
 *
 * Upstream `fx-layer.js` owns a fixed, pointer-events:none canvas above the wallpaper, samples
 * pointerdown / pointermove and draws with Canvas2D. Everything in it that decides *what* is
 * drawn — lifetimes, eased radii, spark angles, age bands, colours, layer opacity and blend —
 * is pure arithmetic, so it lives here unchanged and produces an explicit draw plan.
 *
 * A renderer (any Canvas2D host) executes the plan; the plan itself is the portable contract:
 *
 *   { layer: { id, opacity, blend }, clicks: [{ rings[], sparks[], flash }], trail: { style, bands[] } }
 *
 * Constants are the upstream ones and are deliberately not settings: FX_CLICK_LIFE_MS is the
 * rhythm of one hit (0.9 s), the spark count is the density of one burst, the sampling steps
 * are anti-stutter thresholds. The tunable ranges live in the settings store.
 */

import { FALLBACK_COLOR } from './settings.mjs'

export const FX_HOST_ID = 'we-fx-layer'
export const FX_DPR_MAX = 2
export const FX_POINT_MAX = 96
export const FX_CLICK_MAX = 24
export const FX_CLICK_LIFE_MS = 900
export const FX_TRAIL_STEP_PX = 3
export const FX_DUST_STEP_PX = 10
export const FX_SPARK_COUNT = 12
/** Age bands per performance level, cheapest first (fewer bands = fewer blurred draws). */
export const FX_TRAIL_BANDS_BY_LEVEL = [2, 4, 8]
export const FX_PERF_LEVELS = 3

/** Colours: accent (theme token, with the upstream fallback), rainbow (per-instance hue), custom. */
export function resolveColor(settings, hue, nowMs) {
  if (settings.fxColorMode === 'custom') return settings.fxColor
  if (settings.fxColorMode === 'rainbow') {
    const h = (((hue + nowMs / 12) % 360) + 360) % 360
    return `hsl(${h.toFixed(1)}, 92%, 66%)`
  }
  return settings.accent || FALLBACK_COLOR
}

/** Spark angle: even fan plus a seed-stable jitter (same seed never re-shuffles per frame). */
export function sparkAngle(seed, index) {
  const noise = ((seed * 9301 + index * 49297) % 233280) / 233280
  return (index / FX_SPARK_COUNT) * Math.PI * 2 + noise * 0.6
}

function bandsFor(level) {
  const idx = Math.min(FX_PERF_LEVELS - 1, Math.max(0, level | 0))
  return FX_TRAIL_BANDS_BY_LEVEL[idx] || FX_TRAIL_BANDS_BY_LEVEL[0]
}

/**
 * One pointerdown: `ripple` draws two expanding rings (the second starts 18 % of the life
 * later), `spark` draws a twelve-spark fan plus one white flash in the first third of the
 * life, `both` draws the two together. Values follow the upstream stroke math exactly.
 */
export function planClick(settings, click, nowMs, level = FX_PERF_LEVELS - 1) {
  const p = Math.min(1, Math.max(0, (nowMs - click.t0) / FX_CLICK_LIFE_MS))
  if (p >= 1) return null
  const color = resolveColor(settings, click.hue, nowMs)
  const plan = { x: click.x, y: click.y, progress: Number(p.toFixed(4)), color, rings: [], sparks: [], flash: null }
  if (settings.fxClickStyle !== 'spark') {
    for (let k = 0; k < 2; k += 1) {
      const q = Math.min(1, p - k * 0.18)
      if (q <= 0) continue
      const fade = (1 - q) * (1 - q)
      plan.rings.push({
        radius: Number(Math.max(0.5, settings.fxClickSize * (1 - Math.pow(1 - q, 3)) * (k ? 0.78 : 1)).toFixed(2)),
        alpha: Number((0.9 * fade).toFixed(4)),
        lineWidth: Number(Math.max(0.6, 3 * (1 - q)).toFixed(2)),
        shadowBlur: Number((settings.fxClickGlow * 0.4 * fade).toFixed(2)),
      })
    }
  }
  if (settings.fxClickStyle !== 'ripple') {
    const ease = 1 - Math.pow(1 - p, 3)
    const fade = (1 - p) * (1 - p)
    const stroke = {
      alpha: Number((0.9 * fade).toFixed(4)),
      lineWidth: Number(Math.max(0.6, settings.fxTrailWidth * 0.7 * (1 - p)).toFixed(2)),
      shadowBlur: Number((settings.fxClickGlow * 0.35 * fade).toFixed(2)),
    }
    for (let i = 0; i < FX_SPARK_COUNT; i += 1) {
      const ang = sparkAngle(click.seed, i)
      const reach = settings.fxClickSize * (0.45 + 0.55 * (((click.seed * 31 + i * 37) % 100) / 100)) * ease
      plan.sparks.push({
        from: [Number((click.x + Math.cos(ang) * reach * 0.7).toFixed(2)), Number((click.y + Math.sin(ang) * reach * 0.7).toFixed(2))],
        to: [Number((click.x + Math.cos(ang) * reach).toFixed(2)), Number((click.y + Math.sin(ang) * reach).toFixed(2))],
      })
    }
    plan.sparkStroke = stroke
    const flash = Math.max(0, 1 - p * 3)
    if (flash > 0) {
      plan.flash = {
        color: '#ffffff',
        radius: Number(Math.max(0.5, settings.fxTrailWidth * 1.6 * flash + 1).toFixed(2)),
        alpha: Number((0.75 * flash).toFixed(4)),
        shadowBlur: Number((settings.fxClickGlow * 0.5 * flash).toFixed(2)),
      }
    }
  }
  void level
  return plan
}

/** Drop samples closer than the sampling step and keep the newest FX_POINT_MAX points. */
export function pushTrailPoint(points, x, y, t, hue) {
  const last = points.length ? points[points.length - 1] : null
  if (last) {
    const dx = x - last.x
    const dy = y - last.y
    if (Math.sqrt(dx * dx + dy * dy) < FX_TRAIL_STEP_PX) return points
  }
  const next = points.concat([{ x, y, t, hue }])
  return next.length > FX_POINT_MAX ? next.slice(next.length - FX_POINT_MAX) : next
}

/**
 * Trail: `comet` links neighbours into an age-thinned band, `dust` leaves a dot every
 * FX_DUST_STEP_PX of travel. Points are grouped into age bands so one band shares one
 * alpha / width / blur — the quantisation is the performance dial, not a visual choice.
 */
export function planTrail(settings, points, nowMs, level = FX_PERF_LEVELS - 1) {
  const out = { style: settings.fxTrailStyle, bands: [], dropped: 0 }
  if (!settings.fxTrail || !Array.isArray(points) || points.length < 2) return out
  const life = settings.fxTrailLength
  const bands = bandsFor(level)
  if (settings.fxTrailStyle === 'dust') {
    let acc = 0
    const bucket = []
    for (let i = 1; i < points.length; i += 1) {
      const p = points[i]
      const prev = points[i - 1]
      acc += Math.abs(p.x - prev.x) + Math.abs(p.y - prev.y)
      if (acc < FX_DUST_STEP_PX) continue
      acc = 0
      const f = 1 - (nowMs - p.t) / life
      if (f <= 0) {
        out.dropped += 1
        continue
      }
      const bi = Math.min(bands - 1, Math.max(0, Math.floor((1 - f) * bands)))
      if (!bucket[bi]) bucket[bi] = { dots: [], f: 0, n: 0, hue: p.hue }
      bucket[bi].dots.push({ x: p.x, y: p.y })
      bucket[bi].f += f
      bucket[bi].n += 1
    }
    for (let bi = 0; bi < bucket.length; bi += 1) {
      const b = bucket[bi]
      if (!b) continue
      const f = b.f / b.n
      out.bands.push({
        alpha: Number(Math.max(0, Math.min(1, f * f * 0.9)).toFixed(4)),
        color: resolveColor(settings, b.hue, nowMs),
        shadowBlur: Number((settings.fxTrailGlow * f * 0.4).toFixed(2)),
        radius: Number(Math.max(0.6, settings.fxTrailWidth * (0.45 + f * 0.75)).toFixed(2)),
        dots: b.dots,
      })
    }
    return out
  }
  const bucket = []
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]
    const b = points[i]
    const f = 1 - (nowMs - b.t) / life
    if (f <= 0) {
      out.dropped += 1
      continue
    }
    const bi = Math.min(bands - 1, Math.max(0, Math.floor((1 - f) * bands)))
    if (!bucket[bi]) bucket[bi] = { seg: [], f: 0, n: 0, hue: b.hue }
    bucket[bi].seg.push({ from: { x: a.x, y: a.y }, to: { x: b.x, y: b.y } })
    bucket[bi].f += f
    bucket[bi].n += 1
  }
  for (let bi = 0; bi < bucket.length; bi += 1) {
    const b = bucket[bi]
    if (!b) continue
    const f = b.f / b.n
    out.bands.push({
      alpha: Number(Math.max(0, Math.min(1, f * f * 0.9)).toFixed(4)),
      color: resolveColor(settings, b.hue, nowMs),
      shadowBlur: Number((settings.fxTrailGlow * f * 0.35).toFixed(2)),
      lineWidth: Number(Math.max(0.4, settings.fxTrailWidth * (0.25 + f * 0.75)).toFixed(2)),
      segments: b.seg,
    })
  }
  return out
}

/**
 * Whole layer for one frame. Nothing alive and the layer's switch off ⇒ `active: false`
 * and the caller can stop its frame loop (the upstream content-driven cadence).
 */
export function composeScene(settings, scene, nowMs, level = FX_PERF_LEVELS - 1) {
  const clicks = Array.isArray(scene.clicks) ? scene.clicks.slice(-FX_CLICK_MAX) : []
  const points = Array.isArray(scene.points) ? scene.points : []
  const layer = {
    id: FX_HOST_ID,
    opacity: Number((settings.fxOpacity / 100).toFixed(2)),
    blend: settings.fxBlend,
  }
  if (!settings.fxEnabled) {
    return { layer, active: false, reason: 'master switch off', clicks: [], trail: { style: settings.fxTrailStyle, bands: [], dropped: 0 } }
  }
  const clickPlans = settings.fxClick ? clicks.map((c) => planClick(settings, c, nowMs, level)).filter(Boolean) : []
  const trail = settings.fxTrail ? planTrail(settings, points, nowMs, level) : { style: settings.fxTrailStyle, bands: [], dropped: 0 }
  const alive = clickPlans.length + trail.bands.length
  return {
    layer,
    active: alive > 0,
    clicks: clickPlans,
    trail,
    counts: { clicks: clickPlans.length, trailBands: trail.bands.length, samples: points.length },
  }
}

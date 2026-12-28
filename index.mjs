/* Click & trail effects — host half.
 *
 * Upstream this package is browser-only: its node half is an empty shell that asks the
 * wallpaper engine for its key set, and the browser half owns a pointer-events:none canvas
 * above the wallpaper plus the "Extension" tab island that edits fourteen fx* settings.
 * AGH has no wallpaper surface and no scriptable document overlay, so the conversion keeps
 * the two contracts that were never about the DOM:
 *
 *   - the effect engine itself (lib/engine.mjs): lifetimes, eased ring radii, spark fan
 *     angles, trail sampling and age bands, colour resolution, layer opacity and blend —
 *     a pure function from pointer samples to an explicit Canvas2D draw plan;
 *   - the settings store behind the island (lib/settings.mjs): the same fourteen keys, the
 *     same ranges and option tables, clamped and written atomically under AGH_HOME.
 *
 * Four tools expose them: read / patch / reset the store, and compose one frame of the layer
 * from pointer samples. Settings are local state only — no network, no credentials — so every
 * tool answers with readable text even when the store is missing or unreadable.
 */

import { readFileSync } from 'node:fs'
import {
  BLEND_MODES,
  CLICK_STYLES,
  COLOR_MODES,
  DEFAULTS,
  RANGES,
  TRAIL_STYLES,
  mergeSettings,
  normalizeSettings,
  readSettings,
  settingsFile,
  writeSettings,
} from './lib/settings.mjs'
import { composeScene, planTrail } from './lib/engine.mjs'

const Kind = Symbol.for('TypeBox.Kind')

const str = (options = {}) => ({ [Kind]: 'String', type: 'string', ...options })
const num = (options = {}) => ({ [Kind]: 'Number', type: 'number', ...options })
const bool = (options = {}) => ({ [Kind]: 'Boolean', type: 'boolean', ...options })
const obj = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] })
const fail = (message) => ({ content: [{ type: 'text', text: message }], isError: true })
const brief = (err) => (err && err.message ? err.message : String(err))

const SKILL_NAME = 'wallpaper-fx-tuning'

function skillBody() {
  return readFileSync(new URL('./skills/wallpaper-fx-tuning/SKILL.md', import.meta.url), 'utf8')
}

function rangeTable() {
  return Object.fromEntries(Object.entries(RANGES).map(([key, r]) => [key, { min: r.min, max: r.max, step: r.step, default: r.fallback }]))
}

export const main = {
  name: 'agh-plugin-wallpaper-engine-fx',
  inject: ['tools', 'skills'],
  apply(ctx) {
    ctx.skills.register({
      name: SKILL_NAME,
      description:
        'Tune the wallpaper click & trail effect layer: which of the fourteen fx* settings to move, what each range does, and how to compose one frame of the layer as a draw plan.',
      body: skillBody(),
    })

    ctx.tools.register({
      name: 'fx_settings_get',
      description:
        'Read the click & trail effect settings (enabled switches, click/trail style, sizes, glows, trail life, opacity, blend mode, colour mode and custom colour) together with their ranges and the store path.',
      parameters: obj({}),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute() {
        try {
          const read = readSettings()
          return text({
            settings: read.settings,
            path: read.file,
            existed: read.existed,
            warning: read.warning,
            ranges: rangeTable(),
            options: {
              fxClickStyle: CLICK_STYLES,
              fxTrailStyle: TRAIL_STYLES,
              fxBlend: BLEND_MODES,
              fxColorMode: COLOR_MODES,
            },
          })
        } catch (err) {
          return fail(`fx_settings_get failed: ${brief(err)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'fx_settings_update',
      description:
        'Patch any subset of the click & trail effect settings. Numbers are clamped to their upstream range, style/blend/colour-mode values must be one of the documented options, and the store is replaced atomically.',
      parameters: obj(
        {
          fxEnabled: bool({ description: 'Master switch for the whole effect layer.' }),
          fxClick: bool({ description: 'Draw click bursts.' }),
          fxClickStyle: str({ enum: CLICK_STYLES }),
          fxClickSize: num({ minimum: 40, maximum: 400, description: 'Click burst radius in px (40..400, step 10).' }),
          fxClickGlow: num({ minimum: 0, maximum: 100, description: 'Click burst glow in percent (0..100).' }),
          fxTrail: bool({ description: 'Draw pointer trails.' }),
          fxTrailStyle: str({ enum: TRAIL_STYLES }),
          fxTrailLength: num({ minimum: 80, maximum: 2000, description: 'Trail life in ms (80..2000, step 20).' }),
          fxTrailWidth: num({ minimum: 1, maximum: 12, description: 'Trail width in px (1..12).' }),
          fxTrailGlow: num({ minimum: 0, maximum: 100, description: 'Trail glow in percent (0..100).' }),
          fxOpacity: num({ minimum: 10, maximum: 100, description: 'Layer opacity in percent (10..100).' }),
          fxBlend: str({ enum: BLEND_MODES }),
          fxColorMode: str({ enum: COLOR_MODES }),
          fxColor: str({ pattern: '^#[0-9a-fA-F]{6}$', description: 'Custom colour, #rrggbb.' }),
        },
        [],
      ),
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute(params) {
        try {
          const patch = params && typeof params === 'object' ? params : {}
          const read = readSettings()
          const { merged, changed } = mergeSettings(read.settings, patch)
          writeSettings(merged)
          return text({ settings: merged, changed, path: settingsFile(), previousWarning: read.warning })
        } catch (err) {
          return fail(`fx_settings_update failed: ${brief(err)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'fx_settings_reset',
      description:
        'Replace the effect settings with the upstream defaults: master switch on, click and trail on, ripple and comet styles, 140 px bursts at 60 % glow, 420 ms trails, 85 % opacity, screen blend, accent colour.',
      parameters: obj({}),
      meta: { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: false },
      async execute() {
        try {
          const settings = normalizeSettings(DEFAULTS)
          writeSettings(settings)
          return text({ settings, path: settingsFile(), defaults: DEFAULTS })
        } catch (err) {
          return fail(`fx_settings_reset failed: ${brief(err)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'fx_scene_plan',
      description:
        'Compose one frame of the effect layer: given pointer trail samples and click bursts with their timestamps, return the Canvas2D draw plan (ring radii and alphas, spark fan segments, age-banded trail, layer opacity and blend). Read-only unless the settings store was patched by another tool.',
      parameters: obj(
        {
          nowMs: num({ description: 'Frame timestamp in ms on the same clock as the sample timestamps.' }),
          points: {
            [Kind]: 'Array',
            type: 'array',
            description: 'Trail samples: {x, y, t} in CSS px, t on the same clock as nowMs. Oldest first.',
            items: obj({ x: num(), y: num(), t: num(), hue: num() }, ['x', 'y', 't']),
          },
          clicks: {
            [Kind]: 'Array',
            type: 'array',
            description: 'Click bursts: {x, y, t0, seed} in CSS px, t0 on the same clock as nowMs.',
            items: obj({ x: num(), y: num(), t0: num(), seed: num(), hue: num() }, ['x', 'y', 't0']),
          },
          level: num({ minimum: 0, maximum: 2, description: 'Performance level 0..2 (trail age bands 2 / 4 / 8).' }),
          accent: str({ description: 'Accent colour used by the accent colour mode, #rrggbb.' }),
        },
        ['nowMs'],
      ),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute(params) {
        try {
          const input = params && typeof params === 'object' ? params : {}
          const read = readSettings()
          const settings = normalizeSettings(read.settings)
          if (typeof input.accent === 'string' && /^#[0-9a-f]{6}$/i.test(input.accent)) settings.accent = input.accent
          const nowMs = Number(input.nowMs)
          if (!Number.isFinite(nowMs)) return fail('fx_scene_plan needs a finite nowMs timestamp')
          const level = Number.isInteger(input.level) ? Math.min(2, Math.max(0, input.level)) : 2
          const plan = composeScene(settings, { points: input.points || [], clicks: input.clicks || [] }, nowMs, level)
          return text({
            plan,
            layer: plan.layer,
            active: plan.active,
            note: plan.active
              ? 'draw rings, sparks and trail bands in order; stop the frame loop when active is false'
              : 'nothing alive this frame — a content-driven renderer should not schedule another frame',
            settings: { style: settings.fxClickStyle, trail: settings.fxTrailStyle, opacity: settings.fxOpacity, blend: settings.fxBlend },
          })
        } catch (err) {
          return fail(`fx_scene_plan failed: ${brief(err)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'fx_trail_sample',
      description:
        'Append pointer samples to a trail buffer the way the layer does: samples closer than 3 px to the previous point are dropped and the buffer keeps the newest 96 points. Returns the buffer plus its age-banded draw plan for one frame.',
      parameters: obj(
        {
          points: {
            [Kind]: 'Array',
            type: 'array',
            items: obj({ x: num(), y: num(), t: num(), hue: num() }, ['x', 'y', 't']),
            description: 'Existing buffer, oldest first.',
          },
          add: {
            [Kind]: 'Array',
            type: 'array',
            items: obj({ x: num(), y: num(), t: num(), hue: num() }, ['x', 'y', 't']),
            description: 'New samples to append, oldest first.',
          },
          nowMs: num({ description: 'Frame timestamp in ms, same clock as the samples.' }),
        },
        ['nowMs'],
      ),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute(params) {
        try {
          const input = params && typeof params === 'object' ? params : {}
          const nowMs = Number(input.nowMs)
          if (!Number.isFinite(nowMs)) return fail('fx_trail_sample needs a finite nowMs timestamp')
          let buffer = Array.isArray(input.points) ? input.points : []
          const fresh = Array.isArray(input.add) ? input.add : []
          for (const point of fresh) {
            if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) continue
            const hue = Number.isFinite(point.hue) ? point.hue : 0
            const t = Number.isFinite(point.t) ? point.t : nowMs
            const last = buffer.length ? buffer[buffer.length - 1] : null
            if (last) {
              const dx = point.x - last.x
              const dy = point.y - last.y
              if (Math.sqrt(dx * dx + dy * dy) < 3) continue
            }
            buffer = buffer.concat([{ x: point.x, y: point.y, t, hue }])
            if (buffer.length > 96) buffer = buffer.slice(buffer.length - 96)
          }
          const read = readSettings()
          const trail = planTrail(read.settings, buffer, nowMs, 2)
          return text({ buffer, kept: buffer.length, accepted: fresh.length, trail })
        } catch (err) {
          return fail(`fx_trail_sample failed: ${brief(err)}`)
        }
      },
    })
  },
}

export default main

---
name: wallpaper-fx-tuning
description: Tune the wallpaper click and trail effect layer — which fx settings to move, what the ranges mean, and how to compose a frame of the layer as a draw plan.
---

# Wallpaper click & trail tuning

The effect layer draws two things above the wallpaper: a burst where the pointer clicks and a
trail behind it as the pointer moves. Both are decoration: if the layer is off, or the layer's
only switch that is on has nothing alive, nothing is drawn and no frame is scheduled.

## The settings

One document holds every knob (14 keys, written atomically by `fx_settings_update`):

| key | range / options | what it does |
| --- | --- | --- |
| `fxEnabled` | boolean | master switch for the whole layer |
| `fxClick` | boolean | draw click bursts |
| `fxClickStyle` | `ripple` `spark` `both` | expanding rings / flying sparks / both |
| `fxClickSize` | 40..400 px, step 10 | burst radius |
| `fxClickGlow` | 0..100 % | blur behind the burst |
| `fxTrail` | boolean | draw the pointer trail |
| `fxTrailStyle` | `comet` `dust` | one fading band / separate dust dots |
| `fxTrailLength` | 80..2000 ms, step 20 | how long a trail point lives |
| `fxTrailWidth` | 1..12 px | trail thickness |
| `fxTrailGlow` | 0..100 % | blur behind the trail |
| `fxOpacity` | 10..100 % | opacity of the whole layer |
| `fxBlend` | `screen` `normal` `overlay` `multiply` `lighten` | layer blend mode |
| `fxColorMode` | `accent` `rainbow` `custom` | theme colour / rotating hue / one colour |
| `fxColor` | `#rrggbb` | the colour used by `custom` |

Values outside a range are clamped, not rejected; an unknown style, blend or colour-mode value
falls back to the default. Sub-switches collapse their own group: turning `fxTrail` off makes
every trail knob inert, and the custom colour only matters in the `custom` colour mode.

## Reading one frame

`fx_scene_plan` takes pointer samples and clicks on one clock and returns the draw plan:

- `layer.id`, `layer.opacity` (0..1) and `layer.blend` go on the canvas host element;
- each click has `rings[]` (radius, alpha, lineWidth, shadowBlur) and/or `sparks[]` (from/to
  segments sharing one stroke) plus an optional white `flash` in the first third of the life;
- the trail is `bands[]`, oldest band last: one alpha, colour, blur and width per band, with
  `segments` (comet) or `dots` (dust). Bands exist so one blurred draw covers a whole age group.
- `active: false` means the frame is empty — do not schedule another frame until a new pointer
  event arrives.

`fx_trail_sample` grows a sample buffer the same way the layer does: samples closer than 3 px are
dropped, the buffer keeps the newest 96 points, and points older than `fxTrailLength` fall out of
the plan on their own. Stop the pointer and the trail decays without any "pointer up" event.

## Presets worth starting from

- **Subtle** — `fxClickSize 80`, `fxClickGlow 25`, `fxTrailWidth 1`, `fxTrailGlow 20`,
  `fxTrailLength 200`, `fxOpacity 55`, `fxBlend screen`.
- **Balanced** (defaults) — 140 px bursts, 60 % glows, 420 ms trails, 3 px wide, 85 % opacity.
- **Lively** — `fxClickStyle both`, `fxClickSize 260`, `fxTrailStyle dust`, `fxTrailLength 900`,
  `fxTrailWidth 6`, `fxColorMode rainbow`, `fxOpacity 95`.

## Performance

Cost is dominated by blurred strokes, so the plan groups work: sparks of one burst share a
single stroke, trail points share one draw per age band. Bands come from the performance level
(2 / 4 / 8); dropping to level 0 halves the blurred draws at the cost of visible steps in the
fade. Lower `fxTrailLength` first — a short trail removes points rather than quantising them.

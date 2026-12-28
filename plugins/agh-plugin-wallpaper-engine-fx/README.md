# agh-plugin-wallpaper-engine-fx

Click & trail effects for a wallpaper layer: the effect engine that draws click bursts and
pointer trails above the wallpaper, and the settings behind its settings island.

Upstream this package is a browser-only layer with an empty node half: a `pointer-events: none`
canvas pinned above the wallpaper, a `pointerdown` / `pointermove` pair, one `requestAnimationFrame`
loop, and a settings island that edits fourteen `fx*` keys. AGH has no wallpaper surface and no
scriptable document overlay, so the conversion keeps both contracts that were never about the DOM:

- **the engine** (`lib/engine.mjs`) — lifetimes, eased ring radii, the twelve-spark fan, trail
  sampling, age bands, colour resolution (accent / rainbow / custom), layer opacity and blend.
  It is a pure function from pointer samples to an explicit Canvas2D draw plan, so any canvas host
  can execute it and the plan can be inspected without a browser;
- **the store** (`lib/settings.mjs`) — the same fourteen keys with the same ranges, option tables
  and defaults, clamped before write and replaced atomically under `AGH_HOME`.

## Tools

| tool | kind | what it does |
| --- | --- | --- |
| `fx_settings_get` | read-only | settings, ranges, option tables, store path |
| `fx_settings_update` | patch | merge a subset, clamp, write atomically; reports changed keys |
| `fx_settings_reset` | destructive | restore the upstream defaults |
| `fx_scene_plan` | read-only | compose one frame from samples and clicks |
| `fx_trail_sample` | read-only | grow a trail buffer (3 px step, 96 points) and plan its bands |

Settings are local state only: no network, no credentials, no host files outside `AGH_HOME`. A
missing store reads as defaults; an unreadable one reports the reason in `warning` and continues
with defaults.

## Skill

`wallpaper-fx-tuning` documents every knob, what each range does, three presets, and how to read a
frame plan.

## Install

```
agh plugins add ./plugin.tgz --yes
```

License: MIT (same as upstream).

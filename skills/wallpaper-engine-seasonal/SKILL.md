---
name: wallpaper-engine-seasonal
description: Resolve wallpaper-engine seasonal scenes (season, 24 solar terms, Chinese/Western festivals, lunar dates), read or change the persisted seasonal config, and serve the bundled WebP eaves textures.
---

# Wallpaper engine seasonal

Use this skill when a task is about "what season / solar term / festival is it", about the
wallpaper engine's seasonal atmosphere settings, or about the bundled eaves textures.

## Snapshot first

`seasonal_snapshot` is the single source of truth for scene state. Call it with no arguments for
"now" and the host time zone, or with `at` (ISO 8601) and `timeZone` (IANA) to ask about another
instant. It never writes. Pass `config` only to preview an alternative setting; the persisted
config is untouched.

Report from the returned fields, not from your own date guesses:

- `season.id` — `spring` / `summer` / `autumn` / `winter` (already hemisphere-flipped).
- `solarTerm.id` — one of the 24 terms; `isSolarTermDay` is true when the term boundary falls on
  that local calendar day (this is how day-based festivals such as Qingming are detected).
- `festival` — `null` when no festival matches; otherwise `id`, `culture`, colours, prop kind.
- `lunarDate` — lunar year/month/day plus `labelZh` when the Gregorian year is 1900–2100.
- `accentHex`, `secondaryHex`, `particleKind`, `accumulationKind` — the scene palette to cite.

## Settings

`seasonal_config_read` shows the stored config and the defaults behind it
(`enabled: true`, `festivalScope: all`, `hemisphere: auto`, `previewOverride: null`).

`seasonal_config_save` merges only the fields you pass:

- `enabled` — master switch of the seasonal scene.
- `festivalScope` — `all`, `chinese`, `western` or `off`; the legacy alias `solar-only` reads as `off`.
- `hemisphere` — `auto` (from the IANA time zone), `north` or `south`.
- `previewOverride` — `season:<id>`, `solar-term:<id>` or `festival:<id>`; empty string clears it.

A preview override that does not fit the festival scope is cleared by the source semantics, and the
result says `previewCleared: true`. That is not an error — say so plainly instead of retrying.

Consult `seasonal_catalog` before naming a season, term or festival id; do not invent ids.

## Textures

`seasonal_assets_list` enumerates the bundled assets by group (`frames`, `props`, and
`welcome-toppers/<festival>`). `seasonal_asset_read` returns one image as base64 with its byte size
and SHA-256 — this replaces the source HTTP asset route. `seasonal_asset_export` copies one into a
workspace-relative path; the path is refused if absolute or containing `..`.

Only names that appear in the inventory can be read; anything else is refused before the filesystem
is touched.

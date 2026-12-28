# Wallpaper engine fonts

Use this skill when the user works with wallpaper-engine font sets or asks which font families
the local machine has.

## Tools

- `fontsets_list` — the stored font sets, with `active` flagged.
- `fontsets_read` — one font set by id: `{ "$schema": "agh-fontset@1", id, name, values }`.
- `fontsets_save` — create or overwrite a font set. The first saved set becomes active.
- `fontsets_delete` — delete a stored set. Switch away from the active set first.
- `fontsets_activate` — make one stored set the active set.
- `fontsets_import` — read a font-set document from a workspace JSON file and store it under a free id.
- `fontsets_export` — write one stored set to a workspace JSON file.
- `system_fonts_list` — local font family names, with `source`, `approximate` and `stale`.

## Font set shape

```json
{
  "$schema": "agh-fontset@1",
  "id": "default",
  "name": "Default",
  "values": { "ui.family": "Inter", "mono.family": "JetBrains Mono" }
}
```

- `id` is a single segment of `[A-Za-z0-9_-]`, at most 64 characters. It doubles as the storage key,
  so there is no path to traverse.
- A value key starts with a letter and may continue with letters, digits, `_`, `.` and `-`
  (at most 64 characters). A value is a string of at most 200 characters. A set holds at most 64 values.
- `name` is a display label, at most 60 characters. An empty name keeps the existing label, or the id.

## Workflow

1. Call `fontsets_list` before changing anything; ids come from there, never from guessed names.
2. For a new set, call `fontsets_save` with `entries: [{ "key": "...", "value": "..." }]`.
   Sending `entries: []` intentionally clears the values of that set.
3. To switch appearance, call `fontsets_activate` with an existing id. Activation refuses unknown sets.
4. To delete, first activate another set, then call `fontsets_delete`.
5. Import only documents whose `$schema` is exactly `agh-fontset@1`. Anything else is refused with a
   reason instead of being silently accepted. Import never overwrites an existing id: it picks
   `<id>`, `<id>-2`, and so on.
6. Export writes a document into the workspace; give a relative path.

## Local fonts

`system_fonts_list` scans the platform's authoritative source (`fc-list`, `system_profiler` plus
CoreText, or the PowerShell font collection). When no authoritative source answers, it falls back to
Windows registry value names or font file names and reports `approximate: true`. An empty list with
`ok: false` is a real result, not a failure: the machine may have no enumerable fonts. `refresh: true`
forces a rescan; otherwise a cached result (up to seven days, five minutes for failures) is returned,
possibly with `stale: true` while a background rescan runs.

Report `approximate: true` to the user as "guessed from file names" rather than presenting those
names as authoritative families.

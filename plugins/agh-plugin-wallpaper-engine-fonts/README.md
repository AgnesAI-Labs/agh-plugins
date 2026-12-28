# agh-plugin-wallpaper-engine-fonts

Font sets and local font inventory for the wallpaper-engine font system, as AGH tools.

The original package was the font sub-package of a wallpaper-engine desktop app: two host HTTP
route families (`/fontsets`, `/system-fonts`), browser renderers for an appearance-tab section and a
font-set editor, and a cross-package bridge to the app's main bundle for keys, settings and config.
This AGH package keeps the host-side behaviour that has a meaning on the agent surface:

| Original route | AGH tool |
| --- | --- |
| `GET /fontsets` | `fontsets_list` |
| `GET /fontsets/:id` | `fontsets_read` |
| `PUT /fontsets/:id` | `fontsets_save` |
| `DELETE /fontsets/:id` | `fontsets_delete` |
| `POST /fontsets/:id/activate` | `fontsets_activate` |
| `POST /fontsets/import` | `fontsets_import` |
| `GET /fontsets/:id/export` | `fontsets_export` |
| `GET /system-fonts` | `system_fonts_list` |

The browser renderers have no AGH slot equivalent here, so they are not shipped.

## Storage

Font sets live in the Host-provided profile store (`ctx.store`, declared as the reviewed
`store` capability). The plugin never picks a directory, never writes files on its own, and keeps no
state outside the Host-owned namespace. Two keys are used: `fontsets` (id → `{ name, values }`) and
`activeId`.

An imported document must carry `$schema: "agh-fontset@1"`. Import never overwrites an existing id;
it takes `<id>`, `<id>-2`, and so on. Import and export touch workspace files only through the
Host's policy-controlled `ctx.fs`, with relative paths.

## Invariants

- `id` is a single segment of `[A-Za-z0-9_-]{1,64}` and is also the storage key, so there is no path
  to traverse.
- A value key starts with a letter and continues with letters, digits, `_`, `.` or `-`; values are
  strings of at most 200 characters, at most 64 per set.
- An unreadable or wrong-version document is refused with a reason, never silently accepted as an
  empty set.
- The active set cannot be deleted; activation refuses unknown ids.
- The system font scan keeps the original rules: authoritative platform sources first, both macOS
  sources merged, failure-only fallbacks marked `approximate: true`, a hard timeout that kills the
  child, byte-bounded output decoded once, and a cache (seven days on success, five minutes on
  failure) that returns a stale value with `stale: true` while a rescan runs.
- Every failure is a readable `isError` result, not a thrown stack.

## Shape of a font set

```json
{
  "$schema": "agh-fontset@1",
  "id": "default",
  "name": "Default",
  "values": { "ui.family": "Inter", "mono.family": "JetBrains Mono" }
}
```

## Build and test

The package has no runtime dependencies: schemas are plain JSON objects tagged with the TypeBox kind
symbol and only Node built-ins are imported.

```sh
node --check index.mjs
agh plugins pack . /tmp/agh-plugin-wallpaper-engine-fonts.tgz
```

Self-check in an isolated Host home:

```sh
node <factory>/tools/sandbox-verify.mjs --self-check --candidate <this folder> --source <source snapshot>
```

## License

MIT. See `LICENSE`.

# Wallpaper Engine: Mascot & Avatar (AGH plugin)

Host half of the Wallpaper Engine "mascot & avatar" feature, converted from six
web-server routes into six AGH tools.

Upstream package: the mascot & avatar sub-package of the Wallpaper Engine desktop
shell, version 1.5.6 (MIT). The original package registered `prefix` routes on
the shell's web server:

| Former route | Now |
| --- | --- |
| `POST/GET/HEAD/DELETE <base>/mascot` | `wallpaper_engine_mascot_set` / `wallpaper_engine_mascot_info` |
| `POST/GET/HEAD/DELETE <base>/avatar/<side>` | `wallpaper_engine_avatar_set` / `wallpaper_engine_avatar_info` |
| `POST <base>/avatar-model?key=...`, `GET/HEAD <base>/avatar-model/<name>` | `wallpaper_engine_avatar_model_set` / `wallpaper_engine_avatar_model_info` |
| `POST <base>/avatar-model/claim?name=...` | `wallpaper_engine_avatar_model_set` (`action: "claim"`) |
| `POST <base>/avatar-model/gc` | `wallpaper_engine_avatar_model_set` (`action: "gc"`) |

AGH has no HTTP route surface, so no listener is shipped. The route behaviours
are kept as file operations instead:

- **one mascot, two avatar sides**: names are `mascot-<stamp>.<ext>`,
  `user-<stamp>.<ext>`, `ai-<stamp>.<ext>`; a side outside `{user, ai}` is
  refused before any directory is touched, so path traversal cannot occur.
- **MIME whitelist and cap**: `image/jpeg`, `image/png`, `image/webp`, at most
  8 MiB. An empty payload is refused. The lookup is an own-property check, so
  `constructor` / `__proto__` / `hasOwnProperty` are not MIME types; an
  explicitly declared but unsupported type is refused rather than sniffed.
- **atomic publish, then clean siblings**: bytes go to a same-directory
  temporary file and are renamed into place; only after that succeed are the
  family's older files (and stale `.tmp` files) removed. A failed write removes
  only its own half-written name, so the previous image survives.
- **serialized writes per family**: concurrent publishes of the same family
  cannot delete each other's fresh file; different sides do not block.
- **per-model avatars**: names must match `model-[0-9a-z]{4,32}\.(jpg|png|webp)`
  before they become a path; the key table (key -> file name) is the source of
  truth for `gc`, which is idempotent and keeps files younger than five minutes.
  A missing or corrupt table skips the sweep instead of treating every file as
  an orphan, and a corrupt table is never replaced by a one-key table.
- **claim**: refreshes a file's mtime so the GC protection window restarts
  before a saved table reuses it; a missing file is reported, not claimed.

## Storage

Images are stored under `${AGH_HOME}/wallpaper-engine` (`mascot/`, `avatars/`,
`avatar-model-refs.json`), or under `WALLPAPER_ENGINE_DATA_DIR` /
the plugin's `dataDir` option when set. The plugin package directory is never
written to.

## Tools

- `wallpaper_engine_mascot_info` / `wallpaper_engine_mascot_set`
- `wallpaper_engine_avatar_info` / `wallpaper_engine_avatar_set`
- `wallpaper_engine_avatar_model_info` / `wallpaper_engine_avatar_model_set`

Read tools accept `inline: true` to return the image bytes as base64 (images
are capped at 8 MiB). Write tools accept `path` or `base64` plus an optional
`mimeType`; the extension is inferred from the path when the MIME type is
omitted.

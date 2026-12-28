# Wallpaper Engine: Mascot & Avatar

Use this skill when the user asks about the Wallpaper Engine shell's custom
mascot image, the two session avatars, or a per-model assistant avatar.

## Tools

- `wallpaper_engine_mascot_info` / `wallpaper_engine_mascot_set` - exactly one
  mascot image: inspect it, import (`path` or `base64`), or clear it.
- `wallpaper_engine_avatar_info` / `wallpaper_engine_avatar_set` - exactly two
  sides, `user` and `ai`: inspect one or both, import, or clear one side.
- `wallpaper_engine_avatar_model_info` / `wallpaper_engine_avatar_model_set` -
  per-model files (`model-<stamp>.<ext>`) plus the saved key table: import for a
  `<provider>/<model>` key, view by name or key, `claim` before reuse, `unbind`
  a key, or `gc` unreferenced files.

## Rules

- Only `image/jpeg`, `image/png` and `image/webp` are accepted, at most 8 MiB
  per image. An empty image is refused: a zero byte avatar would silently break
  the UI, so report the refusal instead of storing it.
- A missing image is reported as missing (`mascot: null` or `404`-style error
  codes). Never substitute a placeholder, and never point the user at an
  unrelated file.
- Imports are atomic and keep the family invariant: after a successful import
  there is exactly one mascot, exactly one file per avatar side, and per-model
  files are untouched. A failed import leaves the previous image in place.
- `clear`, `unbind` and `gc` are destructive. State which files are affected
  before running them, and pass the returned `removed` list back to the user.
- `gc` only deletes `model-*` files the saved key table no longer references,
  and keeps files younger than five minutes because their reference may not be
  saved yet. If the key table is missing or unreadable, the sweep is skipped
  rather than guessed, and a corrupt table is never overwritten.
- A declared MIME type is the gate: `image/gif` or a property name such as
  `constructor` is refused. Magic bytes are consulted only when no MIME type was
  declared at all.
- File names returned by the tools are the authoritative references; a name is
  only valid if it matches the published shape, so never hand-build one.

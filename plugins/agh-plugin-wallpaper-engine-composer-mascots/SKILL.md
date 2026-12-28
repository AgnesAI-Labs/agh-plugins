# Wallpaper Engine: Composer Roof Mascots

Use this skill when the user asks about the roof mascots of the Wallpaper
Engine composer: which persona is active, how the stage is configured, what
animations an atlas contains, or where the atlas image lives.

## Tools

- `wallpaper_engine_mascot_state` - row survival signal plus the persisted
  configuration, the configuration file path, and whether the file or the
  built-in defaults are in effect. A corrupt file is reported as defaults with
  the parse error; it is not a failure.
- `wallpaper_engine_mascot_configure` - merge-write the configuration through
  the whitelist and return the stored result, the previous values and any
  ignored keys. `reset: true` restores the defaults.
- `wallpaper_engine_mascot_manifest` - schema version, default persona, the
  base atlas spec (6 columns x 9 rows, rows by state) and the seasonal atlas
  spec (6 x 17, rows by activity), plus all 12 persona entries and whether each
  base and seasonal PNG is installed.
- `wallpaper_engine_mascot_atlas` - one atlas PNG: absolute path, byte size,
  modification time and the frame spec to draw it with. `pack` picks the base
  or the seasonal sheet; `inline: true` adds the bytes as base64.

## Rules

- Exactly four modes exist: `peek-first` and `full`, at 48, 64 or 80 px. The
  horizontal position is clamped to 0.04-0.84 and rounded to three decimals.
- A persona is addressed by its catalog `harnessId` (two to 32 characters of
  `a-z`, `0-9` and `-`). Any other id is refused before a path is built, so
  never guess a file name or ask for an arbitrary path.
- A missing atlas is reported as missing. Do not stand in a placeholder image.
- The animated stage itself is a browser surface; this plugin carries the exact
  host-side data that surface consumes and does not render pixels.
- Report ignored configuration keys back to the user instead of silently
  pretending the value was stored.

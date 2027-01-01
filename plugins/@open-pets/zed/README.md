# OpenPets for Zed (AGH plugin)

Conversion of `@open-pets/zed` 5.0.0 (MIT) into an AGH community plugin. Upstream is a pure
Node.js library that manages the OpenPets MCP entry in Zed's global `settings.json`; the
desktop Control Center and CLI consumed it. This plugin exposes the same behaviour directly
as AGH tools plus a bundled setup skill.

## Tools

| tool | read-only | what it does |
| --- | --- | --- |
| `zed_mcp_status` | yes | classifies `context_servers.openpets` as missing / installed / disabled / needs-update / conflict / invalid / error and reports which operations are allowed |
| `zed_mcp_preview` | yes | builds the `context_servers.openpets` object for published, local or bundled mode without reading or writing a file |
| `zed_mcp_install` | no | installs a missing or outdated entry, or replaces a disabled, conflicting or remote one when `replace: true` |
| `zed_mcp_remove` | no | removes only `context_servers.openpets` |

Paths resolve the same way as upstream: `%APPDATA%\Zed\settings.json` on Windows,
`~/.config/zed/settings.json` on macOS, and
`$FLATPAK_XDG_CONFIG_HOME` → `$XDG_CONFIG_HOME` → `~/.config` + `/zed/settings.json` on
Linux/FreeBSD. Every tool also takes an explicit absolute `settingsPath`.

Entry shapes match upstream exactly:

- published: `npx -y @open-pets/mcp@<version> [--pet <id>]`
- local / bundled: `node <script> [--pet <id>]`, where the script path must resolve inside
  `node_modules/@open-pets/mcp/dist/index.js` or `packages/mcp/dist/index.js`

Pet ids are limited to `[a-z0-9][a-z0-9_-]{0,63}` and versions to strict semver, so arguments
cannot smuggle extra flags into the entry.

## Preservation and safety

- JSONC is parsed with a comment- and trailing-comma-aware scanner that keeps node offsets, so
  a targeted edit rewrites only the `context_servers.openpets` value. Comments, formatting,
  other context servers and unrelated settings survive.
- Reads reject relative paths, `..` segments, NUL bytes, symlinked parents or targets,
  non-regular files and files above 256 KiB, and files whose `context_servers` is not an object.
- Writes re-read the file and abort if the content or existence changed since planning, write a
  mode-600 temp file in the settings directory, take an exclusive hard-link backup of the
  existing file, `rename` the temp file into place, re-read the result, and delete the backup
  only when the published content matches the plan.

## Deliberate scope reduction

The upstream `zed-status.ts` also implements a multi-artifact write journal (claim, withdrawal
and cleanup paths), a sibling writer lock with stale-lock recovery, and crash recovery that
replays that journal on the next invocation. This port keeps the backup + atomic rename +
post-write verification path and the JSONC/status semantics, but does **not** implement the
journal, the lock or interrupted-write replay. Concurrent external writers are therefore
detected only by the pre-write and post-write content comparison. `lib/zed-core.mjs` and the
tool descriptions state this; nothing in the package claims the upstream journal exists.

## Skill

`skills/zed-mcp-setup/SKILL.md` is registered as `zed-mcp-setup` and walks through status,
preview, install/replace and remove, including how each status maps to the next operation.

## Layout

- `index.mjs` — AGH plugin (`main`), tool registration and skill registration.
- `lib/zed-core.mjs` — ported library: path resolution, entry builders, JSONC scanner and
  targeted edits, status classification, planning and the atomic writer.
- `lib/typebox.mjs` — zero-dependency TypeBox shape builders so every parameter node carries
  `Symbol.for("TypeBox.Kind")`; plain JSON Schema is rejected by the host as
  "schema could not be interpreted".
- `skills/zed-mcp-setup/SKILL.md` — bundled setup skill.

Upstream required `jsonc-parser`; this port replaces it with the self-contained scanner above so
the package has no runtime dependencies to install.

## License

MIT, same as upstream (`LICENSE`).

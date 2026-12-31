---
name: openpets-plugin-author
description: Author or repair an OpenPets v5 SDK4 plugin folder — manifest fields, permissions, network hosts, config schema, assets, panels, locales — using the openpets_plugin_validate and openpets_plugin_scaffold tools.
---

# Author an OpenPets plugin

OpenPets plugins are folders. One `openpets.plugin.json` manifest (manifestVersion 3, SDK protocol 4) plus a single bundled JavaScript entry that the desktop app loads. The desktop app validates again at install time, so this skill reproduces the author-time rules the CLI applies; passing here is necessary, not sufficient.

## Loop

1. Scaffold when the folder does not exist yet: `openpets_plugin_scaffold` with `name`, optional `template` (`blank`, `reminder`, `ambient`, `ai-chat`, `tamagotchi`, `calendar`), `id`, `dir`.
2. Edit `openpets.plugin.json` and `index.js` in place.
3. Validate: `openpets_plugin_validate` with `dir`. Use `profile: "marketplace"` before publishing.
4. Fix every reported issue by its manifest path (`$.permissions[2]`, `$.assets.icons.logo`, ...) and re-run until `ok` is true.
5. Pack for the marketplace: `openpets_plugin_pack` with `dir`. It validates with the marketplace profile first, so a red validation stops the pack.

## Manifest rules the validator enforces

- Top-level fields are exactly: `$schema`, `manifestVersion`, `id`, `name`, `description`, `version`, `runtime`, `icon`, `cardIcon`, `sdkVersion`, `minOpenPetsVersion`, `maxOpenPetsVersion`, `entry`, `permissions`, `network`, `auth`, `configSchema`, `assets`, `panels`. Any other key is an error.
- `manifestVersion` is 3 (1 and 2 are rejected); `runtime` is `"javascript"`; `sdkVersion` matches `4.x.y`; `minOpenPetsVersion` is a stable version of at least `5.0.0`.
- `id` is 3-64 lowercase reverse-DNS characters. `version` is canonical semver without leading zeros.
- `entry` is a clean relative `.js`/`.mjs` path with no leading `/`, no `..`, no backslashes, and the file must not contain runtime `import` statements — bundle multi-file plugins first.
- `permissions` must be a duplicate-free subset of the v3 list: pet:speak, pet:reaction, pet:move, schedule, storage, status, commands, network, pet:interact, pet:pin, pet:animate, pet:speak:dynamic, pet:drop, pets:read, pets:manage, audio, events, ui:toast, ui:panel, ui:delivery, ui:session, notify, bus, ai, secrets, voice:speak, voice:listen, auth, files, system:openExternal, system:metrics, clipboard, network:write, network:local.
- A network permission requires `network.hosts` and vice versa. Hosts are exact names with no wildcards, no duplicates, no cloud metadata endpoints. Local/private hosts need `network:local` and an explicit port such as `127.0.0.1:8765`.
- `auth` needs the `auth` permission, only the `google` and `spotify` providers, at most 32 unique scopes each; Google scopes are short names or `https://www.googleapis.com/auth/...` URLs.
- `configSchema` keys are simple identifiers; field types are text, textarea, number, boolean, select, time, multiSelect, list, date, sound. `presentation: "sprite-grid"` requires a select with options whose `previewSprite` names a declared sprite.
- `assets` groups are icons (png/webp/svg, ≤256 KiB, svg ≤64 KiB), images (png/webp/jpg/jpeg/gif, ≤1 MiB), svgs (≤256 KiB), sprites (webp only, with `path`, `frameWidth`, `frameHeight`, `frames`, `durationMs`; decoded size must equal `frameWidth * frames` by `frameHeight`) and sounds (ogg/mp3/wav, ≤1 MiB). Every declared file must exist as a regular file.
- `panels` are safe relative `.html` paths, at most 8, each ≤1 MiB.
- Any `$t:` key used anywhere in the manifest must resolve in `locales/en.json`; official `openpets.*` ids always need that file.

## Repair notes

- "Referenced file does not exist" means the manifest points at a path that is missing or is a symlink; copy the real asset into the folder.
- "Local/private network hosts require the network:local permission" and the port rule usually appear together; fix both.
- A large icon error names the limit in bytes; re-export the asset rather than deleting the entry.

Upstream docs: https://openpets.dev/sdk

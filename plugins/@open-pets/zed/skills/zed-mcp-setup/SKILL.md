---
name: zed-mcp-setup
description: Install, repair or remove the OpenPets MCP server entry in Zed's global settings.json with the zed_mcp_status, zed_mcp_preview, zed_mcp_install and zed_mcp_remove tools.
---

# OpenPets MCP in Zed

Zed starts MCP servers from `context_servers` in its global `settings.json`:

- macOS: `~/.config/zed/settings.json`
- Linux/FreeBSD: `$FLATPAK_XDG_CONFIG_HOME/zed/settings.json`, else `$XDG_CONFIG_HOME/zed/settings.json`, else `~/.config/zed/settings.json`
- Windows: `%APPDATA%\Zed\settings.json`

The tools resolve that path themselves. Pass `settingsPath` only when the file lives somewhere else, and always as an absolute path.

## 1. Check the current state

Call `zed_mcp_status`. It is read-only and returns one of:

| status | meaning | next step |
| --- | --- | --- |
| missing | no `context_servers.openpets` entry (the file may not exist yet) | `zed_mcp_install` |
| installed | the entry matches the requested version, pet and mode | nothing |
| needs-update | version, pet or command differ, or the entry asks for remote execution | `zed_mcp_install` |
| disabled | the entry is present with `"enabled": false` | `zed_mcp_install` with `replace: true` |
| conflict | the `openpets` key holds a context server OpenPets does not manage | `zed_mcp_install` with `replace: true` |
| invalid | the entry is malformed, the file is a symlink, is larger than 256 KiB or is not valid JSONC | fix the file first |

Pass the same `mcpVersion`, `petId` and `commandMode` you intend to install, otherwise the status is compared against different expectations than the write will use.

## 2. Preview the entry

`zed_mcp_preview` builds the `context_servers.openpets` object without touching any file:

- `commandMode: "published"` → `npx -y @open-pets/mcp@<mcpVersion> [--pet <petId>]`
- `commandMode: "local"` or `"bundled"` → `node <mcpEntryPath> [--pet <petId>]`, where the script path must end in `node_modules/@open-pets/mcp/dist/index.js` or `packages/mcp/dist/index.js`

Use it when the user only wants the snippet to paste, or to confirm the command line before a write.

## 3. Write

`zed_mcp_install` plans and applies the change in one call:

- `replace: false` (default) installs a missing or outdated entry and refuses disabled or conflicting ones.
- `replace: true` overwrites a disabled, conflicting or remote entry and re-enables it explicitly.

The write re-reads the file first, writes a mode-600 temp file in the settings directory, takes an exclusive hard-link backup of the existing file, renames the temp file into place, re-reads the result, and removes the backup only after the content matches. JSONC comments, trailing commas, other context servers and unrelated settings are preserved; only `context_servers.openpets` changes. If the file changed between the status read and the write, the tool returns an error asking for a fresh status instead of overwriting.

## 4. Remove

`zed_mcp_remove` deletes only `context_servers.openpets`. It refuses unmanaged (conflict) and malformed entries, and does nothing when the entry is absent.

## Failure handling

Errors come back as tool errors with the reason, for example an unsafe path, a symlink, an oversized file, invalid JSONC or an in-flight conflicting change. Do not retry a write blindly: run `zed_mcp_status` again, inspect the message, and only then repeat the operation. The OpenPets MCP server itself is started by Zed; these tools never launch or check it.

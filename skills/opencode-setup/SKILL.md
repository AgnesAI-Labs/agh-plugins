---
name: opencode-setup
description: Configure, inspect and remove the OpenPets entry in an OpenCode project or global config using the opencode_status, opencode_entry_preview, opencode_setup_preview, opencode_setup_apply and opencode_remove tools.
---

# OpenCode OpenPets setup

Use these tools when a user wants OpenPets available inside the OpenCode editor,
or wants to know whether OpenPets is already wired into an OpenCode config.

## Scope

- `scope: "project"` works on one project directory and needs an absolute
  `projectDir`. Candidate config files are `opencode.json`, `opencode.jsonc`,
  `.opencode/opencode.json` and `.opencode/opencode.jsonc`; a new file is created
  at `.opencode/opencode.jsonc`. The instruction file is `.opencode/openpets.md`.
- `scope: "global"` works on the global config directory: `$OPENCODE_CONFIG_DIR`,
  else `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`. Candidate config
  files are `config.json`, `opencode.json` and `opencode.jsonc`; a new file is
  created at `opencode.jsonc`. Precedence is `opencode.jsonc` over
  `opencode.json` over `config.json`, and managed entries found in a
  lower-precedence file are cleaned up into the effective one. The instruction
  file is `openpets.md` in that directory.

## Order of use

1. `opencode_status` — read the current state. Each of the MCP, instruction and
   plugin checks reports `installed`, `not_installed`, `needs_update`, `custom` or
   `conflict`. Stop and report when a check is `custom` or `conflict`: the user owns
   that entry and setup will refuse to overwrite it.
2. `opencode_entry_preview` — optional. Shows the exact MCP entry and plugin entry
   that would be written, plus the managed instruction block.
3. `opencode_setup_preview` — returns the full JSONC text and instruction file text
   that setup would write next to the current statuses. Nothing is written, so show
   this before any write when the user wants to review.
4. `opencode_setup_apply` — writes the config file and the instruction file.
5. `opencode_remove` — removes only entries recognized as OpenPets-managed.

## Arguments

- `petId` — optional pet id, lowercase letters, digits, `-`, `_`, at most 64
  characters. It is passed to the MCP server as `--pet`.
- `cliVersion` — the published `@open-pets/cli` version used by the `npx` command,
  for example `5.0.0`. Required for a meaningful published entry.
- `commandMode` — `published` (default) writes
  `npx -y @open-pets/cli@<cliVersion> mcp [--pet <id>]`; `local` and `bundled`
  write `node <cliEntryPath> mcp [--pet <id>]` and require an absolute `cliEntryPath`.
- `excludeReactions` — reaction names the OpenCode plugin should not emit.

## What gets written

- `mcp.openpets` — `{ type: "local", command: [...], enabled: true }`.
- `instructions[]` — `.opencode/openpets.md` (project) or the absolute global
  instruction path.
- `plugin[]` — `@open-pets/opencode@<cliVersion>` or
  `["@open-pets/opencode@<cliVersion>", { pet, excludeReactions }]`.
- The instruction file gains one managed block delimited by
  `<!-- OPENPETS:START -->` and `<!-- OPENPETS:END -->`. Re-running setup replaces
  that block and keeps everything around it.

## Safety rules

- Existing files are backed up next to the target as
  `<file>.openpets-backup-<stamp>.json` before the atomic replace; writes use mode
  `0600` and created directories `0700`.
- Symbolic links, non-regular files, multiple OpenPets config files, and paths that
  escape the project root are refused with a readable message and nothing is written.
- Comments, key order and unrelated keys in the JSONC file are preserved because
  only the `mcp`, `instructions` and `plugin` top-level keys are rewritten.
- Never claim an edit happened: report the `written` paths and `backups` returned by
  the tool. A failed call returns `isError` with a `code` and `message`.

## Boundaries

The OpenCode V2 event subscription, tool hooks and `@open-pets/client` IPC pet
runtime belong to the OpenCode host. This plugin configures OpenCode; it does not
run the pet inside OpenCode and does not register `openpets_say`, `openpets_react`
or `openpets_status`, which the OpenPets MCP server provides after OpenCode starts
with the written config.

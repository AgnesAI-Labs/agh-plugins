---
name: openclaw-companion-setup
description: Inspect the OpenPets plugin of an OpenClaw gateway and plan the exact install, update, enable or remove commands.
---

# OpenPets companion setup on OpenClaw

The OpenPets companion is shipped to OpenClaw as the `@open-pets/openclaw` package and is owned by the
`openpets` plugin id. This skill keeps the upstream management contract: the same command shapes, the same
setup states, and the same postcondition rules.

## Tools

| Tool | Use it for |
| --- | --- |
| `openclaw_plugin_discover` | Run the read-only OpenClaw discovery commands and classify the plugin from their output. |
| `openclaw_plugin_status` | Classify snapshots that were collected elsewhere. |
| `openclaw_setup_plan` | Get the ordered preflight and mutation commands for a target version. |
| `openclaw_cli_command` | Show the exact argument vector of one single action. |

## Procedure

1. Read the state. Prefer `openclaw_plugin_discover` (it runs `openclaw --version`, `openclaw plugins list
   --json` and `openclaw plugins inspect openpets --json`); pass the three snapshots to
   `openclaw_plugin_status` when the user already has them.
2. Stop on a blocking state:
   - `unavailable` — the OpenClaw CLI is missing or did not answer.
   - `unsupported-host` — OpenClaw is older than 2026.7.1, or the host cannot manage plugins.
   - `management-disabled` — OpenClaw runs in Nix mode; its plugin files are managed externally.
   - `conflict` — the `openpets` id is owned by a path, archive, git, ClawHub or otherwise untracked source.
     Never overwrite such an installation; ask the user to remove it first.
   - `indeterminate` — `plugins inspect` returned nothing structured and the list did not prove absence.
3. Plan. `openclaw_setup_plan` with the exact `targetVersion` (for example `5.0.0`) and mutation
   `configure`, `update` or `remove`. The plan always starts with the three preflight commands, then the
   mutation commands, in execution order.
4. Run the commands exactly as printed. `install` uses `npm:@open-pets/openclaw@<version>`; `update` takes
   the bare `@open-pets/openclaw@<version>` spec; `remove` uses `plugins uninstall openpets --force`.
5. Verify with a fresh reading. `plugins list` and `plugins inspect` describe persisted inventory and
   manifest metadata only, so a running gateway still needs its own reload before the companion reacts.

## Boundaries

- The activity reactions (`react`/`say` to the OpenPets desktop companion) travel over the OpenPets local
  IPC channel and arrive from OpenClaw gateway lifecycle events (`model_call_started`, `before_tool_call`).
  Neither the gateway events nor the companion client ship with this package, so these tools never claim a
  reaction was delivered.
- Never claim an installation is active because the list shows it enabled; only the gateway's own reload and
  inspection prove that.

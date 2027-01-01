# OpenPets for OpenClaw (AGH plugin)

Converted from `@open-pets/openclaw` 5.0.0 (MIT). The upstream package is a native OpenClaw plugin: it
registers `model_call_started` and `before_tool_call` gateway hooks and reacts through the OpenPets desktop
companion, and it ships the management contract that the OpenPets Control Center and CLI use to install,
inspect and repair that plugin.

## What this AGH plugin provides

| Tool | Kind | Purpose |
| --- | --- | --- |
| `openclaw_plugin_discover` | read-only, open world | Runs `openclaw --version`, `openclaw plugins list --json` and `openclaw plugins inspect openpets --json`, then classifies the result. A missing CLI is a status, not an error. |
| `openclaw_plugin_status` | read-only, local | Classifies already-collected snapshots into the nine upstream setup states and lists the next actions for a target version. |
| `openclaw_setup_plan` | read-only, local | Prints the ordered preflight and mutation commands for `configure`, `update` or `remove`. |
| `openclaw_cli_command` | read-only, local | Shows the exact command and argument vector of one action. |

A bundled skill, `openclaw-companion-setup`, documents the procedure and the blocking states.

## Setup states

`unavailable`, `unsupported-host`, `management-disabled` (Nix mode), `not-installed`,
`installed-disabled`, `installed-enabled`, `invalid`, `conflict`, `indeterminate`.

Only `not-installed`, `installed-disabled` and `installed-enabled` allow a mutation plan. A `conflict` means
the `openpets` plugin id is owned by a path, archive, git or ClawHub source that this package does not track,
and must be resolved by the user before anything is installed.

## Command shapes

```
openclaw --version
openclaw plugins list --json
openclaw plugins inspect openpets --json
openclaw plugins install npm:@open-pets/openclaw@<version>
openclaw plugins update @open-pets/openclaw@<version>
openclaw plugins enable openpets
openclaw plugins uninstall openpets --force
```

## What is intentionally not ported

- **Gateway hooks.** `model_call_started` and `before_tool_call` are OpenClaw gateway lifecycle events. An
  AGH host does not deliver them, so no hook is registered and no activity is invented.
- **Companion reactions.** `@open-pets/client` (local IPC) and `@open-pets/agent-events` (curated speech)
  are not part of this package. Until those ship, the tools never report a reaction as delivered.
- **Cold inventory is not liveness.** `plugins list` and `plugins inspect` describe persisted inventory and
  manifest metadata; a running gateway still needs its own reload.

## Example

```text
openclaw_setup_plan  { version: "2026.7.1", pluginsList: "{\"plugins\":[]}", inspectMissing: true,
                       targetVersion: "5.0.0", mutation: "configure" }
```

returns the three preflight rows followed by
`openclaw plugins install npm:@open-pets/openclaw@5.0.0` and `openclaw plugins enable openpets`.

## License

MIT, as upstream.

---
name: remote-ssh-hosts
description: Manage a remote SSH machine from AGH — save the record, discover ~/.ssh/config hosts, test the connection, trust the host key on first use, start or restart the remote AGH web instance, tunnel it to loopback, install its core, and push local plugins and skills.
---

# Remote SSH hosts

Use this skill when the person asks to add, inspect or reach a machine over SSH from the
local AGH host, to bring a remote AGH web instance up, to upgrade it, or to push local
plugins and skills to it. All work happens through the `remote_*` tools.

## Sequence

1. `remote_machines_list` — saved machines plus the unsaved `Host` entries that
   `~/.ssh/config` would resolve. Start here so an existing record is reused.
2. `remote_machine_save` — create or update a record with `name`, `host`, optional `port`
   (default 22), `user`, `remotePort` (remote AGH web port, default 3080), `identityFile`,
   `profileName` and `color`. `password` is optional and used only when `sshpass` exists;
   omit it for key or agent authentication.
3. `remote_host_trust` — read the host keys with `ssh-keyscan`, print every key type with its
   SHA256 fingerprint, and append them to the plugin `known_hosts`. Pass
   `expectedFingerprint` when the person knows the value; a mismatch refuses every key.
4. `remote_machine_test` — `uname -srm` over SSH, the remote `agh` path and the elapsed time,
   with cause-specific failures.
5. `remote_core_list` — remote platform, installed `agh`, available `npm`/`pnpm` and the
   install command template. `remote_core_install` then installs or upgrades the core through
   the remote package manager (or an explicit `command`, with a reinstall flag), and reports
   the version the machine reports afterwards.
6. `remote_machine_connect` — starts the remote instance when its port is not listening,
   waits for readiness, opens the loopback tunnel and returns `http://127.0.0.1:<local>`.
   `remote_machine_restart` stops and starts the instance again; `remote_tunnel_start` and
   `remote_tunnel_stop` handle the tunnel alone.
7. `remote_instance_probe` — read-only verdict `ready`, `instance-down`, `agh-missing` or
   `unreachable`.
8. `remote_sync_preview` — local skills (directories with `SKILL.md`) and plugin packages
   (`package.json` with `agnes.plugins`) under the configured roots. `remote_sync_apply`
   pushes the selected names: skills are tarred into the remote skills directory, plugin
   packages are packed with `agh plugins pack` and installed with `agh plugins add --yes`,
   and each item reports its own outcome.
9. `remote_machine_disconnect` — stops the tunnel and, unless `stopRemote` is false, the
   remote instance. `remote_machine_remove` is destructive and deletes the record; ask first.
10. `remote_settings` — the enabled switch, connect timeout, readiness polls and install
    timeout.

## Rules

- Never invent a host, user, port, version, fingerprint or install command. Values come from
  the person, from `~/.ssh/config` or from `remote_core_list`.
- Treat an unknown or changed host key as a stop condition; report the fingerprint instead
  of weakening `StrictHostKeyChecking`.
- Keep tunnels loopback-only (`127.0.0.1`); do not expose a remote port on a public address.
- Report tool errors verbatim; they contain the real ssh diagnostic and the log path.
- `remote_sync_apply` and `remote_core_install` change the remote machine; confirm the
  selected names and version with the person first.

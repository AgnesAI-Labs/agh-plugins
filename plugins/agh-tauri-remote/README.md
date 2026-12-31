# agh-tauri-remote

SSH remote-host management for AGH. This is the AGH community port of the desktop
`builtin-plugin-remote` package. Upstream shipped two settings tabs (machines and sync), an
HTTP route surface and an `ssh2` session service; AGH exposes host capabilities as tools and
skills, so every user-facing workflow of those tabs is re-published as a tool.

## Machines

| tool | read-only | what it does |
| --- | --- | --- |
| `remote_machines_list` | yes | saved machines with host, ssh port, user, remote AGH web port and tunnel state, plus unsaved `Host` entries from `~/.ssh/config` |
| `remote_machine_save` | no | create or update a machine; password goes to a separate 0600 secrets file |
| `remote_machine_remove` | no, destructive | delete the record, stop its tunnel, drop its saved password |
| `remote_host_trust` | no | trust on first use: `ssh-keyscan`, SHA256 fingerprints, plugin `known_hosts` and a `host-keys.json` record |
| `remote_machine_test` | yes | `uname -srm` over ssh plus the remote `agh` path and an elapsed time |
| `remote_instance_probe` | yes | remote `agh` binary, version and whether the expected port listens |

## Connect, tunnel and restart

| tool | what it does |
| --- | --- |
| `remote_machine_connect` | starts the remote AGH web instance when its port is not listening (`agh web --port <port> [--profile <name>]`, log and pid file under remote `~/.agh`, or the machine `startCommand`), waits for readiness, then opens the loopback tunnel and returns `http://127.0.0.1:<local>` |
| `remote_tunnel_start` | `ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remotePort>` with `ExitOnForwardFailure`, probes the port before reporting ready |
| `remote_tunnel_stop` | SIGTERM then SIGKILL of the recorded ssh process |
| `remote_machine_disconnect` | stops the tunnel and, unless `stopRemote` is false, stops the remote instance through its pid file or the port owner |
| `remote_machine_restart` | stops and starts the remote instance and waits for readiness |
| `remote_settings` | enables or disables the feature and tunes connect timeout, readiness polls and the install timeout |

## Core versions

| tool | read-only | what it does |
| --- | --- | --- |
| `remote_core_list` | yes | remote platform, `agh` path and version, available `npm`/`pnpm`, `~/.agh` entries and the install command template |
| `remote_core_install` | no | installs or upgrades the remote core through the remote `npm` or `pnpm` global installer, with a reinstall flag or an explicit `command`; reports the exit status, output tail and the version the remote reports afterwards |

## Sync tab

| tool | read-only | what it does |
| --- | --- | --- |
| `remote_sync_preview` | yes | lists the local skills (directories with `SKILL.md`) and plugin packages (`package.json` with `agnes.plugins`) under the configured roots |
| `remote_sync_apply` | no | packs each selected skill with `tar` and extracts it into the remote skills directory (`~/.agh/skills` by default); packs each plugin with `agh plugins pack` and installs it with `agh plugins add --yes`; returns one line per item with its real outcome and can restart the remote instance afterwards |

## Skill

`remote-ssh-hosts` documents the order machines are saved, trusted, tested, connected,
tunnelled, upgraded and synced, and the rule that an unknown host key stops the workflow
instead of relaxing host key checking.

## State

Default directory: `$AGH_TAURI_REMOTE_HOME`, else `$AGH_HOME/agh-tauri-remote`, else
`~/.agh/agh-tauri-remote`. Every tool accepts `stateDir` to use another directory.

- `state.json` — machines, tunnels and settings, written atomically at 0600
- `secrets.json` — saved passwords, 0600, never printed
- `known_hosts` — host keys trusted by this plugin
- `host-keys.json` — host, port, key type, SHA256 fingerprint, trust time
- `logs/<machine>-<port>.log` — ssh output of a local tunnel

## Behaviour kept from the upstream package

Machine records with ssh port, user, remote web port, profile name and identity override;
`~/.ssh/config` parsing with `Host` patterns, `HostName`, `User`, `Port`, `IdentityFile`,
`ProxyJump` and recursive `Include`; trust on first use with SHA256 fingerprints; remote web
auto-start with health polling and a readable log tail on failure; restart; loopback-only
tunnels; core discovery and install with real command output; plugin and skill push with
per-item outcomes; an enabled switch and timeouts; readable error text for every failure.

## Behaviour not carried over

- The desktop HTTP surface (`/api/tauri/remote/*`) and its React tab shell. AGH has no route
  or settings-page surface for a community plugin, so the same operations are tools.
- `ssh2`-based password and passphrase authentication and its keepalive/reconnect loop. This
  port drives the system OpenSSH client, so authentication comes from the agent, a key or
  `sshpass` when that helper is installed; a tunnel or remote instance is not re-established
  automatically after a network drop.
- Upstream's GitHub release lookup for candidate core versions, and its copies of host
  credentials into the remote machine. `remote_core_list` reports the remote state and the
  package manager install command instead, and no credential is ever copied.

## Licence

MIT, matching the upstream package manifest. See `LICENSE`.

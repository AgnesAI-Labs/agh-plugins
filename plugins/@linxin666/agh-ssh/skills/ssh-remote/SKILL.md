# SSH remote operations

Use this skill when a task must run commands, move files, or reach a service on another machine
over SSH. Everything runs through the local OpenSSH client (`ssh`, `scp`), so the remote host is a
real external system: report its real output, never a guess.

## Find a host first

1. Call `ssh_list` (optionally with `query`) to get aliases, users, ports, auth kind and tags.
2. Never invent an alias. If `ssh_list` returns no hosts, tell the user which registry file to fill
   in the registry file (`~/.config/agh-ssh/hosts.json` by default) or that the OpenSSH client configuration has no usable `Host` block.

Hosts are read from two places, and registry entries win when an alias exists in both:

- the registry at `$XDG_CONFIG_HOME/agh-ssh/hosts.json`, defaulting to `~/.config/agh-ssh/hosts.json`
  (override with the `AGH_SSH_CONFIG` environment variable)
- the OpenSSH client configuration (`~/.ssh/config`), wildcard blocks excluded

Registry shape:

```json
{
  "hosts": [
    {
      "alias": "web1",
      "host": "10.0.0.11",
      "port": 22,
      "user": "deploy",
      "auth": "key",
      "identityFile": "~/.ssh/id_ed25519",
      "proxyJump": ["bastion"],
      "forwardAgent": false,
      "environment": "prod",
      "tags": ["web"],
      "description": "public web node"
    }
  ]
}
```

## Choose the narrowest tool

- `ssh_ls` — list a remote directory before deciding what to read, upload or download.
- `ssh_exec` — one remote command. Prefer combining independent read-only queries into a single
  command instead of several round trips. Non-zero exit codes are normal results, not plugin errors.
- `ssh_upload` / `ssh_download` — single-file transfer. Missing parent directories are created on
  the receiving side, the remote path must be absolute, and a leading `-` is refused. Directory
  transfer is not supported.
- `ssh_test` — check reachability and authentication without running a workload.
- `ssh_keys` — list public keys available on this machine.
- `ssh_tunnel` — local port forward, including password hosts through the askpass helper. Start it,
  use `127.0.0.1:<localPort>` from this machine, then stop it or clean up with `stop-all`.
- `ssh_cluster` — the same command across hosts. Always pass `aliases`, `environment`, or `tags`;
  the tool refuses an unlimited fan-out.

## Limits to state honestly

- Authentication is a key, the SSH agent, or a password host whose secret is exported in
  `AGH_SSH_PASSWORD` (or its `passwordEnv` variable). The askpass helper keeps the secret out of
  argv; a missing variable fails with a readable error instead of a prompt.
- Connections are non-interactive (batch mode for key and agent hosts, askpass for password hosts) and host keys must already be in `known_hosts`;
  an unknown or changed key is reported for out-of-band verification instead of being trusted.
- A missing `ssh`/`scp` binary, a bad key, an unreachable port, or a host-key mismatch surfaces as
  error text. Read it and report it; do not retry blindly.
- Long output is tail-truncated for the model. Ask for narrower output (`tail`, `grep`, counts)
  instead of re-running a command that produced megabytes.

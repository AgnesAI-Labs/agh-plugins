---
name: ssh-operations
description: Operate remote Linux hosts over SSH: choose a configured host, run commands, move files, open loopback tunnels, and roll one command across a host group.
---

# SSH remote operations

Use this skill when the task names a remote server, SSH host, bastion, tunnel, remote deployment, remote logs, or a group of machines. Local files and local commands belong to the local file and shell tools; the `ssh_*` tools only touch the remote side (except for the local end of an upload or download).

## Host inventory

1. Run `ssh_list` first. It merges the OpenSSH client config (`~/.ssh/config`, including `Include`) with the optional host file `agh-ssh.json`.
2. Pick an alias rather than an address. The alias is the key every other tool accepts.
3. `auth` tells you how the connection authenticates:
   - `agent` uses the running SSH agent.
   - `key` reads the configured private key path.
   - `password` reads the password from the named environment variable on the AGH host.
4. If `keyReady` is false, the referenced key or agent endpoint is not available. Report that and ask the operator to fix the environment; never paste a private key or password into a tool call.

## Running commands

- Prefer one command that gathers several independent facts (`uname -a; df -h; systemctl --failed`) over many round trips.
- Quote values that came from a user or a remote file. The command string is interpreted by the remote shell.
- Read-only inspection is safe to retry. A command that changes state (restart, deploy, delete) must be checked before running; say what it will change.
- The connection is pooled per host and reconnects up to three times. A reconnect can replay a command that was interrupted, so long-running non-idempotent work should be guarded by the task itself.
- `timeoutMs` bounds only the remote command after the connection is ready; the connect ceiling is the plugin setting.
- Output above the inline budget is tail-truncated. The full capture is written to a private overflow file and its path is returned. Read that file locally when the beginning of the output matters.

## Files

- `ssh_upload` copies one local file to a remote absolute path and creates parent directories.
- `ssh_download` copies one remote file to a local absolute path; directories are not supported.
- Confirm the destination before overwriting anything. A transfer consumes real remote disk and bandwidth.

## Tunnels

- `ssh_tunnel start` listens on `127.0.0.1` only, then forwards to `remoteHost:remotePort` from the remote host's point of view. The default remote host is the SSH server itself.
- Use `list` to find the assigned local port, `stop` with the tunnel id, or `stop-all` for one alias.
- A tunnel disappears when its SSH connection drops. Start it again instead of assuming the port still works.

## Groups

`ssh_cluster` needs at least one selector: `aliases`, `environment`, or `tags` (all listed tags must match). It runs the same command with a bounded worker pool and reports each host separately. Check the selector result count before running a destructive command; `no hosts matched` is safer than guessing.

## Reporting

- Say which alias produced which result and keep stdout and stderr distinct.
- Report timeouts, refused authentication, unknown hosts and truncated output plainly. Do not present a failed transfer or command as success.
- Remote output can contain secrets from the remote environment; summarize instead of repeating credentials.

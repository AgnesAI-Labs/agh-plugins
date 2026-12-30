# SSH remote operations for AGH

Remote Linux operations over SSH, exposed as six agent tools and one skill. The plugin reuses a persistent connection per host, imports the OpenSSH client config, and keeps credentials out of its own data file.

## Tools

| Tool | Purpose |
| --- | --- |
| `ssh_list` | List aliases with address, port, user, authentication kind, jump/proxy presence, agent forwarding, environment and tags |
| `ssh_exec` | Run a shell command on one remote host with a timeout and tail-truncated output |
| `ssh_upload` | Copy one local file to a remote path over SFTP |
| `ssh_download` | Copy one remote file to a local path over SFTP |
| `ssh_tunnel` | Start, list and stop loopback port-forward tunnels |
| `ssh_cluster` | Run one command across hosts selected by aliases, environment or tags |

## Host inventory

Hosts come from two places and the host file wins on an alias collision:

1. `~/.ssh/config` (or `$AGH_SSH_CONFIG`). `Host`, `HostName`, `User`, `Port`, `IdentityFile`, `IdentityAgent`, `ProxyJump`, `ProxyCommand`, `ForwardAgent` and `Include` are read. Wildcard aliases and `Match` blocks are skipped.
2. `$AGH_HOME/agh-ssh.json` (or `$AGH_SSH_HOSTS_FILE`), shaped like:

```json
{
  "version": 1,
  "hosts": [
    {
      "alias": "staging",
      "host": "10.0.0.12",
      "port": 22,
      "user": "deploy",
      "auth": "key",
      "keyPath": "~/.ssh/id_ed25519",
      "passphraseEnv": "STAGING_KEY_PASSPHRASE",
      "proxyJump": ["bastion"],
      "forwardAgent": false,
      "environment": "staging",
      "tags": ["web"],
      "description": "staging web node"
    }
  ]
}
```

Authentication modes:

- `key`: `keyPath` is read at connect time; an optional `passphraseEnv` names the environment variable holding the passphrase.
- `password`: `passwordEnv` names the environment variable holding the password. The password itself is never stored by the plugin.
- `agent`: the agent endpoint is `agentPath`, then `$SSH_AUTH_SOCK`, then the native OpenSSH named pipe on Windows.

`forwardAgent: true` requests `auth-agent-req@openssh.com`; enable it only for hosts that should be able to authenticate as this machine.

## Security notes

- Passwords, passphrases and private keys stay in the environment or the filesystem the operator already controls. The host file stores only paths and variable names and should be mode `0600`.
- `ssh_exec` and `ssh_cluster` run with the remote account's privileges and their output is not masked. Treat output as potentially sensitive.
- `ssh_upload` and `ssh_download` read and write local paths with host-process privileges.
- Tunnels listen on `127.0.0.1` only.
- `ssh_exec`, `ssh_cluster`, transfers and tunnels are marked destructive and require approval. `ssh_list` is read-only and local.

## Differences from the upstream web panel

The upstream package also ships a browser panel, HTTP routes, a WebSocket terminal, remote-project aggregation and a client-side sidebar integration. Those surfaces belong to that host's web UI and are not part of this conversion. This package keeps the agent-facing host inventory, pooled execution, transfer, tunnel and cluster capabilities, and adds a skill that explains safe use.

## Configuration

The plugin accepts `connectTimeoutMs` (default 30000, allowed 1000-600000), the shared ceiling for TCP connect, key exchange and authentication. The `timeoutMs` argument of `ssh_exec` and `ssh_cluster` only bounds the remote command after the connection is ready.

## License

Apache-2.0. See `LICENSE`.

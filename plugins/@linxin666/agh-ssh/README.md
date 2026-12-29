# @linxin666/agh-ssh

Remote SSH operations for Agnes Harness. The plugin keeps a small host registry, imports hosts
from the local OpenSSH client configuration, and registers agent tools that run through the system
`ssh` / `scp` binaries.

## Tools

| Tool | Purpose |
| --- | --- |
| `ssh_list` | List configured hosts (read-only) and fuzzy-match by alias, host, description, environment or tags. |
| `ssh_hosts` | Add, update, remove or import a registry host, or list them (approval required; proxy settings excluded). |
| `ssh_secret` | Store, remove or list encrypted secrets (approval required; values are never echoed). |
| `ssh_ls` | List a remote directory in long format (read-only). |
| `ssh_test` | Check reachability and authentication without running a command (read-only). |
| `ssh_keys` | List public keys usable on this machine plus declared identity files (read-only). |
| `ssh_exec` | Run one shell command on a remote host by alias. |
| `ssh_upload` | Copy one local file to a remote host. |
| `ssh_download` | Copy one remote file to this machine. |
| `ssh_tunnel` | Start / list / stop local port-forward tunnels (key, agent or askpass password hosts). |
| `ssh_cluster` | Run one command across hosts selected by alias, environment or tags. |

A bundled Skill named `ssh-remote` documents host selection, the registry format and the practical
limits (key or agent authentication only, non-interactive client, tail-truncated output).

## Host registry

Default location: `$XDG_CONFIG_HOME/agh-ssh/hosts.json` (`~/.config/agh-ssh/hosts.json` when XDG_CONFIG_HOME is unset); override with `AGH_SSH_CONFIG`. The plugin never reads or writes the harness home directory.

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
      "environment": "prod",
      "tags": ["web"]
    }
  ]
}
```

Hosts can be added, updated, removed or imported from the OpenSSH configuration with `ssh_hosts`, which asks for approval on every call, writes atomically at 0600 in a 0700 directory, and deliberately refuses `proxyCommand` and `proxyJump`: those stay a user decision made in the registry file. Host configuration is otherwise user-only, as in the source: the agent may list hosts, but adding, editing or deleting a host — and in particular setting `proxyCommand` or `proxyJump` — is a human decision made by editing the registry file or the OpenSSH configuration. The registry is validated on read: aliases and host names starting with `-` are rejected, and a password host stores only the name of its environment variable in `passwordEnv`, never the secret.

`~/.ssh/config` is read as well (wildcard `Host` blocks are skipped); an entry in the JSON registry
shadows an `ssh/config` entry with the same alias. When a host comes from `~/.ssh/config`, the
client resolves it itself, so `ProxyCommand`, `Include` and agent settings keep working.

## Authentication

Use a key (`auth: "key"` plus `identityFile`, or the OpenSSH config) or an agent (`auth: "agent"`,
with `forwardAgent` if the remote hop needs it). Host keys are always checked against `known_hosts`
(`StrictHostKeyChecking=yes`), so an unknown or changed key is reported instead of trusted. A passphrase-protected key is supported by setting `passphraseEnv` (or by pointing `secretRef` at a stored secret) to the variable holding its passphrase; that path runs with `BatchMode=no` and one password prompt so the askpass helper can supply it. Password hosts are supported through a private
0600 askpass helper: set `"auth": "password"` and export the secret in `AGH_SSH_PASSWORD` (or the
variable named by the host's `passwordEnv`). The secret reaches the client through that child
environment only, never through argv, and a missing variable is reported as a readable error.

## Secret store

`ssh_secret` keeps passwords and key passphrases in `$XDG_CONFIG_HOME/agh-ssh/secrets.json`,
encrypted with AES-256-GCM under a 32-byte master key. The master key is either the base64
`AGH_SSH_MASTER_KEY` variable or a one-time generated `master.key` file with mode 0600; the
secrets file itself is 0600 inside a 0700 directory and never contains plaintext. A host points at
a stored value with `secretRef`; the plaintext is decrypted only to feed the askpass helper of a
child process. `AGH_SSH_SECRETS` overrides the store path.

## Configuration

The host renders a settings form from the plugin's `configSchema`:

| Key | Type | Default | Effect |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | Registers the tools and the skill. Set it to `false` to switch the plugin off without uninstalling it. |
| `connectTimeoutMs` | integer, 1000–600000 | `15000` | Connection and authentication ceiling for `ssh` and `scp`. |

`AGH_SSH_CONNECT_TIMEOUT_MS` is still honoured when no configuration value is provided. Only keys that the plugin actually reads are declared, so the rendered form has no inert controls.

## Requirements

- Node.js 24 or newer, and an `sshd`-reachable host.
- The OpenSSH client (`ssh`, `scp`) on the machine running Agnes Harness. Override the binary
  paths with `AGH_SSH_BIN` / `AGH_SCP_BIN` and the connect ceiling with `AGH_SSH_CONNECT_TIMEOUT_MS`.

## No browser panel

This package deliberately does not ship a client panel. The source's workbench needs a plugin-hosted
HTTP API and a WebSocket upgrade to feed a page (host inventory, terminal I/O, transfer progress),
and this host exposes no route or upgrade surface to a plugin; a query service or context hook,
which would have been the in-process substitute, is refused for a non-builtin package here. Rather
than mount a card that cannot show real data, the package advertises only what it actually
implements: the tools, the skill, the host registry, the encrypted secret store and the tests.

## Notes on scope

The source's xterm.js web terminal, SFTP browser with streamed progress, the seven-tab workbench
and the remote-project session mirroring are not ported: they need a plugin-hosted HTTP/WebSocket
surface that this host does not provide. Remote work runs through the eleven tools and the local
OpenSSH client.

## Locales

`locale/en.json` and `locale/zh.json` ship with the package and are exported as
`./locale/en.json` and `./locale/zh.json` for hosts that load plugin locale catalogues.

## Tests

`npm test` runs `node --test test/plugin.test.mjs` (16 cases), which asserts the registered
eleven-tool surface and the skill, the TypeBox/meta contract of every tool, the `enabled: false`
kill switch, that the read-only set is exactly `ssh_keys`, `ssh_list`, `ssh_ls` and `ssh_test`,
POSIX quoting of paths (including a real `sh -c` round trip for `$(...)`), tail truncation,
option-injection rejection in the registry and in transfers, the alias/wildcard/Match handling of
the OpenSSH configuration import, approval-gated host administration, tunnel refusal without a
secret, and the AES-256-GCM secret store with `secretRef` resolution.

## License

Apache-2.0.

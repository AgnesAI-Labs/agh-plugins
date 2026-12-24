# BrowserSkill for AGH

AGH plugin that bundles the [BrowserSkill](https://github.com/Tencent/BrowserSkill) `browser-skill`
agent skill and pairs it with on-demand `bsk` CLI setup guidance.

It registers the canonical browser-automation skill through the AGH skill registry, heals `PATH` for
`~/.local/bin` (or a configured `bskPath`), and prepends concise setup or upgrade steps to the skill
when `bsk` is missing or older than this bundle. Browser execution itself uses the same `bsk` CLI,
local daemon, and browser extension as every other BrowserSkill client.

## Install

```sh
agh plugins add <package.tgz> --yes
agh skills list
```

The plugin registers no tools: browser commands run through the host's shell tool, so the skill is
all the agent needs. Loading the plugin never requires the `bsk` CLI to be installed — when it is
missing, the skill opens with a first-time setup section instead.

## What it registers

| Surface | Name | Notes |
| --- | --- | --- |
| skill | `browser-skill` | Browser automation workflow; body read from `skill/SKILL.md` |

The `PATH` change appends `$BSK_INSTALL_DIR` (default `~/.local/bin`) and, for a configured
`bskPath`, prepends its directory so shell invocations of `bsk` resolve consistently. Disposing the
plugin restores the exact previous `PATH`.

## Configuration

| Option | Default | Description |
| --- | --- | --- |
| `bskPath` | `"bsk"` | Path to the `bsk` executable or its directory. The default resolves `bsk` from `PATH`, then `~/.local/bin`. |

The expected `bsk` version equals this package's version. When the installed CLI is older, the skill
opens with an update section pointing at `bsk update -y` and a daemon restart.

## Daemon on restricted hosts

Hosts whose sandbox forbids detaching a background process cannot rely on `bsk`'s automatic daemon
startup. Start `bsk daemon start --foreground` once from a hidden, long-lived host task, verify it
with `bsk status --json`, and run later commands with `BSK_AUTO_START=0` so they reuse it. This
plugin does not supervise that daemon itself; the host owns the process lifetime.

## Updating

```sh
agh plugins add <newer package.tgz> --yes
agh plugins reload
```

Restart the daemon after upgrading `bsk` so the new binary takes effect.

## License

MIT. BrowserSkill is a Tencent project; see `LICENSE`.

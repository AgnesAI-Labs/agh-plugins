# @linxin666/agh-agents-antigravity

The Antigravity CLI adapter for Agnes Harness: it owns the protocol between a harness profile
and the Antigravity headless CLI — the launch it must receive, and the envelope it returns.

## What it does

- Renders the exact launch for a profile as a table of argv slots, one row per item, with the
  reason it sits there. Nothing runs, so a profile can be checked before paying for a process.
- Keys the launch on `command`, `model`, `reasoningEffort`, `agent`, `settings`, `settingsPath`,
  `appDataDir`, `args` and `permissions`, plus the `mode` that selects the launch shape.
- Runs the one-shot launch without a shell: the prompt stays a single `--prompt` token, and
  nothing is written to stdin.
- Reads the JSON result envelope: a `SUCCESS` status, or an absent status with no `error`, is a
  success with the `response` text, and `conversation_id` is reported as the session id.
- Refuses, with readable text, what the protocol cannot honour: an empty or oversized prompt, a
  `manual` permission mode on the one-shot form, a settings override on a wrapper command, or a
  missing executable.

## The two launches

One-shot, for `auto` profiles:

```
agy --prompt=<prompt> --output-format json --dangerously-skip-permissions
    [--settings <json|path>] [--app-data-dir <dir>] [--model <id>]
    [--effort <level>] [--agent <name>] [profile args...]
```

Persistent ACP session, driven over stdio:

```
agy [--settings <json|path>] acp [--app-data-dir <dir>] [--agent <name>] [profile args...]
```

Three ordering rules are part of the contract:

1. `agy acp` rejects `--settings` after the subcommand, so settings move to the root command
   before `acp`. With no settings set, `acp` is the first user argument, which wrapper scripts
   check.
2. `agy acp` rejects `--model` and `--effort` after the subcommand, so an ACP session receives
   the model and the reasoning effort as session config options instead of argv. The one-shot
   form passes them as flags.
3. `--agent` and `--app-data-dir` are accepted after `acp`; profile `args` always come last, one
   argv item per entry, with no shell quoting.

## Tools

| tool | mode | what it does |
| --- | --- | --- |
| `antigravity_plan` | read-only | renders the launch (`mode` `oneshot` or `acp`) as an argv table; the prompt belongs to the one-shot launch only |
| `antigravity_run` | destructive | executes the one-shot launch and reports the envelope from the complete stdout |
| `antigravity_interpret` | read-only | reads an envelope you already captured |

The bundled `antigravity-cli` skill carries the same contract as instructions, so an agent can
read the ordering rules before it plans a launch.

## Fields

- `command` — executable to run; blank uses `agy`. Surrounding whitespace is trimmed.
- `model` — `--model` in the one-shot form; an ACP session config option in an ACP session.
- `reasoningEffort` — `--effort` in the one-shot form; an ACP session config option otherwise, so
  whether the session accepts the level depends on the driver and the options it advertises.
- `agent` — `--agent <name>` in both launches.
- `settings` — object serialized as one `--settings` flag; wins over `settingsPath`.
- `settingsPath` — settings file, used only when `settings` is not an object.
- `appDataDir` — login, settings and state directories; this selects whose credentials the CLI
  reads, so treat it as an identity switch rather than a cache directory.
- `args` — appended last, one argv item per entry.
- `permissions` — `auto` (default) runs the one-shot form with
  `--dangerously-skip-permissions`; `manual` is refused before a process starts.

## Install

```sh
agh plugins add ./agh-agents-antigravity-0.4.45.tgz --yes
```

The package registers three tools and one skill. It bundles no CLI: Antigravity must already be
installed and resolvable through the profile `command` or `PATH`.

## Security model

- The one-shot form runs with full permissions in `auto` mode, so a profile is authority to act
  in its workspace.
- A `manual` profile is refused by the one-shot form instead of being silently upgraded: that
  launch cannot ask for permission. Over an ACP session the driver surfaces permission requests.
- `settings`, `settingsPath` and `appDataDir` change CLI settings and credential selection; treat
  them as privileged.
- This plugin builds argv, spawns one process per run and parses stdout. It adds no shell, no
  network route, no credential storage and no settings surface of its own.

## Known limitations

- No ACP client: an `acp` profile is planned, not driven. Hand that launch to a real ACP driver.
- The one-shot prompt travels as one argv token, so very large prompts are bounded by the
  operating system argument limit. The adapter accepts at most 32000 characters.
- The one-shot envelope is expected to be the whole of stdout. Warnings mixed into stdout or a
  changed envelope shape fail the run rather than being guessed at.
- The envelope is parsed from the complete stdout, so a large result is read in full; only a
  response longer than 16 KiB is displayed head-first, with its full length reported.
- A run is cancelled at its timeout (300000 ms by default) with `SIGKILL`, and reports the
  cancellation as a run outcome rather than as a process that never started.

## License

Apache-2.0.

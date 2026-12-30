# Antigravity CLI

Use this skill when a task should be delegated to the Antigravity headless CLI (`agy`)
from an AGH session, or when an existing Antigravity invocation has to be inspected
before it runs.

## What is available

| Tool | Use it for |
| --- | --- |
| `antigravity_plan` | Build the exact argv without starting a process. Cheap, deterministic, safe to call first. |
| `antigravity_run` | Run one one-shot task through `agy` in a working directory, then read the result envelope. |
| `antigravity_interpret` | Parse captured stdout/stderr from a run you started yourself. |
| `antigravity_adapter` | Confirm the adapter identity, docs URL and which upstream host behaviours AGH cannot provide. |

## Plan before you run

1. Call `antigravity_plan` with `prompt`, and any of `model`, `reasoningEffort`,
   `agent`, `settings`, `settingsPath`, `appDataDir`, `args`, `command`, `cwd`.
2. Read the returned `oneShot.argv` and check the flag order. If the entry contains
   `refused`, the profile cannot be run in that shape: fix the profile instead of
   forcing it.
3. Only then call `antigravity_run` with the same fields. `antigravity_run` rebuilds
   the argv itself, so keep the two calls consistent.

## One-shot argv contract

The one-shot command is, in this exact order:

```
<command> --prompt=<prompt> --output-format json --dangerously-skip-permissions
          [--settings <json-or-path>] [--app-data-dir <dir>] [--model <model>]
          [--effort <level>] [--agent <name>] [...args]
```

- `command` is trimmed; blank or missing means `agy`.
- `prompt` is a single argv token, not stdin, so a prompt beginning with `-` is safe
  but the operating system argument limit still applies.
- `settings` (an object) is serialized as one `--settings <json>` argument and wins
  over `settingsPath`. An empty object is treated as unset.
- `permissions: "manual"` is refused before a process starts, because the one-shot
  path cannot ask anyone for approval.
- `agy-magpie` wrapper commands are refused when `settings` or `settingsPath` is set:
  the wrapper supplies its own `--settings` and needs `acp` first.

## ACP launch shape

`antigravity_plan` can also return `acp.argv`:

```
<command> [--settings <json-or-path>] acp [--app-data-dir <dir>] [--agent <name>] [...args]
```

This is informational. AGH has no ACP session driver, so `antigravity_run` cannot
drive an ACP session; prompts, model and reasoning effort travelled over ACP session
config options in the upstream host. Use the one-shot tools for actual work here.

## Reading the result envelope

`agy --output-format json` prints one JSON object on stdout:

- `{"status":"SUCCESS","response":"...","conversation_id":"..."}` → `ok: true`,
  `text` is `response`, `sessionId` is `conversation_id`.
- An absent `status` with no `error` also counts as success.
- Any other `status` fails with the envelope `error`, or with
  `Antigravity reported status "<status>"` when no error is present.
- Output that is not a JSON object fails with the first non-empty stderr line, or
  with `Antigravity printed no JSON result envelope`.
- The exit code is reported but never decides the outcome; the envelope does.

## Safety

`antigravity_run` is destructive and open-world: in `auto` mode the CLI runs with
`--dangerously-skip-permissions`, so it may read and write files and run commands in
the working directory without confirmation. Treat the chosen `cwd` as the blast
radius, prefer a dedicated directory, and set `timeoutMs` for long tasks. A `manual`
permission profile is refused rather than silently upgraded.

## Environment

`agy` must be installed and resolvable, or named through `command`. When it is
missing, `antigravity_run` returns a readable `ENOENT` message with the docs URL
instead of a stack trace.

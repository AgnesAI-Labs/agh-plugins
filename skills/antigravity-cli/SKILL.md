---
name: antigravity-cli
description: Drive the Antigravity headless CLI from Agnes Harness — render the exact agy launch for a one-shot or acp profile, run the one-shot form, and read the JSON result envelope, including the settings, model, effort and permission rules.
---

# Antigravity CLI adapter

Antigravity is an external headless CLI. This plugin owns the protocol between a harness
profile and that CLI: it decides argv, and it reads the result envelope. It bundles no CLI and
installs no runtime dependency, so nothing here works until `agy` resolves through the profile
`command` or `PATH`.

## The two launches

A profile is executed in one of two shapes. Pick the shape first; every other field only fills
a slot inside it.

**One-shot** — one prompt, one process, one JSON envelope:

```
agy --prompt=<prompt> --output-format json --dangerously-skip-permissions
    [--settings <json|path>] [--app-data-dir <dir>] [--model <id>]
    [--effort <level>] [--agent <name>] [profile args...]
```

**Persistent ACP session** — the CLI stays up and a driver speaks ACP over stdio, so progress
streams and follow-up messages are accepted:

```
agy [--settings <json|path>] acp [--app-data-dir <dir>] [--agent <name>] [profile args...]
```

Three ordering rules matter and are not cosmetic:

1. `agy acp` rejects `--settings` after the subcommand, so settings move to the root command
   before `acp`. When no settings are set, `acp` is the first user argument, which wrapper
   scripts check.
2. `agy acp` rejects `--model` and `--effort` after the subcommand, so in ACP sessions the model
   and the reasoning effort travel as ACP session config options instead of argv. In a one-shot
   launch they are ordinary flags.
3. `--agent` is accepted after `acp`; `--app-data-dir` likewise. Profile `args` always come last,
   one argv item per entry, with no shell quoting.

## Tools

- `antigravity_plan` — render the launch as a table of argv slots, one row per item, with the
  reason it sits there. Nothing runs, so this answers offline and is the way to check a profile
  before paying for a process. `mode` is `oneshot` (default) or `acp`; the prompt is part of the
  one-shot launch only, so an acp plan needs none, and a one-shot plan without one still shows
  the slot the run must fill.
- `antigravity_run` — execute the one-shot launch without a shell. The prompt stays a single
  `--prompt` item, so quotes, spaces and `&&` are inert, and nothing is written to stdin. The
  complete stdout is parsed, so a large envelope is read in full; only a response longer than
  16 KiB is displayed head-first with its full length reported.
- `antigravity_interpret` — read an envelope you already have, for example one captured by
  another runner.

## Reading the envelope

One-shot stdout is one JSON object:

- `status` of `SUCCESS`, or an absent status with no `error`, is success, and `response` is the
  text.
- `conversation_id`, when present, is the session id.
- Otherwise the run failed: report the `error` field, or `Antigravity reported status "<status>"`
  when the status is not `SUCCESS` and there is no error field.
- Output that is not a JSON envelope is not guessed at: the first stderr line is the reason, and
  with no stderr line the message is that no envelope was printed.

## Fields, and what silently changes behaviour

- `command` — executable; blank means `agy`. Whitespace is trimmed.
- `settings` — object serialized as one `--settings` flag; wins over `settingsPath`.
- `settingsPath` — settings file, used only when `settings` is not an object.
- `appDataDir` — login, settings and state directories; this changes whose credentials the CLI
  reads, so treat it as an identity switch, not a cache directory.
- `agent`, `model`, `reasoningEffort` — passed where the shape allows, as above.
- `permissions` — `auto` (the default) runs the one-shot form with
  `--dangerously-skip-permissions`; `manual` is refused before a process starts, because the
  one-shot launch cannot ask for permission. Use the ACP session when a profile must ask.
- `args` — appended verbatim, last.

## Refusals you should expect

- Empty prompt, or a prompt longer than 32000 characters: a `antigravity_run` needs a prompt,
  because the one-shot prompt is one argv item bounded by the operating system argument limit.
  A plan may leave it out and will mark the slot that still needs filling.
- `permissions` set to `manual` with the one-shot shape.
- `settings` or `settingsPath` together with a wrapper command that already provides its own
  `--settings` and requires `acp` first.
- A missing executable: the run reports the exact command it tried and asks for an install or an
  absolute `command`.

## Limits

This plugin renders and executes the one-shot launch. It does not implement an ACP client, so an
`acp` profile is planned, not driven — hand that launch to a real ACP driver. A run is cancelled
at the profile timeout, 300000 ms unless you pass `timeoutMs`; the process group receives
`SIGKILL`.

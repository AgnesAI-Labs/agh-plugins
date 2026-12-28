# @linxin666/agh-agents-antigravity

Antigravity CLI adapter for AGH. The upstream package is a host-only bundle that
registers an `antigravity` adapter into the `agentsHarness` service of the upstream
agents runtime, so that runtime can launch the Antigravity headless CLI and read its
results. AGH exposes no harness-service or ACP session API, so this port keeps the
portable half of the adapter on AGH tool and skill surfaces.

## What it does

- `antigravity_adapter` — reports the adapter identity: id `antigravity`, label
  `Antigravity`, default command `agy`, docs URL, version probe `--version`, the `acp`
  protocol kind, and exactly which upstream host behaviours AGH cannot provide.
- `antigravity_plan` — builds the exact argv the upstream adapter built, without
  starting a process. The one-shot shape is
  `<command> --prompt=<prompt> --output-format json --dangerously-skip-permissions`,
  followed by `--settings`, `--app-data-dir`, `--model`, `--effort`, `--agent` and the
  profile args; the ACP shape is `<command> [--settings …] acp [--app-data-dir …]
  [--agent …] [...args]`.
- `antigravity_interpret` — turns one captured run into `ok`, `text`, `error` and
  `sessionId` exactly as the upstream adapter did.
- `antigravity_run` — runs the one-shot path with a working directory, optional
  environment additions and a hard timeout, then interprets the envelope.
- The bundled `antigravity-cli` skill documents the profile fields, argv order,
  envelope rules and the security model.

## Profile fields

- `command`: executable to run; blank uses `agy`, surrounding whitespace is trimmed.
- `prompt`: one `--prompt=<prompt>` argv token; no stdin.
- `model`, `reasoningEffort`, `agent`: passed as `--model`, `--effort`, `--agent` in
  the one-shot shape, in that order after `--app-data-dir`.
- `settings`: a JSON object serialized as `--settings <json>`; takes precedence over
  `settingsPath`.
- `settingsPath`: used only when `settings` is not an object.
- `appDataDir`: passed as `--app-data-dir`, isolating login, settings and state.
- `args`: appended verbatim at the end, one argv entry each, no shell quoting.
- `permissions`: `auto` (default) or `manual`. The one-shot shape refuses `manual`
  before a process starts, because it cannot ask for approvals.
- `cwd`, `timeoutMs`, `env`: applied by `antigravity_run` to the CLI process.

Flags whose values are blank after trimming are omitted, so a whitespace-only `model`
never produces an empty `--model` argument. The `agy-magpie` wrapper is refused when
`settings` or `settingsPath` is set: it supplies its own `--settings` and requires
`acp` as the first user argument.

## Result envelope

`agy --output-format json` prints one JSON object on stdout. A `SUCCESS` status, or an
absent status with no error, becomes `ok: true` with the `response` text and
`conversation_id` as the session id. Any other status fails with the envelope `error`,
or with `Antigravity reported status "<status>"` when no error field is present. The
exit code is reported but never consulted, matching upstream. Output that is not a
JSON object fails with the first non-empty stderr line or with
`Antigravity printed no JSON result envelope`.

## Security model

`antigravity_run` is destructive and open-world. In `auto` mode the CLI is launched
with `--dangerously-skip-permissions`, so Antigravity may read and write files and run
commands in the working directory without confirmation prompts. Treat `cwd` as the
blast radius. A `manual` profile is refused instead of silently upgraded. This plugin
stores no credentials, adds no network route, and never mutates the profile it is
given.

## Known limitations

- There is no adapter row and no ACP session driver in AGH: the harness-service
  registration the upstream package performed cannot be reproduced, and the ACP argv
  from `antigravity_plan` is informational only. Prompts, model and reasoning effort
  travel over ACP session config in the upstream host, not here.
- The Antigravity CLI must already be installed and resolvable as `agy`; this package
  bundles no CLI and installs no runtime dependency.
- A missing CLI returns a readable `ENOENT` message with the docs URL rather than a
  stack trace.
- The one-shot prompt travels as one argv token, so very large prompts are bounded by
  the operating system argument limit.

## License

Apache-2.0.

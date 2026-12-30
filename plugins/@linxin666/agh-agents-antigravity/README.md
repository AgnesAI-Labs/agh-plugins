# @linxin666/agh-agents-antigravity

Registers the Antigravity headless CLI as a child-agent provider on the AGH `providers` surface, so a session can hand one self-contained task to `agy` and read its JSON result envelope.

## What it does

- Registers the `antigravity` child-agent provider (`child-agent` kind) when the plugin is mounted. There is no browser half, no settings panel and no HTTP route of its own.
- Speaks the CLI's ACP session by default: `agy [--settings …] acp [--app-data-dir <dir>] [--agent <name>] <args>` starts a persistent session, the first task and every follow-up travel as `session/prompt` turns, output streams as `agent_message_chunk` text events, model and reasoning effort are applied through `session/set_config_option` on the advertised options, `sessionMode` through `session/set_mode`, and permission requests are answered from the profile: `auto` selects the allow option, `manual` emits a waiting_approval status and selects the reject option because a child provider cannot render a prompt.
  `agy --prompt=<task> --output-format json --dangerously-skip-permissions`, then the optional `--settings`, `--app-data-dir`, `--model`, `--effort` and `--agent` flags in that order, then the configured extra arguments verbatim. The prompt travels as one `--prompt=<task>` argv token and nothing is written to stdin.
- Reads the JSON result envelope from standard output: a `SUCCESS` status, or an absent status with no error field, completes the run with the `response` text and reports `conversation_id` as the session id when present.
- Fails the run with the envelope `error`, or `Antigravity reported status "<status>"` when the status is not `SUCCESS` and no error field is present. Output that is not a JSON envelope fails with the first stderr line or a fixed message.
- Streams status events (`starting`, `running` through the first event, then `completed`, `failed`, `interrupted`), the final `text` event and an `error` event for a failure, so a caller sees progress without polling.
- Refuses an `agy-magpie` wrapper command combined with `settings` or `settingsPath` in both launches, because the wrapper supplies its own `--settings` and agy keeps only the last one.
- Honours the caller cwd, an optional per-request model, cancellation through the request abort signal, `interrupt()` and disposal. A run that outlives `timeoutMs` is killed and reported as failed.

## Capabilities

| flag | value | meaning |
| --- | --- | --- |
| `continuable` | `true` on acp, `false` on oneshot | follow-up messages over `session/prompt` |
| `interrupt` | `true` | `interrupt()` stops the process and settles the run |
| `modelSelection` | `true` on acp, `false` on oneshot | acp applies a requested model through `session/set_config_option`; the one-shot fallback instead passes `--model` from config or the request and advertises no model selection |
| `inheritsParentContext` | `false` | the task text is the whole prompt |
| `worktree` | `false` | no isolated git worktree is created |
| `budget`, `toolFilter` | `false` | no credit ceiling or tool filtering is applied by this provider |

## Install

```sh
agh plugins add ./linxin666-agh-agents-antigravity-0.4.44.tgz --yes
```

The Antigravity CLI must already be installed and resolvable through `command` or `PATH`; this package bundles no CLI and installs no runtime dependency.

## Config

Every field has a usable default, so an empty configuration is valid.

- `command`: executable to run; blank uses `agy`, surrounding whitespace is trimmed.
- `args`: extra argv entries appended after the fixed flags, one item per entry, with no shell quoting.
- `model`: passed as `--model <model>` when a request names no model of its own; a blank value leaves the CLI default.
- `reasoningEffort`: passed as `--effort <level>` when trimmed non-empty.
- `agent`: passed as `--agent <name>` when trimmed non-empty.
- `appDataDir`: passed as `--app-data-dir <dir>`, isolating login, settings and state directories.
- `settings`: a JSON object serialized as `--settings <json>`; it takes precedence over `settingsPath`.
- `settingsPath`: used only when `settings` is not an object; the trimmed non-empty path is passed as `--settings <path>`.
- `transport`: `acp` (the default) runs a persistent ACP session; `oneshot` runs the single JSON-envelope fallback.
- `sessionMode`: ACP session mode applied through `session/set_mode` when non-empty.
- The one-shot fallback always adds `--dangerously-skip-permissions`, the only place that flag appears; the ACP transport never passes it and relies on the permission answers below.
- `permissionMode`: `auto` answers ACP permission requests with the allow option; `manual` surfaces a waiting_approval status and answers with the reject option, and is refused on the one-shot transport, which cannot ask at all.
- `timeoutMs`: wall-clock limit of one run, from 1000 to 3600000 ms, default 600000.
- `env`: extra environment entries for the CLI process; they add to the inherited environment.

## Tool and skill

- `antigravity_launch_plan` (read-only): returns the transport, executable and exact argv the provider would use for a task, without starting a process. It accepts optional `task`, `transport`, `command` and `model` overrides and reports the agy-magpie refusal as an error result, which makes the launch rules checkable before delegating.
- `antigravity-delegate` skill: how to pick `acp` or `oneshot`, write a self-contained task, handle permissions and read failures.

## Security model

- The provider builds argv and parses output only: it adds no shell, no network route and no credential storage.
- On the default ACP transport the CLI starts without `--dangerously-skip-permissions`; in `auto` mode the provider itself answers every ACP permission request with the advertised allow option, so Antigravity may still read and write files and run commands without a human confirmation. Treat every delegated task as authority to act in the caller cwd.
- `appDataDir` switches which login credentials, settings and state the CLI reads; `settings` or `settingsPath` override CLI settings such as permission rules.
- `manual` mode still launches the CLI over ACP: it reports waiting_approval and answers each permission request with the reject option, so no tool runs; only the one-shot transport refuses a manual profile before any process starts.

## Known limitations

- ACP follow-ups need the agent to keep the session alive; the one-shot fallback has no follow-up and no interactive login or slash commands.
- Standard output must be one JSON result envelope; warnings mixed into stdout or a changed envelope shape fail the run instead of being guessed.
- The prompt is one argv token, so very large tasks are bounded by the operating system argument limit.
- An ACP session fails loudly when a requested model or effort is set and the session advertises no matching config option, as the source driver does.
- Each `session/prompt` turn is bounded by `timeoutMs`; a longer turn is cancelled rather than silently truncated at a fixed request timeout.

## License

Apache-2.0. See `LICENSE`.

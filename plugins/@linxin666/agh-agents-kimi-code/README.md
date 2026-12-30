# @linxin666/agh-agents-kimi-code

Kimi Code CLI harness adapter for AGH. The package plans the Kimi Code command line for a
harness profile, runs it once, and reads its `stream-json` event stream. No configuration
is stored; a profile is just the arguments you pass to the tools.

## What it does

- `kimi_code_invocation` plans the one-shot command line
  `kimi --prompt=<prompt> --output-format stream-json`, adds `--model <model>` when the
  profile names a non-blank model, and appends the profile `args` verbatim. It also plans
  the persistent `kimi acp` launch, which carries no `--prompt`, `-p`, `--model` or
  `--auto` flag because prompt and model travel over the ACP session instead.
- `kimi_code_run` executes the one-shot command line once in a working directory and
  returns the final assistant message together with the argv, the exit code and any
  stderr tail.
- `kimi_code_interpret` reads a stream captured elsewhere (for example over ssh) and
  applies the same rules: `session.resume_hint` supplies `session_id`; the last assistant
  event with non-empty content and no or empty `tool_calls` wins; the last assistant
  message with string content is the fallback; non-JSON lines are ignored.
- A stream without an assistant message fails with
  `the Kimi Code event stream ended without an assistant message`.
- The bundled `kimi-code-harness` skill documents the profile field mapping and the
  permission model, so an agent can use the adapter without reading this README.

The prompt always travels as one `--prompt=<prompt>` argv value and no stdin is written,
so a prompt that begins with a hyphen is data rather than a flag. `args` entries are argv
items; no shell quoting or expansion is applied. Print mode already runs with Kimi Code's
non-interactive automatic permission, so no conflicting `--auto` flag is ever passed.

## Install

```sh
agh plugins add ./agh-agents-kimi-code-0.4.45.tgz
```

The package registers three tools and one skill. It needs no daemon, no route, no
credential store and no browser half.

## Profile mapping

| Field | Effect |
| --- | --- |
| `command` | Executable to run; blank uses `kimi`, surrounding whitespace is trimmed. |
| `model` | Sent as `--model <model>` in one-shot mode; a blank value leaves the CLI default. |
| `args` | Appended after the adapter flags in one-shot mode and after `acp` in ACP mode. |
| `cwd` | Working directory of the CLI process. |
| `timeoutMs` | Cancels an overlong run; default 120000 ms, clamped to 1000-600000 ms. |
| `reasoningEffort`, `sessionMode`, `authMethod` | Session-level settings applied by a driver that owns the ACP session; the one-shot command line ignores them. |
| `cliProfile`, `settings`, `settingsPath`, `appDataDir`, `agent` | Not read; no vendor flag is added for them. |

The adapter never mutates a profile.

## Security model

One-shot runs use Kimi Code's automatic non-interactive permission mode, so treat a
profile as authority for the CLI agent to act in its working directory. `kimi_code_run`
executes an external process and is therefore neither read-only nor concurrency safe;
`kimi_code_invocation` and `kimi_code_interpret` are pure and read-only.

## Known limitations

- The Kimi Code CLI must already be installed and resolvable through `command` or `PATH`;
  this package bundles no CLI and installs no runtime dependency. A missing executable
  produces readable error text, not a crash.
- There is no agent-panel adapter row: AGH has no agent-harness driver service, so the
  adapter is exposed as tools plus a skill instead of a registered driver.
- Runs are non-interactive: login flows and slash commands are unavailable, and ACP
  session settings such as `reasoningEffort` and `sessionMode` are not part of this
  package's one-shot path.
- The prompt travels as one argv token, so very large prompts are bounded by the operating
  system argument limit.

## License

Apache-2.0.

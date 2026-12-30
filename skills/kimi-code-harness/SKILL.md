---
name: kimi-code-harness
description: Plan, run and read Kimi Code CLI harness runs, including stream-json output interpretation and the one-shot to ACP command-line mapping.
---

# Kimi Code harness

Kimi Code is a non-interactive coding CLI. Its one-shot mode prints one JSON event per
line, and its ACP mode speaks a persistent streaming protocol over stdio. This skill
covers the three operations this package exposes and the profile fields they accept.

## Tools

### `kimi_code_invocation`

Plans a command line without running anything. Use it when a command must be reviewed,
logged, replayed on another host, or handed to a scheduler.

- `mode: "oneshot"` builds `kimi --prompt=<prompt> --output-format stream-json`, appends
  `--model <model>` when a non-blank model is given, then appends `args` verbatim.
- `mode: "acp"` builds `kimi acp`, then appends `args` verbatim. No `--prompt`, `-p`,
  `--model` or `--auto` flag is added: prompt and model travel over the ACP session in
  that mode.

The prompt is always a single `--prompt=<prompt>` argv value, so the CLI can never
re-read it as a flag and no stdin is used. `args` entries are argv items, never shell
syntax.

### `kimi_code_run`

Runs the one-shot command line once in `cwd` and returns the assistant message. It
reports the argv, the resolved working directory and the exit code, and fails with
readable text when the executable is missing, when the run exceeds `timeoutMs`
(default 120000 ms, clamped to 1000-600000 ms), or when the stream carries no assistant
message. It is a write-capable tool: the CLI agent may edit files in its workspace.

### `kimi_code_interpret`

Reads a stream captured elsewhere and applies the same rules as `kimi_code_run`:

- a `session.resume_hint` event supplies `session_id` as the session id;
- the last assistant event with non-empty string content and no or empty `tool_calls`
  becomes the run text;
- when every assistant turn carries tool calls, the last assistant message with string
  content is used instead;
- non-JSON lines are ignored;
- a stream without any assistant message fails with
  `the Kimi Code event stream ended without an assistant message`.

## Profile fields

| Field | Effect |
| --- | --- |
| `command` | Executable to run. Blank or absent uses `kimi`; surrounding whitespace is trimmed. |
| `model` | Model name. Passed as `--model <model>` in one-shot mode; a blank value leaves the CLI default. |
| `args` | Appended verbatim after the adapter flags in one-shot mode and after `acp` in ACP mode. |
| `cwd` | Working directory of the CLI process. |
| `timeoutMs` | Cancels an overlong run. |
| `reasoningEffort`, `sessionMode`, `authMethod` | Session-level settings. The one-shot command line ignores them; a driver that owns the ACP session applies them through session config options and the session mode. |
| `cliProfile`, `settings`, `settingsPath`, `appDataDir`, `agent` | Not read by this adapter; no vendor flag is added for them. |

The adapter never mutates a profile.

## Permissions

One-shot mode uses Kimi Code's automatic non-interactive permission mode, so the CLI may
act in its workspace without prompts; never pass a conflicting `--auto` flag. Treat a
harness profile as authority to act in its working directory. Interactive login flows and
slash commands are unavailable; model and reasoning-effort selection in ACP sessions
travel as session config options rather than argv.

## Requirements

The Kimi Code CLI must be installed and resolvable through `command` or `PATH`; this
package bundles no CLI. A very large prompt is bounded by the operating system argument
limit because it travels as one argv token.

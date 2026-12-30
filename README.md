# @linxin666/agh-agents-codex

English | [中文](README.zh.md)

Runs the OpenAI Codex CLI non-interactively from Agnes. The package carries one adapter — `codex` — that builds the one-shot `codex exec` command line and reads the JSONL event stream Codex writes to standard output.

The upstream bundle registered this adapter as a row in a harness panel owned by another plugin. Agnes has no such harness registry, so the same adapter now runs behind two tools instead of being selected in a panel. The invocation rules, the event interpretation and the security model are unchanged.

## Tools

- `codex_exec` — runs `codex exec --json --sandbox danger-full-access --skip-git-repo-check`, writes the prompt to standard input, and returns the last `agent_message` from the stream. It asks for approval on every call and is never treated as read-only.
- `codex_adapter_info` — returns the adapter descriptor and the exact argv and launch plan it would build for the supplied options, without starting a process. It is read-only, concurrency-safe and offline.
- `codex_interpret_stream` — parses a captured `codex exec --json` stream handed to it as text and returns the run text, session id and failure reason exactly as `codex_exec` would, without starting any process. It is read-only, concurrency-safe and offline.

## Reading a run without the CLI

`codex_interpret_stream` needs no Codex installation, no PATH entry and no file system access: paste the captured lines into `stdout`. Given these three lines

```text
{"type":"thread.started","thread_id":"thread-42"}
{"type":"item.completed","item":{"type":"agent_message","text":"Patched the parser and reran the suite."}}
{"type":"turn.completed"}
```

it returns `ok: true`, the agent message text and `sessionId: "thread-42"`, and it reports the documented failure text when a stream carries no agent message. `stderr` and `exitCode` are optional context fields.

That path is also how to verify the adapter on a machine where Codex is absent, or in a session that can call these tools but cannot run a shell to install a stub: `codex_adapter_info` and `codex_interpret_stream` need no executable, while `codex_exec` only succeeds when the CLI is installed.

## Options

`codex_exec` accepts a required `prompt` plus the profile fields the adapter honours:

- `command`: executable to run; blank uses `codex` and surrounding whitespace is trimmed.
- `model`: passed as `--model <model>`; blank leaves the CLI default.
- `reasoningEffort`: a trimmed non-empty value becomes `--config model_reasoning_effort=<level>`, where `<level>` is JSON-quoted as a TOML string (for example `model_reasoning_effort="high"`).
- `cliProfile`: 1–64 letters, digits, `_` or `-` (dots and path separators are refused). Passed as `--profile <name>`.
- `args`: appended after the adapter flags, one argv item per entry, with no shell quoting; shell syntax is never interpreted.
- `env`: extra environment entries for the CLI process, added to the inherited environment.
- `cwd`: working directory for the process; defaults to the current session directory.
- `timeoutMs`: cancels an overlong run and stops the process tree (the CLI and anything it started), returning at once instead of waiting for survivors. Default 600000 ms, maximum 86400000 ms.
- `permissions`: `auto` (default) runs with `--sandbox danger-full-access`; `manual` is refused before a process starts, because the one-shot path cannot ask for permissions.

## Event stream

The one-shot path reads only these JSONL events:

- `thread.started` supplies `thread_id` as the session id.
- The last `item.completed` event whose item type is `agent_message` becomes the run text.
- `turn.failed` or `error` events fail the run with `event.message` or `event.error.message`.
- Non-JSON lines are ignored.

A stream that carries no agent message fails with `the Codex event stream ended without an agent message`.

## Security model

A harness profile is authority to act in its workspace.

- `codex_exec` always passes `--sandbox danger-full-access`: Codex may read and write files and run commands without approval prompts. The tool itself asks the host for approval before every call.
- `permissions: manual` is refused before a process starts; there is no approval loop inside one-shot execution.
- The plugin builds argv and parses output only. It adds no shell, no network route, no credential storage and no settings surface.
- Prompts are written to standard input, never interpolated into a shell command line.

## Requirements

- Codex must already be installed and resolvable through `command` or `PATH`. This package bundles no CLI and installs no runtime dependency. `codex_adapter_info` and `codex_interpret_stream` need no CLI at all.
- If the executable is missing the tool returns a readable failure naming the command it tried and the reference URL, and the run stops.

## Known limitations

- Only the one-shot `codex exec` path is driven. The upstream bundle also declared a `codex-app-server` persistent streaming protocol that another host drove over stdio; Agnes runs no such JSON-RPC driver, so persistent sessions, `thread/start` model overrides, `cliProfile` TOML overrides and interactive approvals are not available here.
- `codex_adapter_info` still reports the `codex-app-server` launch plan for reference, marked as requiring an external driver.
- Runs are non-interactive: login flows and slash commands are unavailable.
- `settings`, `settingsPath`, `appDataDir`, `agent`, `sessionMode` and `authMethod` have no Codex equivalent and are not accepted.
- Remote `ssh` transports are not provided; run the tool on the host that has the CLI.
- When a host already serves an on-demand Codex delegation provider, plain local one-shot delegations without per-call overrides can go there instead; this plugin keeps the per-call `model`, `reasoningEffort`, `cliProfile`, `args`, `env`, `cwd` and `timeoutMs` overrides on the one-shot path.

## License

Apache-2.0.

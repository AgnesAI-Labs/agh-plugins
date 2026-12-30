# @linxin666/agh-agents-claude-code

English | [中文](README.zh.md)

Runs the Claude Code CLI in headless print mode for Agnes Harness: it previews the exact launch command, runs one prompt per call, and reads the CLI JSON result envelope so the answer, session id and error text are visible to the agent.

## What it provides

- `claude_code_plan` (read-only): returns the argv the adapter would use, for both the one-shot print mode and the persistent `claude-stream-json` launch, including permission, model, effort, agent, settings and extra-argument flags. It also always reports a `manualPermissionMode` block: the one-shot entry is refused because print mode cannot ask for permissions, and the persistent entry shows the manual permission flags. Nothing is started.
- `claude_code_run` (write): builds the same one-shot argv, writes the prompt to standard input, waits for the process with a timeout and reports the parsed envelope.
- Skill `claude-code-delegation`: when to hand work to the CLI, how to fill the fields, how to read the result and which limits to state.

## Install

```sh
agh plugins add ./linxin666-agh-agents-claude-code-0.4.43.tgz
```

Claude Code must already be installed and resolvable through the `command` field or the session PATH; this package bundles no CLI and installs no runtime dependency.

## Parameters

- `command`: executable to run; blank uses `claude`, surrounding whitespace is trimmed.
- `model`: passed as `--model <model>` when non-empty; blank keeps the CLI default.
- `reasoningEffort`: passed as `--effort <level>` when trimmed non-empty (Claude Code levels include `low`, `medium`, `high`, `xhigh`, `max`); blank omits the flag.
- `agent`: passed as `--agent <name>` when trimmed non-empty, selecting a sub-agent; blank omits the flag.
- `settings`: a JSON object serialized with `JSON.stringify` and passed as `--settings <json>`; it takes precedence over `settingsPath`, and inline settings outrank the user settings file.
- `settingsPath`: used only when `settings` is not an object; the trimmed non-empty path is passed as `--settings <path>`.
- `args`: appended after the adapter flags, one argv item per entry, without shell quoting.
- `permissions`: `auto` (the default) passes `--dangerously-skip-permissions`; `manual` passes `--permission-prompt-tool=stdio --permission-mode default` on the persistent launch line and refuses the one-shot run, which cannot ask for permissions.
- `cwd` and `env`: applied to the CLI process; `env` entries add to the inherited environment.
- `timeoutMs`: stops an overlong run (default five minutes, maximum thirty minutes).

## Result

`claude_code_plan` prints JSON with `adapter`, `command`, `permissions`, `oneShot`, `persistent`, `manualPermissionMode` and `notes`. `manualPermissionMode.oneShot.refused` carries the manual refusal text, and `manualPermissionMode.persistent.argv` the manual launch line, for every request regardless of the requested permission mode.

`claude_code_run` prints a JSON object: `ok`, `text`, `sessionId` when the CLI reports one, `error` on failure, `exitCode` and the command name. A success envelope becomes `ok: true` with the `result` string. `is_error: true` becomes a failure whose error is the `result` text or the reported subtype. Output that is not a result envelope fails with the first stderr line or a fixed message. A non-zero exit code alone is not the verdict; the envelope decides.

## Security model

- In the default `auto` mode every run passes `--dangerously-skip-permissions`: the CLI may read and write files and run commands inside `cwd` without confirmation prompts, so pass a directory scoped to the task.
- In `manual` mode the persistent launch line asks for permissions over the stream-json protocol, but this package cannot serve that protocol; the one-shot path is refused before a process starts.
- `settings` and `settingsPath` are passed straight to the CLI and can change its hooks and permission rules; only point them at content you trust.
- The plugin builds argv and parses output only. It adds no network route, no credential storage and no settings surface.

## Known limitations

- Headless print mode only: no login flow, no slash commands, no interactive follow-ups and no partial message streaming.
- One prompt per call. Continuing a conversation means sending the earlier exchange inside the new prompt.
- The persistent `claude-stream-json` session needs a session host that holds one long-lived process and multiplexes follow-up messages; this package only reports that launch plan.
- The one-shot path expects standard output to be one JSON result envelope. Warnings mixed into stdout or a changed envelope shape fail the run instead of being guessed.
- Each `args` entry is one argv value; shell syntax is never interpreted.

## Conversion notes

This package is the Agnes Harness conversion of the upstream Claude Code adapter bundle (`@linxin666` scope, version 0.4.43, Apache-2.0). The upstream bundle registered a `claude-code` adapter into an agents-harness service owned by another host plugin and shipped no tool surface of its own. The argv construction, permission modes, envelope interpretation and session-id reporting are preserved verbatim; the registration hook is replaced by two tools plus a skill, because the harness exposes tools and skills to plugins and has no adapter-registration service to attach to. No CLI flag, wire format, environment variable or protocol value was renamed.

## License

Apache-2.0.

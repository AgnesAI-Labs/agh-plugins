# @linxin666/agh-agents-claude-code

[中文](README.zh.md)

Claude Code delegation for AGH. Build the exact headless command line, run an unattended print-mode task, and read the JSON result envelope the CLI prints.

The upstream package registered a Claude Code adapter into a host agent-harness service that AGH does not provide. The adapter's real behaviour — argv construction for the one-shot and `claude-stream-json` paths, plus envelope interpretation — is preserved here as four tools, so the package works without any host service, browser half or settings card.

## Tools

- `claude_code_launch_plan` (read-only, local): returns the argv for one headless run without starting a process. `mode=one-shot` builds the print-mode command whose prompt travels on standard input; `mode=stream-json` builds the persistent protocol command `claude -p --output-format stream-json --verbose --input-format stream-json --include-partial-messages`.
- `claude_code_result` (read-only, local): reads a `{"type":"result"}` envelope and answers with `ok`, the result text, the error text and the session id.
- `claude_code_doctor` (read-only, local): runs the configured executable with `--version` and reports the version or a readable not-installed message.
- `claude_code_run` (unattended run): sends one prompt on standard input, runs the CLI, and returns the result text. Reports a non-zero exit, a timeout, a missing executable or missing envelope as readable error text.

## Command line rules

- `command` defaults to `claude`; surrounding whitespace is trimmed and an empty value falls back to the default.
- `model` becomes `--model <model>`, `reasoningEffort` becomes `--effort <level>` and `agent` becomes `--agent <name>` in both paths when non-empty.
- `settingsJson` is a JSON object serialized and passed as `--settings <json>`; it wins over `settingsPath`, which is passed as `--settings <path>` only when no inline object is given.
- `permissions` defaults to `auto` and adds `--dangerously-skip-permissions`. `manual` adds `--permission-prompt-tool=stdio --permission-mode default` on the streaming path and refuses the one-shot path, because a one-shot run has no channel to ask for approval.
- `args` entries are appended after the fixed flags, one argv value per entry, with no shell quoting.
- Flags appear in the fixed order: command, protocol flags, permission flags, `--model`, `--effort`, `--agent`, `--settings`, then profile args.

## Result envelope

The one-shot output must be one JSON object with `type: "result"`. A success becomes the `result` text; `is_error: true` becomes a failure whose error is the `result` text or the reported subtype; `session_id` is reported as the session id. Output that is not a result envelope fails with the first standard-error line or a fixed message instead of being guessed.

## Security model

- Permission handling follows `permissions`; the default `auto` mode runs Claude Code without confirmation prompts, so scope the working directory to the tree the agent may change.
- `settingsJson` and `settingsPath` are passed to Claude Code unchanged and can alter its hooks or permission rules; `agent` selects a sub-agent definition.
- The plugin builds argv and parses output only. It adds no shell, no HTTP route, no credential store and no settings surface.
- `claude_code_run` asks for approval before every call and reports `isOpenWorld: true`, because results come from an external agent.

## Known limitations

- Claude Code must already be installed and resolvable through `command` or `PATH`; this package bundles no CLI and installs no runtime dependency.
- Only headless runs are supported: login flows and slash commands are unavailable, and permission prompts exist only on the streaming path.
- Remote transport is out of scope: run the CLI on the host that owns the workspace.
- `args` are never shell-quoted, so each entry must already be one complete argv value.

## License

Apache-2.0.

# Claude Code delegation

Use this playbook when a task should be handed to an already installed Claude Code CLI instead of being solved with local tools.

## Two calls, two roles

1. `claude_code_plan` is read-only. It returns the exact argv for the one-shot print mode and for the persistent stream-json launch, including the permission flags, model, effort, agent and settings flags. Its `manualPermissionMode` block is always present: the manual one-shot entry is refused, because print mode cannot ask for permissions, and the manual persistent entry shows `--permission-prompt-tool=stdio --permission-mode default`. Call it first when you need to explain or verify what a run will do.
2. `claude_code_run` starts one CLI process, writes the prompt to standard input and reads the JSON result envelope. It returns `ok`, the result text, `sessionId` when reported, and `exitCode`.

## Writing the call

- `prompt` is the only required field; it is sent on stdin, never in argv.
- `command` defaults to `claude`. Set it to an absolute path when the executable is not on the session PATH.
- `model`, `reasoningEffort`, `agent`, `settings` and `settingsPath` map to `--model`, `--effort`, `--agent` and `--settings`. Inline `settings` wins over `settingsPath`.
- `args` appends raw argv items one per entry. Shell syntax, quoting and globs are never interpreted.
- `cwd` scopes the run. `env` adds entries to the inherited environment. `timeoutMs` stops an overlong run (default five minutes).
- `permissions` defaults to `auto`, which passes `--dangerously-skip-permissions`: the CLI may write files and run commands in `cwd` without confirmation. Use `manual` only when a persistent stream-json session host exists; the one-shot path refuses to start, because it cannot surface permission prompts. The plan reports that refusal under `manualPermissionMode.oneShot.refused` whichever mode you ask for.

## Reading the result

- `ok: true` with `text` is the CLI result string. Report it as the CLI output, not as your own finding.
- `ok: false` carries `error`: the result text when the CLI reported `is_error`, otherwise the reported subtype, otherwise the first stderr line, otherwise a fixed message about a missing result envelope.
- A non-zero `exitCode` alone is not the verdict; the envelope decides. Capture both.
- Warnings mixed into stdout break envelope parsing on purpose: the run fails instead of guessing an answer.

## Limits to state honestly

- Headless print mode only: no login flow, no slash commands, no interactive follow-ups, no partial message streaming.
- One prompt per call. To continue a conversation, send the prior exchange inside a new prompt.
- The package bundles no CLI and stores no credential; a missing executable is reported as readable error text.
- Settings files and sub-agent definitions are passed through unchanged and can alter CLI hooks and permission rules, so only point them at content you trust.

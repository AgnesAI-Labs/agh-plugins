# Delegating a task to the Antigravity CLI

Use the `antigravity` child-agent provider when work should run in Google's Antigravity CLI instead of this host.

## Before you start

1. Confirm the CLI exists: `antigravity_launch_plan` with `transport` `acp` shows the exact command and argument vector the provider will run. If the plan reports a refusal, fix the configuration before delegating.
2. The provider reads its own plugin configuration for `command`, `args`, `model`, `reasoningEffort`, `agent`, `appDataDir`, `settings`, `settingsPath`, `transport`, `sessionMode`, `permissionMode` and `timeoutMs`. A per-request model still wins over the configured `model`.

## Delegate

- Start a child with the `antigravity` provider and one self-contained task. The task text is the whole prompt: the child never sees this conversation.
- State the goal, the working directory expectation and how to check the result. Do not include secrets; they would travel to the CLI process.
- On the default `acp` transport the child keeps its session: send follow-ups with `subagent_send_message`, stop the current turn with `subagent_interrupt`, and read the final text with `subagent_collect`.

## Choose the transport

- `acp` (default): persistent session, streamed text, follow-up messages, model and reasoning effort applied as session config options. Use it for anything that may need clarification.
- `oneshot`: exactly one headless invocation that must print a single JSON result envelope. Use it for short, fully specified tasks or when the CLI has no ACP support. Follow-ups are impossible and `manual` permission handling is refused.

## Permissions

- `auto` lets tool use proceed: on `acp` every permission request is answered with the advertised allow option, and on `oneshot` the CLI runs with its skip-permissions flag.
- `manual` never auto-approves. On `acp` the child reports `waiting_approval` and answers with the reject option, so nothing runs until the configuration changes; `oneshot` refuses the run before starting a process.
- Treat each delegated task as authority to act in its working directory.

## When it fails

- `Antigravity ACP did not answer session/prompt within … ms`: the turn outlived `timeoutMs`; raise the limit or shorten the task.
- `the Antigravity ACP session advertises no model option`: the CLI session cannot apply the requested model or effort; drop that setting.
- `Antigravity printed no JSON result envelope` on `oneshot`: standard output carried warnings or a different shape; read the first stderr line and narrow the task.
- `the agy-magpie wrapper supplies its own --settings`: the wrapper cannot take custom settings; use native `agy` or set `appDataDir`.

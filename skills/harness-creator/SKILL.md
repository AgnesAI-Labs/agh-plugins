---
name: harness-creator
description: >-
  Build, audit, and improve harnesses that make coding agents reliable: AGENTS.md/CLAUDE.md
  instruction files, feature/state tracking, verification gates, scope boundaries, session
  handoff, memory persistence, context budgets, tool-permission safety, and multi-agent
  coordination. Use this whenever a coding agent is unreliable across sessions — forgets context,
  drifts out of scope, claims "done" before tests pass, or starts each session inconsistently —
  or when creating or assessing AGENTS.md, CLAUDE.md, feature_list.json, init.sh, progress.md, or
  session-handoff files. Reach for it even if the user never says the word "harness."
license: MIT
---

# Harness Creator

Use this skill to make a repository easier for coding agents to start, stay in scope, verify work, and resume across sessions. Keep the harness small enough that agents actually follow it.

Not for model selection, prompt tuning in isolation, chat UI design, or general app architecture.

## Core Model

Every useful coding-agent harness has five subsystems:

| Subsystem | Minimal artifact | Purpose |
|---|---|---|
| Instructions | `AGENTS.md` or `CLAUDE.md` | Startup path, working rules, definition of done |
| State | `feature_list.json`, `progress.md` | Current feature, status, evidence, next step |
| Verification | `init.sh` or documented commands | Tests/checks the agent must run before claiming done |
| Scope | Feature dependencies and done criteria | Prevents overreach and half-finished work |
| Lifecycle | `session-handoff.md`, end-of-session routine | Makes the next session restartable |

## First Move

1. Inspect what already exists: instruction files, feature/state files, verification commands, docs, package manifests.
2. Ask only for missing context that cannot be inferred safely: target agent, desired file name, tolerance for structure, and whether overwriting is allowed.
3. Prefer a minimal harness first. Add memory, tool safety, multi-agent, or benchmark details only when the user's problem calls for them.

## Workflows

The bundled templates live in `templates/` next to this file. Read only the ones you need and copy their content into the target project.

### Create a harness

1. Detect the project type, package manager, and existing verification commands from its manifest and docs.
2. Copy `templates/agents.md` to `AGENTS.md` (or rename the heading for `CLAUDE.md`) and fill in `{{AGENT_FILE_NAME}}` and `{{PROJECT_PURPOSE}}`.
3. Create `feature_list.json` from `templates/feature-list.json` (shape documented by `templates/feature-list.schema.json`), keeping exactly one active feature with explicit dependencies and done criteria.
4. Create `progress.md` and `session-handoff.md` from their templates.
5. Write `init.sh` containing `set -euo pipefail` and the project's real verification commands, then `chmod +x init.sh`.
6. Never overwrite an existing file unless the user approves it; skip and report instead.
7. Explain what was created and how the user should replace placeholder feature entries.

If you cannot create files, provide the exact file contents and commands instead.

### Audit an existing harness

Score the five subsystems out of 100, using the artifact table above as the checklist:

- Instructions: `AGENTS.md`/`CLAUDE.md` exists, stays short, and names a runnable verification command.
- State: `feature_list.json` has entries with status, and `progress.md` is current.
- Verification: `init.sh` (or the documented commands) runs a real test command and is executable.
- Scope: the active feature has dependencies and done criteria.
- Lifecycle: `session-handoff.md` exists and the instruction file points at the end-of-session routine.

Report the five subsystem scores, the lowest-scoring area, and the first 2-3 changes that would improve reliability. Treat the lowest score as a candidate bottleneck; confirm with failures, logs, or task outcomes before claiming causality.

### Produce a report

Summarize the five subsystem scores, missing artifacts, and next changes as Markdown or a standalone HTML page when the user wants something shareable. Be clear that this is a structural benchmark: real effectiveness still needs before/after agent sessions on representative tasks.


## When to Read References

Read the bundled reference that matches the user's problem. Load only the one you need, to keep the context budget small:

- `references/memory-persistence-pattern.md` — memory across sessions.
- `references/skill-runtime-pattern.md` — reusable workflows as skills.
- `references/tool-registry-pattern.md` — permissions, tools, concurrency.
- `references/context-engineering-pattern.md` — context budget and progressive disclosure.
- `references/multi-agent-pattern.md` — delegation and parallel agents.
- `references/lifecycle-bootstrap-pattern.md` — hooks, startup, long-running work.
- `references/gotchas.md` — non-obvious failure modes.

## Design Rules

- Keep the root instruction file short: routing and invariants, not a full manual.
- Put project facts in project docs, not in the skill.
- Make verification commands explicit and runnable.
- Require evidence before marking a feature done.
- Use one active feature unless the harness has explicit multi-agent ownership boundaries.
- Prefer append/update state files over relying on chat history.
- Never hide destructive behavior in scripts; overwrites require explicit user approval.

## Deliverable Checklist

For a usable minimal harness, leave the target project with:

- [ ] `AGENTS.md` or `CLAUDE.md`
- [ ] `feature_list.json`
- [ ] `progress.md`
- [ ] `init.sh`
- [ ] Optional `session-handoff.md` for multi-session work
- [ ] Documented verification evidence or next action

If you cannot create files, provide exact file contents and commands instead.

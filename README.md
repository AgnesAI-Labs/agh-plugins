# Agent Squads for AGH

Agent squads are reusable team definitions: a named squad holds ordered member
definitions, and each member carries a runtime binding plus a brief that travels
with every task instead of being pasted into prompts.

This package ports the portable half of the upstream squad plugin onto AGH
plugin surfaces:

- `ctx.tools` — the squad ledger (`squads_catalog`, `squads_list`, `squads_read`,
  `squads_create`, `squads_update`, `squads_delete`, `squad_member_add`,
  `squad_member_update`, `squad_member_remove`), the run preparation tools
  (`squads_run_member`, `squads_run_squad`, `agents_delegate`) and the formation
  lifecycle (`squad_formation_plan`, `squad_formation_status`,
  `squad_formation_step`, `squad_formation_debrief`).
- `ctx.skills` — the bundled `agent-squads` playbook: member anatomy, the four
  formation plays, and the debrief evidence rule.

## What is preserved

- Squads with id, name, description, pinned workspace, Lead preset or Lead
  harness, order, and timestamps.
- Members with name, preset, permission, harness, model, reasoning effort,
  brief and appearance id; partial updates where an omitted field keeps its
  value and an empty string clears it; `confirm: true` for deletions.
- Relay, pincer, race and cover presets with the upstream play text, engineer
  count defaults, parallel/worktree flags and a reviewer distinct from every
  engineer.
- Formation operations with steps, per-step notes, lessons, reworks, objectives,
  budget caps and a pass/fail debrief history.

## What degrades honestly

Managed host sessions, system-prompt brief injection, live CLI streaming and
web routes are host process capabilities, not AGH plugin surfaces. A member
bound to a harness profile is spawned for real (exit code and output returned);
a managed member returns the prepared brief-prefixed prompt with code
`runtime-unavailable`. The profile page offers squad/member editing, run
controls and history, harness profile management and formation controls.
Deleting a squad or member is a destructive effect that goes through the
separate delete service and the Host approval flow; run controls use the
open-world run service.

## Ledger

`squads.json` lives under `$AGH_AGENTS_HOME`, else `$AGH_HOME/agents`, else
`~/.agh/agents`. Writes use a temporary file plus rename. An unreadable ledger
reports `ledger-unreadable` and never silently resets.

## License

Apache-2.0, as the upstream package.

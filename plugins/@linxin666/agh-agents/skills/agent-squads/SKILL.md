---
name: agent-squads
description: Design reusable agent squads and run relay, pincer, race or cover formations with the squads_* and squad_formation_* tools.
---

# Agent squads

A squad is a named, ordered set of reusable member definitions sharing one
workspace. A member carries a runtime binding and a brief that travels with
every task.

## Member anatomy

- `name` — unique inside the squad; the label the Lead sees.
- `preset` + `permission` — managed binding (`read-only`, `workspace-write`,
  `danger-full-access`); a teammate inherits its parent's permission.
- `harness` — external CLI binding, mutually exclusive with `preset` and
  `permission`; `model` and `reasoningEffort` may still override it.
- `brief` — reusable rules appended to the concrete task.

Partial update keeps omitted fields and clears on an empty string. Deletion
needs `confirm: true` and names what was deleted.

## Workflow

1. `squads_catalog` — read formations, member fields, permissions, squads.
2. `squads_create` — name the squad; optionally pass `members[]` and the whole
   roster is validated before the ledger write. Or add members one at a time
   with `squad_member_add`.
3. `squads_read` — confirm the roster and every brief.
4. `squads_run_member` — pass `memberId` and optional `firstMessage`. A member
   bound to a harness profile spawns that CLI and returns exit code plus
   output; a managed member returns the prepared brief-prefixed prompt with
   code `runtime-unavailable`. `squads_run_squad` spawns a harness Lead the same
   way; `agents_delegate` executes harness-bound members and otherwise returns
   the prepared task.

## Harness profiles

`harness_profiles_list` and `harness_profile_save` manage the external CLIs a
member or Lead can bind. Only the supported adapters are accepted (`codex`,
`claude`, `kimi`, `antigravity`); arbitrary executables are refused. A profile
receives the brief-prefixed prompt on stdin.

## Formations

- `relay` sequential with a check between steps; `pincer` parallel by area;
  `race` parallel worktrees with a comparison reviewer; `cover` engineer step
  then reviewer check.
- `squad_formation_plan` requires `formation` and `task`, plus `squadId` or an
  explicit `candidates[]` list. `scoutTarget` adds a read-only briefing scout.
  `skills[]` attaches private operation skills whose content is appended to
  every claimed prompt. `confirmBriefing` defaults to true: the operation opens
  in phase `briefing`, where only the scout may start until the human gate is
  released with `squad_formation_step { action: "confirm" }`. Pass
  `confirmBriefing: false` to open straight into `battle`.
- `squad_formation_step` action vocabulary: `next` (allowed slots and debrief
  readiness), `confirm` (release the briefing), `start` (claim `slotKeys` and
  get target/prompt), `report` (`reports[{slotKey, ok, summary, costCny?,
  costTokens?}]`; only claimed running slots, failures increment reworks and
  past `maxRework` pause the operation), `lesson` (`text`, optional `target`),
  `pause`, `resume` (refuses while over budget), `budget` (user-approved raise
  of `budgetCny`/`budgetTokens`, clears the budget pause when spend is back
  under the new cap), `end` (`lost: true` closes as lost).
- `squad_formation_status` without `operationId` lists presets and the 50 most
  recent operations.
- `squad_formation_debrief` runs every objective for real in the workspace with
  realpath traversal checks and a timeout. All exit 0 wins; failures keep the
  operation active and record lessons. With no objectives it wins only on
  `signoff: true`. Reported costs feed `budgetCny`/`budgetTokens`; exceeding a
  cap pauses with `pauseReason: "budget"`.

## Degradation

Managed host sessions, system-prompt brief injection, live CLI streaming and web
routes are not AGH plugin surfaces. The portable build keeps definitions,
briefs, formation state, objectives and gates, executes harness-bound members
and Leads by spawning their configured CLI, and ships a profile home page
(squad/member editor, run controls and history, harness profiles, formation
controls) plus a status line. Managed-session runs still return the prepared
prompt with code `runtime-unavailable`.

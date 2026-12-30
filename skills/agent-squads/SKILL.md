---
name: agent-squads
description: Define squads of agent members with briefs and pins, delegate each member with its brief verbatim, and drive a relay, pincer, race or cover formation through its briefing gate, step claims and objective debrief.
---

# Agent squads

A squad is a durable definition, not a running process. It holds a name, an optional pinned
workspace, an optional Lead runtime and a list of members. A member is a reusable definition:
display name, runtime, preset or harness, permission, model pin, reasoning effort and a brief.

## Read before you write

1. `squads_catalog` — limits, permissions, harness adapters, formations, recorded profiles.
2. `squads_list` — every squad with a compact roster and delegation targets.
3. `squads_read` — one complete definition, briefs included.
4. `harness_profiles` — the external CLI profiles a member may reference.

## Write a brief that survives delegation

The brief opens the member's first task verbatim. Give it four parts: role, definition of done,
constraints and reporting. Keep it under 8000 characters; the task is appended after it.

## Pins

- `permission` is one of `read-only`, `workspace-write`, `danger-full-access`. Any other value is
  refused on create and on update. A delegated teammate inherits the caller permission, so a pin
  states what the member needs rather than granting it.
- `model` and `reasoningEffort` are pins.
- `runtime: "harness"` requires a `harness` profile that exists and is enabled; add one with
  `harness_profile_add` (adapter `claude-code`, `codex`, `kimi-code` or `antigravity`, transport
  local or ssh, permissions `auto` or `manual`). A profile whose env names a credential is refused.

## Delegate

- `squads_roster` with a squad id and a goal returns the text a Lead reads: one row per member
  with runtime, pins, delegation target and the full brief, then the delegation contract.
- `squads_delegation_plan` returns a member's startup text and the launch contract.
- `agents_delegate` resolves a target (member name, `<squad> / <member>` handle, member id or
  `harness:<profileId>`) and opens the prompt with the brief verbatim. A harness target runs its
  CLI profile for real and returns the settled output. A host member cannot be started here, so it
  returns the launch contract and stays `awaiting-launch`.
- `squads_run_member` and `squads_run_squad` record a member or whole-squad run the same way and
  return the prompt, the roster and the Lead launch contract.

## Formation operations

`squad_formation_plan` creates an operation. Presets: `relay` (one engineer at a time, checked
before the next), `pincer` (disjoint areas in parallel, one whole review), `race` (the same task to
parallel attempts, reviewer picks the winner), `cover` (engineer step then reviewer check).

Arguments worth knowing: `engineerTargets` or `engineerCount` (default 3 for relay/pincer/race, 1
for cover), `reviewerTarget`, `scoutTarget`, `areas` (must be distinct, no `..`), `objectives`,
`cwd`, `confirmBriefing` (default true), `maxRework` (default 3) and `timeoutMs`.

Then drive it with `squad_formation_step`:

1. `action: "next"` lists the slots allowed right now.
2. During `briefing` only the scout slot may be claimed; an engineer claim is refused with
   `formation-gate`. Confirm with `action: "start-briefing"`, which moves the operation to `battle`.
3. `action: "start"` claims slots atomically and returns the work to launch; launch each claimed
   slot, then `action: "report"` with `reports: [{ slotKey, ok, summary }]`. A step advances only
   when every task in it finished ok; a failed task is reworkable until `maxRework`, and each
   failure leaves a lesson that the next briefing and the retried slot text both carry.
4. `action: "lesson"`, `"pause"`, `"resume"` and `"end"` are the operator controls.

`squad_formation_status` reads phase, tasks, reworks, lessons, debriefs and the allowed slots.

## Debrief runs real commands

`squad_formation_debrief` refuses while the operation is still in `briefing` or while steps remain.
Then it executes every objective through a shell inside the workspace root, refusing an absolute
dir, a `..` segment or a symlink escape, killing a hung command after `timeoutMs` and keeping the
last 8 KiB of output. The operation is `won` only when every objective exits 0; with no objective,
`signoff: true` is the only way. A failure stays in `battle` and records the failing tails and
lessons.

This plugin runs processes in two places: a harness profile you name is spawned one-shot with the
prompt on stdin (args verbatim, no shell), and a debrief runs the objectives you declared through a
shell inside the workspace root. Nothing else is executed.

## What stays with the caller

A harness profile is executed for real: the plugin spawns the configured CLI one-shot, feeds the
prompt on stdin and keeps bounded output tails. Formation playbooks `formation-relay`,
`formation-pincer`, `formation-race` and `formation-cover` are registered alongside this skill and
tell you the gates, area ownership and rework rules for the preset you are driving. A host session is not started, so a host member or
host Lead keeps the launch contract for the caller. The package ships an AGH Web panel (home entry "Agent squads") that queries the read-only service
`agents.squads` and renders the squads with their members and pins, the recent formation operations
with phase and step progress, and the recent runs with phase and exit code, plus a refresh action.
A `status.line` slot reports squad, open-operation and pending-run counts. Changes still go through
the tools: `squads_create` and `squad_member_add` to edit definitions, `squad_formation_step` to
drive a formation and `squads_settle_run` to settle a caller-started run.

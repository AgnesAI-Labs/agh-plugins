---
name: agent-squads
description: Design a squad of reusable agent members with briefs and pins, then run it by delegating each member with its brief verbatim.
---

# Agent squads

A squad is a durable definition, not a running process. It holds a name, an optional pinned
workspace, an optional Lead runtime and a list of members. A member is a reusable definition:
display name, runtime, preset or harness, permission, model pin, reasoning effort and a short
brief. Every run is a delegation you perform with the subagent tool, using the definitions here.

## Read before you write

1. `squads_catalog` — limits, permission names, the four formation presets and the published presets/models/workspaces; `squads_catalog_set` publishes that catalog.
2. `squads_list` — existing squads with a compact roster.
3. `squads_read` — one complete definition, briefs included.

Create only what is missing. A name is a lookup key when it is unique, so keep names distinct.

## Write a brief that survives delegation

The brief is the only text a member carries into its first task, and it opens that task verbatim.
Write it as instructions to the member, in the second person, with four parts:

- **Role** — what this member owns, in one sentence.
- **Definition of done** — the observable result, not a list of steps.
- **Constraints** — what it must not touch, and which commands need a human.
- **Reporting** — what it must run, show and leave unverified.

Keep it under 8000 characters. A brief that restates the task is wasted: the task is appended
after the brief on every delegation.

## Pins

- `permission` is a statement of what the member needs, for example `read-only` for research and
  review roles and `workspace-write` for implementation. A delegated teammate inherits the caller
  permission, so a Lead that cannot do the work cannot lend it to a member.
- `model` and `reasoningEffort` are pins. A pin the deployment cannot honour is stated in the
  reply instead of being silently dropped.
- `runtime: "harness"` names an external CLI harness profile by id; such a member runs outside the
  built-in subagent surface and takes no squad tool.

## Run a squad

1. `squads_roster` with the squad id and the goal: this is the text a Lead reads. Hand it to the
   Lead's first turn, or paste it as context when you are the Lead yourself.
2. `squads_delegation_plan` per member: returns the member startup text and the exact subagent
   call with `description` set to the member name and `prompt` opening with the brief verbatim.
3. Start the members, one shared task per work item, `blockedBy` for dependencies. Each teammate
   claims and finishes its own task.
4. Collect results, and report what ran, what it showed and what stayed unverified.

## Formations

`squads_formation_plan` turns a task into numbered steps for one of four presets:

- `relay` — one engineer at a time, a reviewer check after each handoff.
- `pincer` — every engineer takes a distinct area in one parallel step, then one final review.
- `race` — every attempt works the same task on its own `formation/<op>/<slot>` branch, and the
  reviewer compares branches to pick the winner.
- `cover` — engineer and reviewer steps alternate, so no increment goes unchecked.

The planner prefers a reviewer whose agent differs from the first engineer (a different harness
adapter, a harness versus a built-in session, or a different preset or model). It reports
`reviewerHeterogeneous: false` when the pool offers only one agent kind, and
`reviewerSeparateMember: false` when the reviewer has to review its own work. Never present that
as independence.

`squads_formation_status` reads a recorded operation or lists the recent ones; `squad_formation_step` advances it with next/start/report/lesson/pause/resume/end, and answering the briefing needs a human approval file.

Run records are read with `squads_runs` and closed with `squads_run_settle`.

## Limits of this runtime

This plugin records definitions, runs a bound CLI harness for real (one non-interactive turn, settled
on its exit code) and executes formation debrief objectives inside the workspace. It cannot open a
host agent session, so a host member or host Lead run is recorded as `awaiting-session` and settled
with `squads_run_settle`; never claim a host session was started. Harness profiles come from
`<AGH_HOME>/agent-squads/harnesses.json` and the catalog reports only id/name/adapter/description; an
ssh profile is refused rather than run locally. The deployment catalog comes from
`squads_catalog_set`, formation `skills` are written under
`<AGH_HOME>/agent-squads/private-skills/<name>/SKILL.md`, and a formation briefing advances only when
a human approval file with an explicit go/end answer exists.

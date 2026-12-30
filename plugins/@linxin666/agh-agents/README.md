# Agent squads

Reusable squad definitions for agent teams: a squad names a lead and an ordered list of members,
and every member carries a short brief, an optional preset, a permission and a model pin. The
plugin also plans coordination between those members through four formation presets.

## What it stores

- A **squad** is a name, an optional description, an optional pinned workspace and one lead runtime
  (a preset id or an external CLI profile, never both), plus its members.
- A **member** is a display name, an optional preset, permission, model pin, reasoning effort and a
  brief. A member bound to an external CLI harness binds no preset and no permission, because that
  process runs outside any session.
- Everything lives in one private ledger in the plugin state directory. Writes are atomic, the
  ledger is capped at 200 squads and 64 members per squad, and a refused request leaves it untouched.
- On a Host that exposes no private state directory the ledger is kept in process memory for the
  lifetime of the process, so a probe or a preview still answers instead of failing.

## Prompt text instead of a hidden runtime

This Host exposes tools, skills and services but no session gateway, subagent launcher or web route.
The plugin therefore supplies the text a lead or a teammate needs rather than starting processes:

- `squads_lead_brief` renders the lead roster: the lead pin, the goal, one row per member with the
  runtime, the pins and the **full** brief, and the delegation contract (one shared task per work
  item, a dependency edge for each prerequisite, each teammate claims and finishes its own task).
- `squad_member_prompt` renders that member's standing instruction plus the opening task message
  that carries the brief verbatim, so the brief survives follow-up turns wherever the caller runs it.
- `squads_catalog` states plainly which Host registries are absent, so a definition that names a
  preset or a model is understood as a pin kept as text, not as an achieved session setting.

## Tools

| Tool | Reads | Purpose |
| --- | --- | --- |
| `squads_catalog` | yes | permissions, runtimes, formations, field caps and which Host registries exist |
| `squads_list` | yes | every squad with lead, member count and compact roster |
| `squads_read` | yes | one complete definition, briefs and timestamps included |
| `squads_create` | no | create a squad |
| `squads_update` | no | rename, re-describe, re-pin workspace or lead |
| `squads_delete` | no | delete a squad and its members, `confirm: true` required |
| `squad_member_add` | no | add a member |
| `squad_member_update` | no | change any member field |
| `squad_member_remove` | no | remove one member, `confirm: true` required |
| `squads_lead_brief` | yes | lead roster text |
| `squad_member_prompt` | yes | member standing instruction and opening message |
| `squad_formation_presets` | yes | the four presets with rhythm and gate rule |
| `squad_formation_plan` | no | plan an operation and open its briefing gate |
| `squad_formation_status` | yes | one operation, or every operation |
| `squad_formation_step` | no | next, go, start, report, lesson, pause, resume, end |
| `squad_formation_debrief` | no | run the objectives for real and decide the win |

Every refusal is a named code (`team-not-found`, `member-not-found`, `invalid-request`,
`formation-gate`, `formation-paused`, `ledger-write-failed`) with one readable sentence.

## Formations

`relay` runs one engineer at a time with a review after each handoff. `pincer` assigns each
engineer a distinct area in one parallel step and reviews once at the end. `race` gives every
attempt the same task in a sibling branch (`formation/<op>/<slot>`) and lets the reviewer compare
branches. `cover` alternates engineer and review so two steps never pass unchecked.

A slot is startable only in the current step: while the briefing gate is unanswered only a scout
slot may start, and once work begins each step must report every task done before the next step
opens. Reports carry `ok`, a failure counts against `maxRework`, and an exhausted slot asks for the
user. `squad_formation_debrief` runs the recorded objectives for real inside the workspace root —
relative dirs only, traversal and symlink escape refused before anything runs — and the operation
is won only when every objective exits 0, or by `signoff: true` when no objectives are set. Because
it executes host commands it is declared destructive, open-world and approval-required.

The planner prefers a reviewer whose agent kind differs from the first engineer and reports
`reviewerHeterogeneous: false` when the pool offers only one kind, instead of claiming diversity it
does not have. Budgets are stored but reported as unmeasured, never as zero.

## Skill

The bundled `squad-formation-playbook` skill carries the same order of work as instructions: read
definitions, choose a preset, plan, answer the gate, claim, report three parts, record lessons.

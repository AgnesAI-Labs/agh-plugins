# Agent squads for Agnes Harness

Reusable squad definitions: a squad names a Lead runtime and a list of members, and each member
carries its own brief, permission, model pin and reasoning effort. The definitions live in a local
ledger, a Lead reads them as one roster, and each member starts from its brief verbatim.

## What it does

- **Squad ledger.** Squads and members are stored as JSON under the harness home
  (`$AGH_HOME/agent-squads/ledger.json`, or `~/.agh/agent-squads/ledger.json` when the variable is
  unset). Every write goes through a temporary file and a rename, so a crash cannot truncate the
  ledger. A damaged file is reported by name and left untouched.
- **Definition tools.** `squads_catalog`, `squads_list`, `squads_read`, `squads_create`,
  `squads_update`, `squads_delete`, `squad_member_add`, `squad_member_update`,
  `squad_member_remove`.
- **Roster composition.** `squads_roster` renders what a Lead reads: the squad, the goal, one row
  per member with runtime, pins, delegation target and the full brief, then the delegation
  contract. The brief is never truncated to a summary.
- **Member startup text.** `squads_delegation_plan` returns the text a member opens with — its
  brief verbatim, then the task — plus the exact subagent call to make.
- **Formation plans.** `squads_formation_plan` turns one task into numbered steps for `relay`,
  `pincer`, `race` or `cover`, and `squads_formation_status` reads what was recorded. The reviewer
  is chosen so its agent differs from the first engineer when the pool allows it, and the plan
  reports `reviewerHeterogeneous` and `reviewerSeparateMember` honestly when it does not.
- **One bundled skill.** `agent-squads` explains how to write a brief that survives delegation,
  which pins are honest, and how to run a formation.

## Tools

| Tool | Input | Result |
| --- | --- | --- |
| `squads_catalog` | `{}` | ledger location, permission names, formations, limits |
| `squads_list` | `{}` | every squad with a compact roster and delegation targets |
| `squads_read` | `{ squadId }` | the complete definition, briefs included |
| `squads_create` | `{ name, description?, workspace?, leadPreset?, leadHarness?, members? }` | the stored squad |
| `squads_update` | `{ squadId, name?, description?, workspace?, leadPreset?, leadHarness? }` | the stored squad |
| `squads_delete` | `{ squadId, confirm: true }` | what was deleted |
| `squad_member_add` | `{ squadId, name, runtime?, harness?, preset?, permission?, model?, reasoningEffort?, brief? }` | the member and the squad |
| `squad_member_update` | `{ squadId, memberId, ...fields }` | the updated member and squad |
| `squad_member_remove` | `{ squadId, memberId, confirm: true }` | what was removed |
| `squads_roster` | `{ squadId, goal? }` | the roster text a Lead reads |
| `squads_delegation_plan` | `{ squadId, memberId, task, name? }` | member startup text and the subagent call |
| `squads_formation_plan` | `{ formation, task, squadId?, candidates?, reviewerTarget?, areas? }` | the recorded operation and its steps |
| `squads_formation_status` | `{ operationId? }` | one operation, or the recent ones |
| `squads_runs` | `{ runId?, status?, limit? }` | recorded runs newest first |
| `squads_run_settle` | `{ runId, status, note? }` | the settled run |
| `squads_catalog_set` | `{ presets?, models?, workspaces?, replace? }` | the published deployment catalog |
| `squads_run_member` | `{ squadId, memberId, firstMessage? }` | a run record, the startup text and the subagent call |
| `squads_run_squad` | `{ squadId, goal?, firstMessage? }` | a squad run record, the Lead roster and its launch |
| `agents_delegate` | `{ target, prompt, name?, description? }` | the activation target and the exact subagent call |
| `squad_formation_step` | `{ operationId, action, slotKeys?, reports?, text?, target?, lost?, answer? }` | the advanced operation |
| `squad_formation_debrief` | `{ operationId, signoff?, timeoutMs? }` | objective exit codes, bounded tails and lessons |

A field passed to an edit replaces the stored value, `null` clears it, and an omitted field is
kept. A deletion or removal needs `confirm: true`.

## What this build does not do

The plugin API here serves tools, skills and a client slot: there is no session runtime, so a host
member or host Lead cannot be opened from this package. Those runs are recorded as
`awaiting-session` with their startup text and settled through `squads_run_settle`; a harness member
or harness Lead really runs its CLI through `lib/harness-run.mjs` and settles on the exit code.

Harness profiles come from `<AGH_HOME>/agent-squads/harnesses.json` and are validated (id, adapter,
transport, enabled) before any definition or run accepts them; the catalog exposes only id, name,
adapter and description so profile environment values never reach the transcript, and a profile with
ssh transport is refused with `harness-ssh-unavailable` rather than silently running on the AGH host. The deployment catalog published with
`squads_catalog_set` (presets, model routes with efforts, workspaces) is what `squads_catalog` reports
and what pin validation checks; with no catalog the tool says so instead of inventing choices.

The formation machine is real: `briefing` allows no engineer claim until a human approval record
`<AGH_HOME>/agent-squads/briefing/<askId>.json` exists, `paused` refuses claims, and
`squad_formation_debrief` runs every objective inside the workspace with symlink and `..` escapes
refused, marking the operation won only when every objective exits 0. Caller-supplied `skills` are
materialized as `SKILL.md` files under `<AGH_HOME>/agent-squads/private-skills/<name>/` and reported
as `privateSkills`; invalid names or empty content are refused. Budget spend is reported as
unmeasurable rather than faked. The browser half is an interactive composer palette declared through
`agnes.clientDescriptors`; it names the tools and copies a request, but does not read the ledger
directly because package UI code has no host read API. The one upstream behaviour with no equivalent
is pinning a permission onto a launched session: a member inherits the caller permission.

## Ledger format

```json
{
  "version": 1,
  "squads": [
    {
      "id": "sq_...",
      "name": "audit-squad",
      "workspace": "/srv/app",
      "leadPreset": "lead",
      "createdAt": 0,
      "updatedAt": 0,
      "members": [
        { "id": "mb_...", "squadId": "sq_...", "name": "reviewer", "runtime": "host",
          "permission": "read-only", "brief": "Review the change and give a verdict." }
      ]
    }
  ],
  "operations": []
}
```

## License

Apache-2.0.

# Agent squads for Agnes Harness

Reusable squad definitions: a squad names a Lead runtime and a list of members, and each member
carries its own brief, permission, model pin and reasoning effort. Definitions live in a local
ledger; a Lead reads them as one roster; a member starts from its brief verbatim; and a formation
operation can be planned, gated, reported and settled against real test objectives.

## What it does

- **Squad ledger.** Squads, members, formation operations, runs and harness profiles are stored as
  JSON under the harness home (`$AGH_HOME/agent-squads/ledger.json`, or
  `~/.agh/agent-squads/ledger.json` when the variable is unset), schema version 2. Every write goes
  through a temporary file and a rename, so a crash cannot truncate the ledger. A damaged file is
  reported by name and left untouched.
- **Permissions.** A member pin is exactly `read-only`, `workspace-write` or `danger-full-access`;
  any other value is refused on create and on update.
- **Harness profiles.** External CLI agents (`claude-code`, `codex`, `kimi-code`, `antigravity`)
  are stored with transport local or ssh, permission mode `auto` or `manual`, optional command,
  model, arguments, cwd and a non-secret environment. A member or a Lead may only reference a
  profile that exists and is enabled, and a referenced profile cannot be removed.
- **Roster and delegation text.** `squads_roster` renders what a Lead reads: the squad, the goal,
  one row per member with runtime, pins, delegation target and the full brief, then the delegation
  contract. `squads_delegation_plan` returns a member's startup text and the launch contract.
- **Runs and delegations.** `squads_run_member`, `squads_run_squad` and `agents_delegate` resolve
  the target, open the prompt with the brief verbatim and record the run with its launch contract in
  phase `awaiting-launch`. A harness member or harness Lead is executed for real: the enabled CLI
  profile is spawned one-shot with the prompt on stdin, its timeout applied and its output tails
  recorded, so the run settles or fails. A host session cannot be started by this plugin API, which
  serves no session runtime, so a host member keeps the launch contract for the caller.
- **Formation operations.** `squad_formation_plan` builds relay, pincer, race or cover with slots,
  numbered steps, a heterogeneous reviewer rule, objectives and a briefing gate;
  `squad_formation_step` claims slots, reports them, counts reworks, records lessons and pauses;
  `squad_formation_debrief` runs the objectives for real and settles the operation;
  `squad_formation_status` reads all of it.
- **Five bundled skills.** `agent-squads` explains briefs, pins, delegation and the formation gates; `formation-relay`, `formation-pincer`, `formation-race` and `formation-cover` carry the gates, area ownership, worktree and rework rules for the preset being driven.
- **One status slot.** `status.line` reports the squad count, open operations and runs still
  awaiting a launch.

## Tools

| Tool | Input | Result |
| --- | --- | --- |
| `squads_catalog` | `{}` | ledger, permissions, adapters, formations, harness profiles, limits |
| `squads_list` | `{}` | every squad with a compact roster and delegation targets |
| `squads_read` | `{ squadId }` | the complete definition, briefs included |
| `squads_create` | `{ name, description?, workspace?, leadPreset?, leadHarness?, members? }` | the stored squad |
| `squads_update` | `{ squadId, name?, description?, workspace?, leadPreset?, leadHarness? }` | the stored squad |
| `squads_delete` | `{ squadId, confirm: true }` | what was deleted |
| `squad_member_add` | `{ squadId, name, runtime?, harness?, preset?, permission?, model?, reasoningEffort?, brief? }` | the member and the squad |
| `squad_member_update` | `{ squadId, memberId, ...fields }` | the updated member and squad |
| `squad_member_remove` | `{ squadId, memberId, confirm: true }` | what was removed |
| `squads_roster` | `{ squadId, goal? }` | the roster text a Lead reads |
| `squads_delegation_plan` | `{ squadId, memberId, task, name? }` | member startup text and the launch contract |
| `squads_run_member` | `{ squadId, memberId, firstMessage? }` | the run record and its launch contract |
| `squads_run_squad` | `{ squadId, goal? }` | the run record, the roster and the Lead launch contract |
| `agents_delegate` | `{ target, prompt, name?, description? }` | `{ kind: "activation", name }`: a harness target executes and returns output, a host member returns the launch contract |
| `squads_runs` | `{ squadId?, kind?, phase?, limit? }` | the run history with phase, exit code and output tails |
| `squads_settle_run` | `{ runId, outcome, summary? }` | settles a caller-started run and clears the pending count |
| `squad_formation_plan` | `{ formation, task, squadId?, candidates?, engineerTargets?, engineerCount?, reviewerTarget?, scoutTarget?, areas?, objectives?, cwd?, confirmBriefing?, maxRework?, timeoutMs? }` | the operation, its roster and the allowed slots |
| `squad_formation_status` | `{ operationId? }` | one operation, or the presets and recent operations |
| `squad_formation_step` | `{ operationId, action?, slotKeys?, reports?, text?, target? }` | claimed slots, or the advanced operation |
| `squad_formation_debrief` | `{ operationId, signoff?, cwd?, timeoutMs? }` | the verdict, the objective results and the phase |
| `harness_profiles` | `{}` | adapters, permission modes and every stored profile |
| `harness_profile_add` | `{ name, adapter, transport?, sshHost?, permissions?, command?, model?, args?, env?, cwd?, description?, timeoutMs? }` | the stored profile |
| `harness_profile_update` | `{ profileId, ...fields, enabled? }` | the updated profile |
| `harness_profile_remove` | `{ profileId, confirm: true }` | what was removed; refuses while referenced |

A field passed to an edit replaces the stored value, `null` clears it, and an omitted field is kept.
A deletion or removal needs `confirm: true`.

## Formation lifecycle

`briefing` (only scout slots dispatch) → `start-briefing` → `battle` (steps advance only when every
task in the current step finished ok; a failed slot reworks up to `maxRework` and leaves a lesson) →
`squad_formation_debrief` → `won` when every objective exits 0, otherwise the operation stays in
`battle` with the failing tails recorded. `pause`, `resume` and `end` are available throughout.

## What stays with the caller

A harness profile runs for real: `squads_run_member`, `squads_run_squad` and `agents_delegate`
spawn the configured CLI one-shot with the prompt on stdin, apply its timeout and record the exit
code with bounded output tails. A host session is not started by this package, so a host member or
host Lead returns the launch contract for the caller. This package executes processes in two places, and nowhere else: a
harness profile named by a member or a Lead (or by an `agents_delegate` target) is spawned one-shot
with the prompt on stdin, its args verbatim and no shell; and a debrief runs the objective set
through a shell inside the workspace root with a directory-escape refusal and a timeout.

UI: the package ships an AGH Web panel (`client/agnes.client.json` and `client/client.js`, home entry "Agent squads") that queries the read-only service `agents.squads` and renders the squads with their members and pins, the recent formation operations with phase and step progress, and the recent runs with phase and exit code, plus a refresh action; a `status.line` slot reports live squad, open-operation and pending-run counts. The upstream pages that opened individual sessions, the live transcript and the `@` wake-up trigger are not part of this package, because the panel reads no session runtime.

## Ledger format

```json
{
  "version": 2,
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
  "operations": [],
  "runs": [],
  "harnessProfiles": []
}
```

## License

Apache-2.0.

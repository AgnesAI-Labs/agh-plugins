---
name: squad-formation-playbook
description: Coordinate a squad through one formation operation — choose relay, pincer, race or cover, answer the briefing gate, start a slot, and report what ran, what it showed and what stayed unverified.
---

# Squad formation playbook

Use these steps when a task is big enough to split across several agents that must not collide.

1. Read the definitions first. `squads_list` shows the stored squads; `squads_read` returns one
   complete definition with every member brief. `squads_catalog` names the permissions, runtimes
   and formation presets this Host offers.
2. Choose a formation. `relay` runs one engineer at a time with a review after each handoff,
   `pincer` gives each engineer a distinct area in one parallel step, `race` attempts the same task
   in sibling branches and lets a reviewer pick the winner, and `cover` alternates engineer and
   review so two steps never pass unchecked.
3. Plan it with `squad_formation_plan`. It records the operation, its slots, its steps, the
   objectives and the rework budget, picks a reviewer whose agent kind differs from the first
   engineer when the candidate pool allows it, and reports `reviewerHeterogeneous: false` honestly
   when it cannot. The plan opens in `briefing`.
4. Ask what may start with `squad_formation_step` and `action: "next"`: it lists the currently
   dispatchable slots. Answer the gate with `action: "go"` (the local substitute for a human
   briefing answer on a Host with no ask surface); `action: "end"` closes the operation without
   work, and `lost: true` records it as lost. While the gate is unanswered only a scout slot may
   start, and every other start is refused with `formation-gate`.
5. Work one step at a time. `action: "start"` with `slotKeys` claims an open slot of the current
   step — a later step stays refused until every task of the current step is done. Then
   `action: "report"` records the result for that slot with
   `reports: [{ slotKey, ok, summary? }]`; `ok` is required and `summary` is optional.
6. Report three parts for anything claimed complete: what you ran, what it showed, and what you did
   not verify. Write `none` explicitly for unverified work instead of leaving the part out.
7. A failed report counts against `maxRework`; when that budget is exhausted the answer names the
   exhausted slots so the lead can ask the user instead of retrying forever. Record a lesson with
   `action: "lesson"` and `text` whenever a step failed or a reviewer rejected work.
8. Finish with `squad_formation_debrief`: it runs the recorded objectives for real inside the
   planned workspace root and wins only when every objective exits 0, or with `signoff: true` when
   no objectives are set. A failure keeps the operation active and returns bounded output tails.

Budgets are recorded with the operation but stay unmeasured on a Host with no usage feed; the plan
says so instead of showing a spent figure of zero. Use `squad_formation_status` to read the live
phase, step, slot tasks and reports before starting new work.

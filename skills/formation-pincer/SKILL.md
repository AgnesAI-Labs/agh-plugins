---
name: formation-pincer
description: Drive a pincer formation: disjoint areas in parallel, with one whole review.
---

# Pincer formation playbook

Drive a pincer formation: disjoint areas in parallel, with one whole review.

## Rules

- Every engineer owns exactly one area; areas must be distinct and stay inside the workspace root.
- Claim every engineer slot in the same step so the work is genuinely parallel.
- Finish with one whole review of the combined result, not one review per area.

## Gates

- Only scout slots may start during `briefing`; confirm it before any engineer starts.
- Claim slots with `squad_formation_step` action `start`, report them with action `report`.
- A step advances only when every task in it finished ok; rework a failed slot up to `maxRework`.
- Run `squad_formation_debrief` only after every step is done: it executes the objectives for real.

## Reporting

For every slot, state what you ran, what it showed and what stayed unverified.
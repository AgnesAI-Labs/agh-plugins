---
name: formation-cover
description: Drive a cover formation: engineer step then reviewer check, never two unchecked steps.
---

# Cover formation playbook

Drive a cover formation: engineer step then reviewer check, never two unchecked steps.

## Rules

- Alternate one engineer step and one reviewer check for the whole operation.
- Never start the next engineer before the reviewer reports the previous step.
- Stop when the steps are exhausted, then debrief against the objectives.

## Gates

- Only scout slots may start during `briefing`; confirm it before any engineer starts.
- Claim slots with `squad_formation_step` action `start`, report them with action `report`.
- A step advances only when every task in it finished ok; rework a failed slot up to `maxRework`.
- Run `squad_formation_debrief` only after every step is done: it executes the objectives for real.

## Reporting

For every slot, state what you ran, what it showed and what stayed unverified.
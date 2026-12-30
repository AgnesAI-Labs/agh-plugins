---
name: formation-race
description: Drive a race formation: the same task to parallel attempts, then one comparison.
---

# Race formation playbook

Drive a race formation: the same task to parallel attempts, then one comparison.

## Rules

- Give every attempt the same task on its own branch under formation/<operation>/<slot>.
- Let each attempt work without merging; the reviewer compares the attempts afterwards.
- Run the objectives on the contender before landing anything.

## Gates

- Only scout slots may start during `briefing`; confirm it before any engineer starts.
- Claim slots with `squad_formation_step` action `start`, report them with action `report`.
- A step advances only when every task in it finished ok; rework a failed slot up to `maxRework`.
- Run `squad_formation_debrief` only after every step is done: it executes the objectives for real.

## Reporting

For every slot, state what you ran, what it showed and what stayed unverified.
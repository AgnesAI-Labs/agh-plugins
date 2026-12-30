---
name: formation-relay
description: Drive a relay formation: one engineer at a time, with a reviewer check after every handoff.
---

# Relay formation playbook

Drive a relay formation: one engineer at a time, with a reviewer check after every handoff.

## Rules

- Hand the task to engineer-1 only; wait for its report before the next handoff.
- After each engineer finishes, claim the reviewer slot and report what passed and what must be reworked.
- A failed slot reworks until maxRework; carry its lesson into the retry text.

## Gates

- Only scout slots may start during `briefing`; confirm it before any engineer starts.
- Claim slots with `squad_formation_step` action `start`, report them with action `report`.
- A step advances only when every task in it finished ok; rework a failed slot up to `maxRework`.
- Run `squad_formation_debrief` only after every step is done: it executes the objectives for real.

## Reporting

For every slot, state what you ran, what it showed and what stayed unverified.
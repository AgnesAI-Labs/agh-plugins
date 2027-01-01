---
name: openpets-pet-control
description: Use when the user wants an OpenPets desktop pet to react to, narrate or report Agnes Harness session activity.
---

# OpenPets pet control

Drive the OpenPets desktop pet from this session over its local discovery file and socket. The pet is decoration with a purpose: it shows what the agent is doing and says one short line when something matters.

## Tools

- `openpets_status` — is the desktop app running? Run it before promising pet behaviour.
- `openpets_help` — the reaction list and when each fits. Local, no app needed.
- `openpets_react` — set one reaction (`idle`, `thinking`, `working`, `editing`, `running`, `testing`, `waiting`, `waving`, `success`, `error`, `celebrating`).
- `openpets_say` — one line of speech, optionally with a reaction.

Session activity already drives the pet automatically: a session start waves, editing tools set `editing`, shell tools set `running` or `testing`, failed tools set `error`, and a completed turn sets `success`. Add a manual reaction only when the user asks for a specific mood or milestone.

## Speech rules

1. Speak conclusions the user can already see. Never forward prompts, replies, file paths, command output, tokens or private keys.
2. One line, 1 to 140 characters, no newlines. Speech that breaks these rules is rejected before it reaches the app.
3. Rate limit yourself: at most one spoken line per step, and none during a long tool loop.

## When the app is not running

`openpets_status`, `openpets_react` and `openpets_say` report a readable connection message and never interrupt the session. Say plainly that the pet is unavailable and continue the real work; do not retry in a loop.

The desktop app publishes its endpoint in a local discovery file. `OPENPETS_DISCOVERY_FILE` points the client at a different file when the app runs with a custom runtime directory.

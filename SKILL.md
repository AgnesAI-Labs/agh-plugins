---
name: openpets-companion
description: Inspect and drive the OpenPets desktop companion bridge for AGH — read the runtime snapshot, send one reaction, and understand the sanitized speech limits.
---

# OpenPets Companion

This package mirrors agent activity to the OpenPets desktop companion. Hooks do the
automatic work; the tools below are for inspection and deliberate one-off reactions.

## Tools

- `openpets_status` — read-only. Shows whether the bridge is enabled, which delivery
  channel is configured (companion client package, local HTTP endpoint, or none),
  per-reaction counters, and the most recent deliveries with their transport and
  outcome. Use it first whenever a reaction seems to be missing.
- `openpets_speech` — read-only. Lists the curated speech pools per reaction category
  (`thinking`, `success`, `error`, `permission`, `working`, `running`, `editing`) for
  the active locale. Pass `category` and `locale` to narrow the listing.
- `openpets_react` — sends one reaction with an optional speech line and reports
  whether the companion accepted it. It is not read-only: it performs a local
  delivery. If no channel is configured it returns an error result that names the
  missing channel instead of throwing.

## Automatic reactions

| AGH hook | Companion reaction |
|---|---|
| `before_step` | `thinking` |
| `turn_end` with reason `completed` | `success` |
| `turn_end` with `error`, `aborted`, `interrupted`, `budget` or `max_steps` | `error` |
| `request_error` | `error` |
| `approval_request` | `waiting` (permission speech) |
| `tool_result` for shell tools | `running` |
| `tool_result` for edit/write tools | `editing` |
| `tool_result` for read/search tools | `working` |

## Speech rules

Speech lines are normalized, stripped of URLs, secret-looking assignments, absolute
directory prefixes and markup, collapsed to one line, and capped at 120 characters.
A line that sanitizes to nothing is replaced by a curated pool entry, so the companion
never receives an empty bubble.

Delivery is throttled to one reaction per `minSpeechIntervalMs` (default 1200 ms) and
`success` is suppressed for five seconds after an `error`. Throttled or suppressed
reactions are counted, not queued.

## Configuration

Plugin config (or the matching environment variable):

- `enabled` — master switch, default `true`.
- `endpoint` / `OPENPETS_ENDPOINT` — full local URL that accepts a JSON POST body
  `{reaction, speech, source, at}`.
- `token` / `OPENPETS_TOKEN` — optional bearer token for that endpoint.
- `minSpeechIntervalMs` — minimum gap between bubbles, default `1200`.
- `deliveryTimeoutMs` — per-delivery timeout, default `500`.
- `speechLocale` — `en` or `zh`; defaults from the process locale.
- `enableToolEvents`, `enableApprovalEvents`, `enableRequestErrorEvents` — per-source
  toggles, all default to `true`.

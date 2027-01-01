# OpenPets Companion for AGH

Turns AGH agent activity into short speech bubbles and expressions on the
[OpenPets](https://openpets.dev) desktop companion: step start, turn end, request
errors, approval requests and tool activity.

This package is the AGH port of the upstream `@open-pets/dsh` Cordis plugin. The
upstream listener surface (`agent/status`, `agent/error`, `approval/request`,
`tools/result`) is replaced by AGH hook events, and the upstream typed client is used
when it is installed.

## What it does

| AGH hook | Reaction | Speech |
|---|---|---|
| `before_step` | `thinking` | curated thinking line |
| `turn_end` (`completed`) | `success` | curated success line |
| `turn_end` (`error`, `aborted`, `interrupted`, `budget`, `max_steps`) | `error` | curated error line |
| `request_error` | `error` | curated error line |
| `approval_request` | `waiting` | curated permission line |
| `tool_result` (shell tools) | `running` | sanitized tool description |
| `tool_result` (edit/write tools) | `editing` | sanitized file name |
| `tool_result` (read/search tools) | `working` | sanitized file name |

Speech is normalized, stripped of URLs, secret-looking assignments, absolute directory
prefixes and markup, collapsed to one line and capped at 120 characters. Lines that
sanitize to nothing fall back to a curated pool entry, so an empty bubble is never sent.
Delivery is throttled to one reaction per `minSpeechIntervalMs`, and `success` is
suppressed for five seconds after an `error`, matching the upstream behaviour.

Every dialog is fire-and-forget: a failing or missing channel is recorded and counted,
never raised into the agent loop and never awaited by a hook.

## Tools

- `openpets_status` — read-only runtime snapshot: enabled flag, channel, counters and
  the latest deliveries with transport and outcome.
- `openpets_speech` — read-only listing of the curated speech pools per category and
  locale.
- `openpets_react` — send one reaction with optional speech, returning the delivery
  outcome as text; failures come back as an error result with a readable reason.

A bundled `openpets-companion` skill explains the mapping and the limits to the model.

## Delivery channels

1. **Companion client package** — if `@open-pets/client` is installed in the runtime,
   reactions go through `createOpenPetsClient({ remote: false })` exactly like upstream.
   Disable with `useClient: false`.
2. **Local endpoint** — otherwise a JSON `POST {reaction, speech, source, at}` is sent to
   `OPENPETS_ENDPOINT` (or the `endpoint` config value) with an optional
   `Authorization: Bearer ${OPENPETS_TOKEN}` and a `deliveryTimeoutMs` timeout.
3. **No channel** — reactions are counted as held and reported by `openpets_status`.
   Nothing is retained after the process exits.

The endpoint is a plain local HTTP contract, so point it at the companion's own local
reaction listener. No host URL is assumed or invented here.

## Configuration

| Option | Env | Default | Description |
|---|---|---|---|
| `enabled` | — | `true` | Master switch for hooks and tools. |
| `endpoint` | `OPENPETS_ENDPOINT` | — | Full URL for the JSON reaction POST. |
| `token` | `OPENPETS_TOKEN` | — | Bearer token for that endpoint. |
| `useClient` | — | `true` | Prefer the installed companion client package. |
| `minSpeechIntervalMs` | — | `1200` | Minimum gap between speech bubbles. |
| `deliveryTimeoutMs` | — | `500` | Per-delivery timeout. |
| `speechLocale` | — | from locale (`zh` else `en`) | Speech pool language. |
| `enableToolEvents` | — | `true` | React to tool results. |
| `enableApprovalEvents` | — | `true` | Announce approval requests. |
| `enableRequestErrorEvents` | — | `true` | Announce request errors. |

## Differences from the upstream plugin

- The upstream stream-delta hook that extracted `⏵` status lines from assistant text has
  no AGH hook event. Progress is reported from `tool_result` instead; there is no
  partial-text hook to attach to.
- The plugin configuration surface is the AGH plugin config instead of a Cordis patch
  file. The upstream toggle names are kept.
- Curated speech pools are bundled here (English and Chinese) because the upstream
  speech package is a private workspace dependency.

## License

MIT

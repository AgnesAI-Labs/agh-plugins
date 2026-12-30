---
name: remote-wire-conformance
description: Check Remote Harness wire frames, capability negotiation, close semantics, byte limits, error codes and base64url payloads offline with this package's read-only tools.
---

# Remote wire conformance

Use these tools when you are implementing or debugging a Remote Harness endpoint
(a client, a host plugin, a relay or a gateway) and need the protocol rules
rather than a live server. Every answer is produced locally from the protocol
catalog; nothing is fetched and nothing is written.

## Which tool answers which question

- **Does this frame conform?** `protocol_frame_inspect` with `frameJson`. It
  decodes one UTF-8 JSON frame, prints the envelope (`v`, `id`, `type`,
  `timestamp`, payload keys), the exact UTF-8 byte count, and every problem it
  finds: a protocol version other than 1, a missing or non-string `id`, a
  non-finite `timestamp`, a `type` outside the control-frame and
  rpc/event-message catalogs, and a size above the 64 KiB control ceiling or the
  1 MiB relay ceiling. Call it with no argument to inspect a documented sample
  `hello` frame. Duplicate object keys are rejected, exactly as the upstream
  parser rejects them, and the error text never repeats parser content.
- **Which capabilities may the server select?** `protocol_negotiate` with
  `offeredJson` and `supportedJson`. The accepted set is the offered/supported
  intersection in supported order, and the selected protocol version is the
  highest common one. Capabilities the peer offered but the endpoint does not
  support are listed separately, because a server selecting one of them must be
  treated as a protocol violation.
- **What does this close mean?** `protocol_close_classify` with `code` and
  `reason`. Codes alone are not semantics: `4009` is a server shutdown only with
  reason `server shutdown`, while the same code with `heartbeat timeout` means
  the peer stopped answering. `4001` carries both the historical shutdown alias
  and the retryable `CONNECTION_FAILED` failure. `4003`/`4004` are terminal
  (another instance replaced this identity). Any unknown code is not retryable.
- **Which limit applies?** `protocol_limits` with an optional `query`. Units are
  `bytes`, `ms`, `count` or `events`.
- **Which error code belongs where?** `protocol_error_codes` with an optional
  `query` fragment and optional `group` (`protocol`, `auth`, `transport`,
  `harness`). The wire format accepts extension codes such as `CODEX_*` or
  `UPLOAD_*` that are not in this catalog.
- **Does this method or event exist?** `protocol_rpc_catalog` with `catalog`
  (`methods`, `events`, `control`, `messages`) and an optional `prefix`. The
  method catalog is the complete upstream set of 92 names, composed in the same
  order as the source index: transport upgrade, session transfer, attention,
  workspace git, model share, then the remaining business methods. Four method
  names in that catalog are wire values and appear byte-identical; they are not
  local API names.
- **What does this base64url value carry?** `protocol_base64url_codec` with
  `action` and `value`. Input is unpadded, uses only `A-Z a-z 0-9 - _`, and may
  not have a length of one modulo four.

## Reading the answers

A tool returns either a report or an error result. An error result means the
input itself was rejected (invalid JSON, duplicate keys, malformed base64url,
an unknown catalog name); the text names the rule that failed and shows the
accepted form. A report that lists `problems` means the frame parsed but breaks
envelope or size rules — the frame is still described so you can fix the field
that is named.

These tools describe protocol values; they never connect to a server, request
credentials, or change local state.

# Remote bridge (AGH community plugin)

Host half of a remote bridge for native clients: a loopback WebSocket ingress
that serves protocol v1 on `/ios/v1`, one-shot nonce pairing with an ES256
proof, a revocable device roster, sealed frames on negotiated connections and
the `ui_present` card channel.

## Tools

| tool | what it does |
| --- | --- |
| `remote_bridge_serve` | starts, stops or inspects the loopback `/ios/v1` listener (refuses non-loopback hosts) |
| `remote_bridge_status` | protocol minor, frame limit, listener state, pairing window, roster, sealed-frame suite, unavailable integrations |
| `remote_bridge_protocol` | served capabilities, every known method with whether this host serves it, hello answer, frame examples |
| `remote_bridge_pair_start` | mints one single-use pairing nonce (30 s) with its `expiresAt` |
| `remote_bridge_pair_complete` | pairs out of band with the one-shot `token`, `devicePubKey` (base64url SPKI DER) and an ES256 `signature` over the bound nonce; the token burns on first use |
| `remote_bridge_devices` | lists the roster with revocation state |
| `remote_bridge_revoke` | revokes one device id; the record keeps its revocation time |
| `ui_present` | sends one self-contained HTML page as a `ui.request` event to paired `ui.v1` clients and blocks for the first action |

The bundled skill `remote-bridge-protocol` documents the workflow.

## Pairing

`remote_bridge_pair_start` returns a one-shot bootstrap ticket: the token pair.begin must present and the nonce bound to it. A client first presents the one-shot bootstrap token in `pair.begin {token}`
(the token from the tool or from `GET /remote-bridge/pair/token`), then proves
the returned nonce with `pair.finish {devicePubKey, signature}` over the socket, or an
agent can call `remote_bridge_pair_complete` with that same `token`,
`devicePubKey` and `signature`. The answer is `{deviceToken, deviceId}`; the
roster stores only the SHA-256 hash of the token and the public key. Re-pairing
the same key rotates the token, and `remote_bridge_revoke` leaves a revocation
record. A later connection presents the token as `?token=` or
`Authorization: Bearer`; a revoked token falls back to the unpaired surface.

## Ingress

`remote_bridge_serve action=start` binds `127.0.0.1` (port 0 picks a free port)
and serves exactly `/ios/v1`, plus `GET /remote-bridge/pair/token` for loopback
callers. One text frame is one JSON object, at most 10485760 bytes;
`req`/`res`/`ev`/`ping`/`pong`; `ev.seq` starts at 1 per connection. Unpaired
connections reach `hello`, `pair.begin` and `pair.finish` only.

A dial with `?aead=1` must run the sealed handshake (`aead.hi`, `aead.accept`,
`aead.confirm`) before any protocol frame: P-256 ECDH, HKDF-SHA256 per-direction
AES-256-GCM keys, nonce `00000000 || counter(8, big-endian)`, AAD bound to the
protocol label, the transcript hash, a direction byte and the counter, and a
1024-entry replay window. Plaintext is only accepted on the loopback listener.

## Host scope

This host publishes no in-process session gateway to plugins, so `session.*`,
usage, relay, tunnel and push methods are recognised but answer the explicit
error `host-surface-unavailable`; `remote_bridge_status` lists them as
unavailable with a reason. The package registers the `shutdown` lifecycle hook; the
host publishes no approval or question hook event, so `approval.list`,
`approval.resolve` and `question.answer` have no source and are reported as
unavailable.

The source's desktop client half is adapted, not dropped: `client/agnes.client.json`
declares a `tool.call.toolview` row and `client/index.js` registers a React fill
that renders the `ui_present` page in a sandboxed iframe at the clamped card height
and shows its title, key, state and delivery count. A settings section names the pairing tool, the loopback token route and the
single-use rule; it renders no ticket itself. The footer pair seat with the QR
symbol is not reproduced, and `remote_bridge_status` reports that scope.

## Licence

Apache-2.0, from the upstream `LICENSE`.

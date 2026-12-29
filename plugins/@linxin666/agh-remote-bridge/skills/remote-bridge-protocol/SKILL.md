---
name: remote-bridge-protocol
description: Pair a native client over the remote bridge protocol v1 surface, complete the ES256 nonce proof, and manage the revocable device roster.
---

# Remote bridge protocol v1

Use this skill when a user wants a native phone or tablet client paired with this host, wants a paired device revoked, or asks how the protocol v1 frame surface looks.

## Workflow

1. Start the ingress with `remote_bridge_serve` (`action: "start"`) and read `remote_bridge_status` first. It reports the protocol minor, the published path, the frame limit, the pairing window, the roster and which host integrations are missing on this host.
2. Mint a pairing ticket with `remote_bridge_pair_start`. The answer carries the one-shot `token`, the nonce bound to it, its `expiresAt` and the listener `wsUrl` when the ingress is up.
3. Give the user the ticket once. It lives 30 seconds, is admitted only from this machine and is burned by the first `remote_bridge_pair_complete` call, even when the proof fails.
4. Call `remote_bridge_pair_complete` with the `token` from step 2, the client `devicePubKey` (base64url SPKI DER of a P-256 key) and its `signature` (base64url ES256 over the decoded nonce bytes, P-1363 or DER). On success the answer contains `device.deviceId` and the device `deviceToken` exactly once.
5. Over the socket a client uses `pair.begin {token}` and `pair.finish {devicePubKey, signature}`; `remote_bridge_pair_complete` does the same out of band with the same token.
6. Reconnect with the device token as `?token=` or `Authorization: Bearer`; a revoked token falls back to the unpaired surface.
7. Present an interactive page with `ui_present`; the call returns the user's first action as `{type, payload}`.
8. Use `remote_bridge_devices` to show the roster and `remote_bridge_revoke` to revoke a device id.

## Protocol facts

- One text frame is one JSON object on the path reported by `remote_bridge_protocol` (`/ios/v1`); frames are capped at 10485760 bytes.
- Frames: `{"t":"req","id","m","p"}`, `{"t":"res","id","ok","r"|"e"}`, `{"t":"ev","seq","m","p"}`, `{"t":"ping","ts"}` and `{"t":"pong","ts"}`.
- `seq` numbers the events one connection received and starts at 1; it is never a resumed history cursor.
- An unpaired connection reaches only `hello`, `pair.begin` and `pair.finish`.
- Untrusted public ingress requires sealed frames: P-256 ECDH, HKDF-SHA256 per-direction AES-256-GCM keys, a 12-byte nonce of four zero bytes plus an 8-byte big-endian counter, and AAD binding the protocol label, the handshake transcript, a direction byte and the counter. Envelope bytes are `version(1) || counter(8) || ciphertext || tag(16)`.
- A replayed or stale counter is dropped without closing the session; a fresh counter that fails authentication is tampering.

## What this host does not carry

This host publishes no in-process session gateway to plugins, so `session.*`, approval, usage, relay, tunnel and push methods are recognised but answer `host-surface-unavailable`, and `remote_bridge_status` reports them as unavailable with a reason. Pairing, the roster, the `/ios/v1` frame surface, `ui_present` and the sealed-frame math are served in full on the loopback listener.

## Guardrails

- Never store or restate a pairing nonce or device token beyond the call that produced it.
- Never mint nonces in a loop for the same user; one nonce per pairing attempt.
- Report a refusal with its code verbatim (`nonce-invalid`, `invalid-args`, `roster-full`, `device-not-found`).

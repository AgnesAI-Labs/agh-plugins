# Remote transport planners

Offline planning tools derived from a WebRTC/relay remote-transport client library. They do
not open sockets, read credentials or contact a relay server: every answer is arithmetic over
the caller's input, so it can be used to review a connection plan before it is dialed.

## Tools

| Tool | Purpose |
| --- | --- |
| `webrtc_relay_send_plan` | Token-bucket pacing for encrypted frames on the relay data plane, including burst overflow and socket high-water state. |
| `webrtc_serial_send_plan` | Admission limits of the serialized encrypted send queue and the resulting high/normal drain order. |
| `webrtc_control_lease_audit` | Control lease acknowledgements: accepted, rejected and the rejection reason, plus lease expiry. |

## Relay pacing model

`webrtc_relay_send_plan` reproduces the pacer used for relay data frames:

- tokens start at the burst size (default 384 KiB) and refill at the payload rate (default 1 MiB/s);
- a frame larger than the burst can only send after the bucket refills, so it is flagged;
- the socket buffer high-water mark (default 512 KiB) blocks the next send until the buffer drains.

## Serialized send queue model

`webrtc_serial_send_plan` reproduces the encrypted send queue:

- the queue holds at most 8 MiB and 256 entries; anything beyond that is rejected before it is queued;
- high-priority sends run first, but at most 8 in a row before one normal send is interleaved;
- rejected entries never consume the byte budget.

## Control lease model

`webrtc_control_lease_audit` reproduces the lease rules:

- an acknowledgement must arrive within 30 s of its request, otherwise it is a late ACK;
- the lease window is 300 s, and socket activity alone never renews it;
- mismatched connection ids, wrong lease lengths, empty tickets and unknown request ids are rejected
  with the same reason codes the library reports.

Timelines are supplied as relative milliseconds, which keeps the audit deterministic and testable.

## Notes

- All tools are read-only and local; nothing is sent anywhere.
- Relay servers, devices, tokens and tickets are caller-supplied identifiers only.

# OpenPets companion for Agnes Harness

The OpenPets desktop pet reacts to what this session is doing. The plugin talks to
the OpenPets app over its local discovery file and socket, so nothing leaves the
machine and the pet is optional: when the app is closed every call returns a
readable message and the session continues.

## What it registers

| Surface | Name | Purpose |
| --- | --- | --- |
| tool | `openpets_status` | Is the desktop app reachable, and which version is running |
| tool | `openpets_help` | Reaction list with when each one fits (local, no app needed) |
| tool | `openpets_react` | Set one pet reaction |
| tool | `openpets_say` | Speak one validated line, optionally with a reaction |
| hook | `session_start` | Waving |
| hook | `tool_call` | `editing`, `running`, `testing` or `working` from the tool name and shell command |
| hook | `tool_result` | `error` plus a rate-limited error line when a tool failed |
| hook | `turn_end` | `success` after a completed turn, suppressed for 5s after an error |
| hook | `shutdown` | `idle` |
| skill | `openpets-pet-control` | Usage, speech rules and troubleshooting for the agent |

Automatic reactions are fire-and-forget with 500 ms socket timeouts, so a slow or
missing desktop app never delays a tool call or a turn.

## Reactions

`idle`, `thinking`, `working`, `editing`, `running`, `testing`, `waiting`,
`waving`, `success`, `error`, `celebrating`.

## Privacy

Prompts, replies, tool arguments, tool output, file paths, URLs and secrets are
never sent to the app. Automatic lines come from a fixed pool; manual speech is
rejected when it is empty, longer than 140 characters, multi-line, or contains a
private key block.

## Connection

The app writes `ipc.json` into its runtime directory, for example
`~/Library/Application Support/OpenPets/runtime/ipc.json` on macOS and
`%APPDATA%\OpenPets\runtime\ipc.json` on Windows. On Linux the client looks first
at `$XDG_RUNTIME_DIR/openpets/ipc.json` when that directory exists, is owned by the
current user and has mode `0700`, and otherwise falls back to
`$XDG_CONFIG_HOME/OpenPets/runtime/ipc.json` (`~/.config/...` by default). Set
`OPENPETS_DISCOVERY_FILE` to point at a different file. Endpoints are an absolute
Unix socket path, an OpenPets named pipe (`\\.\pipe\openpets-*`) or a local
`tcp://host:port` address. Each request is one newline-delimited JSON line (`id`,
`version`, `token`, `method`, `params`) with the reply on a single line, using the
documented `status`, `pet.react` and `pet.say` methods.

## Troubleshooting

- **"the desktop app is not running"** — start OpenPets; the discovery file appears
  only while it is running.
- **"the local discovery data could not be read"** — the app is starting up or the
  file was replaced mid-session; retry once after a moment.
- **No reactions in a headless run** — expected. The app needs a desktop session.

## Development

```sh
npm test          # node --test test/
```

The tests use a temporary Unix socket and a temporary discovery file, so they need
no desktop app.

## License

MIT, inherited from the upstream OpenPets monorepo (`packages/pi`).

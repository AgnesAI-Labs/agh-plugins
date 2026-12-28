# Command Code provider for Agnes

Registers the `commandcode` model provider route against the Command Code
Provider API (`/provider/v1/chat/completions`, OpenAI-compatible SSE), adds three
read-only tools, the `commandcode.session` cost projection, the
`commandcode-setup` skill and an editable browser page.

Converted from the unofficial `pi-commandcode-provider` lineage, source release
0.21.7 (MIT). Kept: the pure-HTTP usage report (`commandcode_usage`), passive
key rotation on 401/403/429, the full 119-id snapshot catalog with image flags,
image forwarding as `image_url`, per-endpoint failure text, the session cost
fold, and the vendored per-1M price table (`client/prices.js` for the page,
`prices.mjs` for the projection).

Not ported: the official CLI transport (`/v1/generate`), the browser login
callback server, web search, and the source's TUI settings section. The browser
page is a self-contained settings/usage page rather than a rebuild of the React
panels, which would need a bundler this package does not carry.

## Install

```
agh plugins add ./candidate --yes
```

Then set the key and pick a model:

```
export COMMANDCODE_API_KEY="…"
```

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `apiKeyEnv` | `COMMANDCODE_API_KEY` | Environment variable holding the primary key |
| `accounts` | empty | Extra slots: `{ label, apiKeyEnv }` or `{ label, apiKey }` |
| `apiBase` | `https://api.commandcode.ai` | Gateway base URL, no trailing slash |
| `models` | bundled snapshot | Comma-separated model ids replacing the catalog |
| `zdr` | `false` | Send `x-cmd-zdr: 1` on every chat request |
| `maxTokens` | unset | Sent as `max_tokens` when set |
| `requestTimeoutMs` | `300000` | Header budget |
| `streamIdleTimeoutMs` | `300000` | Idle budget between stream chunks |

## Tools

- `commandcode_models` — catalog, gateway, provider and projection registration
  state, configured key count; no network.
- `commandcode_usage` — `/v1/usage/summary?since=` per configured account.
- `commandcode_account` — `/v1/whoami` with the first usable key.

## Projection

`commandcode.session` folds `turn_end` / `model_usage` events into a session
cost: it reads input, output and cache-read token counts from the event, prices
them with the vendored table (context tiers selected by prompt size, slug
overrides applied), and exposes `sessionCost`, `lastTurnCost` and the last 64
turn costs. Whether the host accepted the registration is reported by
`commandcode_models`.

## Browser page

`agnes.clientDescriptors` points at `client/agnes.client.json`, whose entry
`client/index.js` exports `mount(container)` (renders `client/index.html` in an
iframe) and `describe()`. The page edits the gateway, key variable, account
slots, the model allowlist, ZDR and both timeouts, persists the draft locally,
exports a ready-to-paste plugin config, prices a turn from the vendored table,
probes `/v1/usage/summary` with a one-off key that is never stored, and keeps a
local history of those probes.

## License

MIT. See `LICENSE`.

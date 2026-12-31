# agh-connect-workbuddy

WorkBuddy tools and skills for AGH, over the real gateway and the real on-disk state.

## Client panel

The package ships one client descriptor (`client/agnes.client.json`, id `workbuddy-tool-result`) whose entry module `client/index.js` registers four surfaces: `tool.call.toolview` (tool name, status and a JSON result table or preformatted fallback with explicit truncation), `settings.section` (credential sources, `workbuddy_login` and the status/credits tools), `settings.section.icon` (the section icon) and `conversation.composer.dock` (a one-line hint). Placeholder panels that only rendered a constant label were removed rather than shipped as fake UI.

## Tools

The two paid media tools are off by default, matching the source settings: they register only when `tools.image` / `tools.video` is enabled in the package settings (toggle with `workbuddy_model_settings` action `tool`, or set `WORKBUDDY_IMAGE_TOOL=1` / `WORKBUDDY_VIDEO_TOOL=1`), and every call additionally requires `confirmSpend: true`.

| Tool | Scope | Notes |
| --- | --- | --- |
| `workbuddy_gateway_catalogue` | network, read-only | `GET /v3/config` on the region billing host with the plugin credential; renders models with credit multipliers |
| `workbuddy_credit_ledger` | local, read-only | Summarises `agh-connect-workbuddy/ledger/.workbuddy-ledger.<region>.<account>.json`: newest balance, day-over-day change, package split, streak, expiry |
| `workbuddy_record_balance` | local write | Adds one day snapshot to that ledger (atomic rename, mode 0600, 60-day retention) |
| `workbuddy_accounts` | local, read-only | Credential file names, vault directory entries, pool/device/day-done files with sizes; token values are never printed |
| `workbuddy_pool` | local, read-only | Per-account probe fact, last balance reading and current rotation from `agh-connect-workbuddy/pool.<region>.json`;
| `workbuddy_pool_record` | local write | Record one account probe result and balance into that store; run it before reading or rotating | |
| `workbuddy_pool_rotate` | local write | Switches the account this package uses for that region: writes the pool rotation record and `agh-connect-workbuddy/active.<region>.json`, and the credential loader then prefers that account plugin-scoped token file |
| `workbuddy_draw_image` | network, spends credits | `POST /v2/images/generations`, or `/v2/images/edits` when `image` is supplied; requires `prompt` and `size`, accepts `image` as an array of up to 4 references (converted to data URLs), `model`, and `watermark` (mapped to the miora `footnote` field) |
| `workbuddy_draw_video` | network, spends credits | `POST /v2/videos/generations` then polls `/v2/videos/tasks` every 5 s up to 600 s; exposes the source fields `image`, `last_image`, `reference_images`, `reference_videos`, `reference_audios`, `seconds`, `resolution`, `aspect_ratio`, `negative_prompt`, `enable_audio`, `model`; when `model` is omitted the first video model in the region catalogue is used |
| `workbuddy_checkin` | network, domestic only | Claim today check-in once; the local day is recorded so a repeat call does not claim twice |
| `workbuddy_credits` | network, domestic only | Measured balance from `/v2/billing/meter/get-user-resource` with the source row rules, or the enterprise table with `enterprise: true` |
| `workbuddy_pool_failover` | local write | Apply the cascade policy: an explicit 6004 pauses the pool 5/10/20/40/60 minutes by distinct-account escalation, any other status pauses that account for a minute |
| `codebuddy_ask` | local process | CodeBuddy CLI in stream-json mode: prompt on stdin, permission requests denied; token from the region environment variable |
| `workbuddy_growth` | network, domestic | Growth status (heatmap + streak, `/v2`-then-bare) and tier redeem with `client_token` and `confirmSpend` |
| `workbuddy_travel` | network, domestic | Buddy travel status/config, depart and claim with `confirmSpend` |
| `workbuddy_benefits` | network, domestic | Compensation/gift status and claim with `confirmSpend`, then re-read |
| `workbuddy_login` | network | Browser sign-in start/poll/status; saves the token at mode 0600 without printing it |
| `workbuddy_logout` | local write | Removes this package token files and the active-account record |
| `workbuddy_status` | local, read-only | Credential source, rotation candidates, gateway base, model-route state, cached catalogue, ledger and pool summary |
| `workbuddy_search` | network, read-only | WorkBuddy-backed search via `/agenttool/v1/search` |
| `workbuddy_alias` | local write | Account aliases with validation, de-duplication and clearing |
| `workbuddy_transfer` | local write | Export/import the package credential bundle |
| `workbuddy_model_settings` | local write | Enable/disable models, override image input, set default effort |
| `workbuddy_session_account` | local write | Bind a session to an account |

| `workbuddy_usage` | local, read-only | Recorded model token usage per region with `format: json` support |

## Skills

`workbuddy-draw-image`, `workbuddy-draw-video`, `workbuddy-credit-overview` carry the call-time rules: confirm before spending, keep the two regions separate, quote the multiplier, relay upstream refusals.

## Credentials

Tokens are resolved in this order: `WORKBUDDY_CN_TOKEN` / `WORKBUDDY_GLOBAL_TOKEN` (or `WORKBUDDY_TOKEN`), then a plugin-scoped file `<AGH_HOME>/agh-connect-workbuddy/tokens/<region>.json` (or `<region>.<account>.json`). Reading the WorkBuddy desktop app credential is opt-in only: set `WORKBUDDY_USE_DESKTOP_LOGIN=1` to adopt a signed-in desktop session; without it the package reads no other application state.

`workbuddy_pool_rotate` records the chosen account in `<AGH_HOME>/agh-connect-workbuddy/active.<region>.json`; the credential loader prefers that account\u0027s token file, so the gateway, media and check-in calls follow the selection.

Media results are downloaded and saved under `agh-connect-workbuddy/media/` (mode 0600, 200 MiB cap) and the reply carries the local path next to the upstream URL.

## Scheduled check-in

Set `WORKBUDDY_AUTO_CHECKIN=1` to run the automatic domestic check-in tick (every six hours, guarded by the local day store, cleared through the plugin effect on unload). Without the variable nothing is claimed automatically.

## Not shipped

Also not converted: the full settings card and ledger panel of the source, the host web-search provider takeover and any UI for per-session account binding.

## Selecting the model route

The adapter registers the `workbuddy` / `workbuddy-global` routes, but a fresh profile still needs a model-adapter selection before a session can use them: in an isolated home, `agh doctor extensions --json` reports `No model provider is configured`. The package cannot perform that profile selection itself, so pick the adapter (Settings → model adapter) or add the provider entry to the profile, after which the routes appear in the picker.

## Projection

The package declares and registers the `workbuddy.credits` projection (capability `{name, inputEventTypes: [workbuddy/credits-read], maxStateBytes: 4096}`, state `{total, region}`) and emits the event whenever a balance is measured. The host exposes projection state to extensions through `ports.projections.read`, not to the client module, so no panel renders it yet; the same number is available to users and scripts through `workbuddy_credits` (Markdown or `format: json`).

## Install

Add the packed archive, enable the package, restart the session. Set WORKBUDDY_CN_TOKEN (and/or WORKBUDDY_GLOBAL_TOKEN), or place the token in the plugin-scoped token file described above; nothing else is required.

## License

MIT

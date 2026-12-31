---
name: workbuddy-credit-overview
description: Read WorkBuddy credits, catalogue, ledger, pool and login state through the package tools, and keep the two regions separate.
---

# WorkBuddy credit overview

Use this skill when someone asks what their WorkBuddy balance is, which models exist and what they cost, how much they spent, or why a tool reports a missing token.

## Ground rules

1. **Read before claiming.** A balance is only a balance when `workbuddy_credits` returned it; a ledger row is a recorded sample, not a live figure.
2. **Regions are separate.** `cn` and `global` never combine. Every tool takes an optional `region` and defaults to `cn`.
3. **No credentials in output.** Never print, paste or ask for a token. Tokens come from `WORKBUDDY_CN_TOKEN` / `WORKBUDDY_GLOBAL_TOKEN` (or `WORKBUDDY_TOKEN`) or a plugin-scoped file; nothing else.
4. **No invented parameters.** Each tool takes only what its schema declares — mostly just `region`. Do not pass file paths, pasted JSON or account lists.

## Workflow

1. **Balance.** Call `workbuddy_credits` (optionally `{ "region": "cn" }`). It posts the documented resource query, applies the upstream rules (credits unit or `resource_points`, cycle remain preferred, `*Precise` preferred, monthly resources kept, exhausted gifts dropped) and answers `剩余积分 <n>；计入 …；剔除 …`. If it reports that the account id is unknown it also says the ledger was not written — that is deliberate, so one account's sample never overwrites another's.
2. **Catalogue.** Call `workbuddy_gateway_catalogue` with `{ "region": "cn" }` or `{ "region": "global" }`. It fetches `/v3/config` itself and renders model, name, credit multiplier and image support. There is no catalogue argument: never ask the user to paste one.
3. **Ledger.** Call `workbuddy_credit_ledger` (`region` optional, `limit` optional) to read the recorded `.workbuddy-ledger.<region>.<account>.json` days: newest balance, change since the previous sample, package split, streak and expiry. To add a sample, `workbuddy_record_balance` takes `total` plus any breakdown read from upstream.
4. **Login state.** Call `workbuddy_accounts` with no arguments. It lists which `.workbuddy-*` files exist, their sizes and declared expiry, and states plainly that the plugin does not take tokens from them.
5. **Pool.** `workbuddy_pool` reports per-account probe facts, shared balance readings and the current rotation; `workbuddy_pool_rotate` changes the active account (writes `agh-connect-workbuddy/active.<region>.json`, which the credential loader prefers).

## What the tools do not do

- They never switch the WorkBuddy desktop login and never read its credential documents for a token.
- A scheduled domestic check-in runs every six hours only when WORKBUDDY_AUTO_CHECKIN=1; otherwise `workbuddy_checkin` claims only when you call it. Growth status/redeem is `workbuddy_growth`, buddy travel is `workbuddy_travel`, benefits are `workbuddy_benefits`, and pool pauses recorded by `workbuddy_pool_failover` are consumed automatically by the request path.

- They register the two WorkBuddy model routes (workbuddy, workbuddy-global) at load, with the state reported by `workbuddy_status` under 模型路由.

When a tool answers that no token is available, the remedy is to set the region environment variable or write `agh-connect-workbuddy/tokens/<region>.json` with an `accessToken` field; logging in to the desktop client does not help this package.

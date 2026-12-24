---
name: cost-meter
description: Explain and operate session cost accounting — bundled per-token price catalog, per-request estimates with cache and long-context tiers, local ledger rollups, and peak/off-peak pricing.
---

# Cost Meter

Use this skill when a user asks what a session, model or day costs, wants a
request priced before running it, or needs a local cost ledger interpreted.

## Price catalog

The package bundles `pricing.json` next to `index.mjs`
(`node_modules/agh-cost-meter/pricing.json` in an installed profile). Its shape:

```json
{
  "providers": {
    "<provider>": {
      "models": {
        "<model-id>": {
          "input": 10, "output": 50,
          "cachedInput": 1, "cacheWrite": 12.5,
          "longContext": { "aboveInputTokens": 272000, "cacheMiss": 20, "cacheHit": 2, "cacheWrite": 25, "output": 75 }
        }
      }
    }
  }
}
```

Every rate is per one million tokens. A row without `currency` is in USD. Read
the file with the normal file tools; resolve a model by `provider:model`, or by a
bare model id when exactly one provider matches.

Sample rows (USD per 1M tokens, from the bundled catalog):

| provider | model | input | cachedInput | cacheWrite | output |
| --- | --- | --- | --- | --- | --- |
| openai | gpt-6-astra | 10 | 1 | 12.5 | 50 |
| openai | gpt-5.6-sol | 5 | 0.5 | 6.25 | 30 |
| anthropic | claude-opus-4-6 | 5 | 0.5 | 6.25 | 25 |
| moonshot | kimi-k2.5 | 0.6 | 0.1 | - | 3 |
| z-ai | glm-5 | 1 | 0.2 | - | 3.2 |

The table above is an orientation aid only. For any number you report, read the
row from `pricing.json` — the catalog is the source of truth and its values win.

## Estimating one request

1. `input` is the total prompt token count, including cached tokens.
2. `cacheRead` and `cacheWrite` are subsets of `input`, billed at their own
   rates, so uncached input is `input - cacheRead - cacheWrite`.
3. Cost = uncachedInput/1e6 × inputRate + cacheRead/1e6 × cacheReadRate +
   cacheWrite/1e6 × cacheWriteRate + output/1e6 × outputRate.
4. If `input` exceeds `longContext.aboveInputTokens`, the long-context rates
   replace the base rates for the whole request — not just the excess.
5. A row without `cachedInput` bills cached reads at the plain `input` rate; a row
   without `cacheWrite` bills cache writes at the plain `input` rate.

## Ledger rollup

The metering host records `ledger.json` under
`$AGH_HOME/storages/cost-meter/ledger.json` (default `~/.agh`). Shape:

```json
{ "days": { "2026-12-18": { "cost": 1.23, "apiCost": 1.23, "calls": 42, "input": 900000,
  "output": 20000, "cacheRead": 400000, "cacheWrite": 0, "reasoning": 0,
  "sessions": [ { "id": "…" } ],
  "byProviderModel": { "openai:gpt-6-astra": { "cost": 1.1, "calls": 30, "input": 800000 } } } } }
```

Summarize only recorded values: sum `cost`/`apiCost`/usage across days, count
sessions, and rank `byProviderModel` buckets by cost. Do not re-price history and
do not backfill missing usage. If the file is absent, say that cost data appears
after the metering host records its first billable call.

## Reporting rules

1. Never invent a rate for a model missing from the catalog; report the gap and
   ask for an explicit rate.
2. Keep currencies apart. Do not sum a non-USD row with USD rows.
3. Show the breakdown (input, cacheRead, cacheWrite, output); a low total driven
   by cache reads is not a price cut.
4. Round for display only; keep full precision in any file you write.
5. State the peak/off-peak assumption explicitly when a provider bills windows
   differently — the catalog carries one rate row per model.

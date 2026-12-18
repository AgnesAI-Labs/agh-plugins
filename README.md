# agh-cost-meter

Session cost accounting for the AGH host, delivered as the bundled `cost-meter`
skill plus a multi-vendor per-token price catalog.

## What ships

| File | Purpose |
| --- | --- |
| `index.mjs` | Registers the `cost-meter` skill; its body is read from the package. |
| `skills/cost-meter/SKILL.md` | Estimation rules, ledger shape, reporting rules and sample rows. |
| `pricing.json` | 478 catalogued models across 24 providers, per-1M-token rates. |

## Pricing catalog

`pricing.json` holds `providers.<provider>.models.<model>` rows with `input`,
`output`, optional `cachedInput` and `cacheWrite` rates per one million tokens,
and an optional `longContext` tier with `aboveInputTokens`, `cacheMiss`,
`cacheHit`, `cacheWrite` and `output` rates. A row without `currency` is in USD.

Estimation rules:

- `cacheRead` and `cacheWrite` tokens are subsets of the total prompt tokens, so
  uncached input is `input - cacheRead - cacheWrite`.
- A request whose `input` exceeds `longContext.aboveInputTokens` is billed at the
  long-context rates in full.
- A model absent from the catalog is reported as a gap; no rate is invented.

## Ledger

The metering host records `ledger.json` under
`$AGH_HOME/storages/cost-meter/ledger.json` (default `~/.agh`): `days.<date>`
rows with `cost`, `apiCost`, usage counters, `sessions`, and `byProviderModel`
buckets. The skill explains how to summarize recorded values only — no
re-pricing and no backfill.

## Install

```sh
agh plugins add ./agh-cost-meter-1.9.120.tgz
```

## License

MIT. The price catalog is derived from the upstream project's published price
table.

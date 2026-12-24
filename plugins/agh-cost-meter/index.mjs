/* Cost meter for AGH: session/model cost accounting guidance.
 *
 * Source call shape (upstream cost plugin): a host service `costMeter` that
 * priced requests from a multi-vendor token catalog and rolled up a local
 * ledger, plus a web panel rendering the same numbers.
 *
 * AGH mapping: this package registers the `cost-meter` skill. The skill carries
 * the accounting rules and a curated price table, and points at the bundled
 * `pricing.json` catalog (same shape as the upstream catalog rows: per-1M-token
 * input / cachedInput / cacheWrite / output plus optional long-context tiers).
 * The agent reads the catalog and applies the rules with its normal file and
 * arithmetic capabilities; no host change and no network access are needed.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'cost-meter'

export const inject = ['skills']

const HERE = fileURLToPath(new URL('.', import.meta.url))

const FALLBACK_BODY = `# Cost Meter

Price model usage from the bundled pricing catalog and roll up a cost ledger.
Catalog rows are per one million tokens with input, cachedInput, cacheWrite and
output rates, plus an optional longContext tier (aboveInputTokens, cacheMiss,
cacheHit, cacheWrite, output). Cached tokens are a subset of prompt tokens, so
uncached input is input - cacheRead - cacheWrite. Never invent a rate for a
model missing from the catalog; report the gap instead.
`

export const main = {
  apply(ctx) {
    let body = FALLBACK_BODY
    try {
      body = readFileSync(join(HERE, 'skills', 'cost-meter', 'SKILL.md'), 'utf8')
    } catch (err) {
      ctx.logger?.warn?.(`[cost-meter] skill body unavailable: ${err.message}`)
    }
    ctx.skills.register({
      name: 'cost-meter',
      description: 'Explain and operate session cost accounting: bundled per-token price catalog, per-request estimates with cache and long-context tiers, local ledger rollups and peak/off-peak pricing.',
      body,
    })
  },
}

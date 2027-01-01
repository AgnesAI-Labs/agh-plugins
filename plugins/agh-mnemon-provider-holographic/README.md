# agh-mnemon-provider-holographic

Local structured-fact memory for AGH: trust scoring, entity resolution and
composable retrieval over one JSON fact store on this host.

No external server, no API key, no network call. The plugin owns its own JSON
format, so a store written by another tool only needs `version: 1` and a `facts`
array to be readable here.

## Use

Install the package, then talk to it through the `holographic_*` tools:

| tool | what it does |
| --- | --- |
| `holographic_status` | resolved store path, health, fact/entity/edge totals, per-category counts, top entities |
| `holographic_search` | ranked recall by normalized relevance times the fact trust score |
| `holographic_list` | newest facts first, optional category; delegates to search when a query is given |
| `holographic_related` | facts related to one id through shared entities and shared content terms |
| `holographic_graph` | node and edge snapshot of facts plus their entities |
| `holographic_remember` | store one fact; identical content is skipped |
| `holographic_forget` | hard delete of one fact id |

The `holographic-memory` skill bundles the same workflow as guidance: check
status, remember one fact per call, recall before answering, confirm an id
before deleting.

## Settings

| variable | meaning | default |
| --- | --- | --- |
| `AGH_HOLOGRAPHIC_STORE_PATH` | fact store path; absolute, or relative to the AGH state directory | `<state>/holographic/store.json` |
| `AGH_HOLOGRAPHIC_DEFAULT_TRUST` | trust for facts stored without `importance`, 0-1 | `0.5` |
| `AGH_HOLOGRAPHIC_MIN_TRUST` | recall trust floor, 0-1 | `0.3` |

`<state>` is `$AGH_HOME/state` when that variable is set and `~/.agh/state`
otherwise, which keeps one sandboxed AGH home self-contained.

## Mapping notes

The converted source is a Memory Spaces provider child: it declares a provider
descriptor (`search`, `browse`, `graph`, `entities`, `related`, `remember`,
`link: false`, `forget`, `writeMode: exact`, `deletionMode: hard`) and registers
an adapter through an upstream parent-provider SDK, which then owns the data
directory and lifetime. That SDK is an ecosystem composition contract, not an
AGH host capability, so the same driver is re-landed on the tool surface with one
operation per tool.

Kept unchanged from the source driver:

- the store document (`version: 1`, facts with `content`, `category`, `tags`,
  `entities`, `trustScore`, `importance`, `createdAt`, `updatedAt`) and the
  `holo-<uuid>` fact ids;
- the path resolution rule: absolute `dataPath` verbatim, relative resolved
  against the state directory, empty meaning `<state>/holographic/store.json`;
- `defaultTrust` (0.5) and `minTrust` (0.3) defaults, importance 1-5 validated as
  an integer and converted to `importance / 5`;
- identical-content deduplication on trimmed text, with `action: skipped` and the
  existing id;
- `normalized-relevance` scoring: `max(lexical, phrase * 0.9, entity * 0.8)`
  times trust, lexical being `shared / (query + document - shared)` over word
  tokens plus CJK unigrams and bigrams;
- entity extraction from supplied entities, quoted spans and capitalised spans,
  and whole-token entity matching (substring only for CJK) so `Go` does not hit
  `going`;
- the bounded top-N selection, the 20-result related cap, the 50/1000 result
  caps on search and list, the identity-keyed store cache and the atomic
  0600/0700 write through a temporary file plus rename;
- the read filters: trust floor plus optional category on search, list and
  related.

`linked` stays unsupported because the source declares `capabilities.link:
false`, and the entity edges of `holographic_graph` are projections, not stored
links.

## Limits

- `holographic_forget` is a hard delete, matching the source
  `deletionMode: hard`; nothing is archived.
- Recall trusts the stored score. A fact written with `importance: 1` scores 0.2
  and is therefore invisible at the default floor of 0.3 until `minTrust` is
  lowered for one call.
- The store is a single JSON document rewritten per write, which keeps it
  inspectable but makes one store unsuitable for thousands of writes per second.
- A malformed store is reported as `healthy: false` with the parse error instead
  of being repaired or overwritten.

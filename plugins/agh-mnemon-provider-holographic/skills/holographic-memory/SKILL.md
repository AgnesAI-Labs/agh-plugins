---
name: holographic-memory
description: Keep durable local facts with trust scores, categories, tags and entities, then recall, relate, browse or forget them with the holographic_* tools.
---

# Holographic memory

Use this skill when a decision, convention or verified fact must survive the
conversation, or when an earlier local fact must be recalled before answering.

The store is one JSON document on this host. Nothing is sent anywhere: no
endpoint, no key, no workspace write outside the configured store path.

## Before you rely on it

1. `holographic_status` first. It returns the resolved `dataPath`, whether the
   store is readable, the fact and entity totals and the per-category counts.
   An empty store reports `totalInsights: 0` — that is normal, not an error.
2. If the returned `healthy` flag is false, quote the `error` text and stop
   instead of guessing. A malformed store must be fixed by hand.

## Writing

`holographic_remember` takes `content` plus optional `category`, `tags`,
`entities` and `importance`.

- `content` is stored verbatim after trimming. Storing the same text twice is a
  no-op: the tool answers `action: "skipped"` and returns the existing fact id.
- `importance` is an integer from 1 to 5 and becomes `trustScore =
  importance / 5`. Without it the plugin default trust is used.
- Entities come from `entities` plus quoted and capitalised spans of the text,
  de-duplicated and capped at 50.
- Reads drop facts below the recall trust floor, so an `importance: 1` fact is
  written but not recalled at the default floor of 0.3. Pass a lower `minTrust`
  to `holographic_search` if that fact must be visible.

Prefer one fact per call, phrased as a standalone sentence. Do not store
secrets, credentials or personal data in the fact store.

## Reading

- `holographic_search` ranks by term overlap (Jaccard style), a phrase hit and
  an entity hit, then multiplies by the fact trust score. The `score` in each
  result is comparable across results of the same call only.
- `holographic_list` returns the newest facts first; with `query` it delegates to
  the same ranking.
- `holographic_related` walks from one fact id through shared entities and
  shared content terms.
- `holographic_graph` projects facts plus their entities as nodes and edges.

Quote ids verbatim when reporting them back; they look like `holo-<uuid>`.

## Deleting

`holographic_forget` is a hard delete of one fact id and cannot be undone. Call
`holographic_search` or `holographic_list` first to confirm the id and the
content, then delete. An unknown id is reported as an error and changes nothing.

## Settings

| variable | meaning | default |
| --- | --- | --- |
| `AGH_HOLOGRAPHIC_STORE_PATH` | fact store path; absolute, or relative to the AGH state directory | `<state>/holographic/store.json` |
| `AGH_HOLOGRAPHIC_DEFAULT_TRUST` | trust for facts stored without `importance`, 0-1 | `0.5` |
| `AGH_HOLOGRAPHIC_MIN_TRUST` | recall trust floor, 0-1 | `0.3` |

The AGH state directory is `$AGH_HOME/state` when that variable is set, and
`~/.agh/state` otherwise. Writes create the directory with mode 0700 and the
store file with mode 0600 through a temporary file plus rename, so an
interrupted write never leaves a half-written store behind.

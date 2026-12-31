# AGH Plugin Market

A storefront for agents: search the public community plugin catalog from chat,
compare what each plugin declares it may touch, and get the exact install
command for the one you pick.

Converted from the upstream visual market package 1.89.4 (MIT) to the AGH
plugin API. The upstream release is a browser storefront bound to its own host:
an HTTP route tree, a React client, and an installer that drives the host
package manager. AGH already owns installation, packaging and approval, so this
conversion keeps what is genuinely about the catalog — discovery, comparison,
and one correct command — and drops the storefront.

Nothing in this package installs, edits or removes anything. The agent quotes
the command; the user runs it; `agh package add` performs its own capability
review before the plugin is installed.

## Tools

| Tool | What it does | Network |
| --- | --- | --- |
| `market_search` | Rank catalog entries by what the user asked for; filter by category id or declared capability; sort by relevance, stars, downloads or freshness | catalog fetch |
| `market_show` | One entry in full: repository, npm package, catalog version, stars, 30-day downloads, declared capabilities and red lines, both descriptions, derived install command | catalog fetch |
| `market_categories` | Category ids with entry counts, for narrowing a search | catalog fetch |
| `market_target` | Pure mapping from a catalog target (npm name, `owner/repo`, Git URL, release archive, local folder) to the exact AGH install command; no network | none |
| `market_updates` | Compare installed `name@version` values with the published catalog versions; returns only the ones that differ, with a command each | catalog fetch |
| `market_status` | Catalog URL list, cache file, freshness window and last fetch; no network | none |

Every read tool degrades to readable text: an unreachable catalog is reported
with the URL and the reason, and the plugin keeps running.

## The catalog

One public document lists the entries, their bilingual descriptions, the
capabilities each one declares, and the install target its authors publish.
The catalog's `install` field is written for another package manager, so the
market keeps the target and drops the wrapper: everything after the final
`add` is what the AGH needs to install.

Co-locating an `npm` name with the repository is how most entries publish; the
market uses the pinned catalog version when one exists and says "default tag"
when it does not, instead of inventing a version.

### Overrides

| Variable | Default | Meaning |
| --- | --- | --- |
| `AGHMARKET_CATALOG_URL` | the public catalog URL | Comma-separated URLs tried in order |
| `AGHMARKET_CATALOG_FILE` | unset | Read a local catalog file and skip the network |
| `AGHMARKET_CACHE_DIR` | a folder in the temp directory | Where the local copy lives |
| `AGHMARKET_CACHE_TTL_MS` | `1800000` (30 min) | How long a copy stays fresh |
| `AGHMARKET_TIMEOUT_MS` | `15000` | Per-request timeout |

A stale copy is better than an empty screen: when every URL fails but a copy
exists, the tools use it and print how old it is.

## Searching

Query handling follows the upstream market's chat search:

- Filler words ("找找", "推荐", "please", "plugin") are dropped.
- A run of Han characters is searched as written and as two-character pieces,
  skipping pieces that are only pronouns or particles.
- Common intents expand to their synonyms — "通知" also finds "notification",
  "语音" also finds "tts" — and a synonym hit counts half, so an entry that
  says what the user said still ranks first.
- A hit in the name counts 8, the category 4, the description 3, the owner 1,
  each scaled by how rare the term is across the catalog.

## Skills

`market-browse-install` carries the workflow: search by intent, narrow by
category and capability, read the entry before recommending it, map the target
instead of guessing a command, and leave the install to the user.

## Tests

```sh
node --test test/*.test.mjs
```

The tests cover the target mapping (npm, scoped npm, `owner/repo`, Git URL,
release archive, local path, invalid input) and the scoring and tokenising
rules, all without a network call.

## License

MIT. The upstream copyright notice is preserved in `LICENSE`.

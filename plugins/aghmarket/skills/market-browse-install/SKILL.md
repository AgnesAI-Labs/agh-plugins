---
name: market-browse-install
description: Find, compare and install community plugins from the public catalog — search by intent, check declared capabilities, and hand over an exact install command.
---

# Browse the plugin market

The market is a catalog, not an installer. It answers "which plugin does this",
"what does it ask for", and "how do I install exactly this one". Installation
itself stays with the user and the host CLI, which reviews capabilities and
writes an approval record.

## Workflow

1. **Search by intent, not by keyword.** `market_search` with the user's plain
   words ("每天提醒我喝水", "生图", "code review for PRs"). Filler words are
   dropped and common intents expand to their synonyms, so a plugin that says
   "notification" is still found from "提醒".
2. **Narrow before you widen the query.** `market_categories` gives the ids;
   pass one as `category`. Add `capability` when the user cares what the plugin
   may touch: `shell`, `network`, `fs-read`, `fs-write`, `env`, `llm`.
3. **Read before recommending.** `market_show` prints the repository, the
   catalog version, the declared capabilities and red lines, and both
   descriptions. Mention the capabilities when they include `shell`,
   `fs-write` or `network` — that is the difference the user is choosing
   between.
4. **Map the target, never guess the command.** `market_target` turns the
   catalog target (npm name, `owner/repo`, Git URL, release archive, local
   folder) into the exact command, and says which kind it recognised.
5. **Let the user run it.** Quote the command and the review step. Do not
   install on the user's behalf, and do not claim an install happened.
6. **Compare versions when asked about updates.** `market_updates` takes the
   installed packages as `name@version` and returns only the ones the catalog
   publishes differently, with the command for each.

## What the numbers mean

- **Downloads** are the last 30 days as the catalog measured them, not a
  lifetime count, and only for entries that publish an npm package.
- **Stars** come from the repository; `n/a` means the catalog has no count,
  which is not the same as zero.
- **Version** is the catalog's `dist-tags.latest` reading. `unlisted` means the
  entry has no npm package; install it from its repository.
- **Capabilities** are declared by the catalog, not audited here. Treat them as
  a warning list, not a guarantee.

## When the catalog cannot be read

`market_search` reports the failure with the URL and the reason and keeps
running: a cached copy is used when one exists, and `market_status` shows the
cache file, its age and the freshness window. Set `AGHMARKET_CATALOG_FILE` to
read a local snapshot instead of the network, for an air-gapped machine or a
frozen demo.

## Mapping rules

| Catalog target | Source kind | Command |
| --- | --- | --- |
| `some-plugin` | npm package | `agh package add npm:some-plugin` |
| `some-plugin@1.2.3` | npm package, pinned | `agh package add npm:some-plugin@1.2.3` |
| `owner/repo` | Git repository | `agh package add https://github.com/owner/repo.git` |
| `https://github.com/owner/repo/tree/main/packages/x` | monorepo folder | clone, then install `packages/x` |
| `https://github.com/owner/repo/releases/download/v1/x.tgz` | release archive | `agh plugins add <archive> --yes` |
| `/abs/path` | local folder or archive | `agh plugins add /abs/path --yes` |

A version that the catalog does not publish is not invented: the mapping says
"default tag" and asks you to record the version after install.

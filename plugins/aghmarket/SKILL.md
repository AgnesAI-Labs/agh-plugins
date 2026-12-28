# Community plugin index with a gated install

Find a community plugin for something the user wants, read what it does, and say
honestly whether it can run on Agnes. The index is a public catalog of the wider
plugin ecosystem; most entries are written for a different host and cannot be
installed here. The three catalog tools and the sidebar panel only read. The one
mutating path is `market_install`: it runs the host's manifest check first, then
the host package manager, and it never updates, disables or enables anything —
those stay with the user.

## When to use it

- The user asks whether a plugin exists for something ("有没有能发通知的插件？").
- The user pasted a plugin name and wants to know what it does.
- The user is choosing between plugins and wants popularity and repository
  facts rather than guesses.

## Tools

- `market_search` — keyword and/or category search with `sort`
  (`relevance`, `stars`, `downloads`, `name`) and `limit` (1–25). Each hit
  carries the newest version, category, popularity, install target and
  repository.
- `market_plugin` — one entry in full: Chinese and English description,
  category, newest version, stars, downloads, repository, catalog page and the
  install target.
- `market_categories` — the catalog's categories with entry counts, for
  browsing by category instead of by keyword.
- `market_install` — the only mutating tool: it runs `agh package inspect`,
  refuses when no agnes manifest is present, otherwise runs `agh plugins add`
  and then `agh plugins list`. `dryRun: true` stops after the manifest check.

The right-sidebar market panel shows the same catalog for browsing, with
category filters and locally stored favorites. The panel is read-only; the tool
is the only path that changes the machine.

The index is cached for ten minutes. It is read over the network; no key is
needed.

## Installing an entry — the gate that matters

The catalog is not an Agnes package list. Every entry is a package or a git
checkout built for another host, and an Agnes package must declare an `agnes`
manifest. So an entry is only installable here after a check:

```sh
agh package inspect <install target>   # must show an agnes manifest
agh plugins add <install target>       # only after the check passes
```

- npm entries: the install target is the package name.
- git-only entries (no npm package): the install target is a pinned
  `git+https://…#<commit>[&path:/<subdir>]` spec.
- A failed `agh package inspect` means the entry cannot run on Agnes. Say that
  plainly and suggest the repository instead of installing it.
- Never run the install command before the user agrees, and never invent a
  package name for an entry that has none.

After an install, `agh plugins list` shows whether the package is really there
and enabled. A successful `add` is not proof that the plugin loaded.

## What this plugin does and does not do

The source product is a visual market; its client surface maps to the bundled
right-sidebar panel (search, categories, entry details, favorites), and its
install workflow maps to `market_install`, which gates on the agnes manifest
before touching the host. Update, enable/disable, theme switching and
backup/restore have no plugin API here: never claim they happened — say which
host command performs them and let the user decide.

## Catalog facts to keep straight

- Presence in the catalog is not an endorsement, and not a compatibility claim.
- Star and download counts are popularity signals from the catalog, not quality
  or safety guarantees.
- The catalog's version is the newest SemVer it has seen, which may already lag
  the repository; when they disagree, say so and trust the repository.
- A git entry has no npm package: its repository is the only installation
  route.

## When a request fails

The tools report the failing step, the likely reason and the next step: a
timeout or blocked network, an HTTP error from the catalog service, or a
response that is not JSON. Repeat the reason and suggest retrying, checking a
proxy, or browsing the catalog site directly. Never invent entries, versions or
install commands to fill a gap.

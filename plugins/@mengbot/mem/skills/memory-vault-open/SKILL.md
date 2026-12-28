---
name: memory-vault-open
description: Inspect and maintain the local memory vault by hand — where it lives, how cards are laid out, and which tools replace the upstream graphical panel.
---

# Open the memory vault

The upstream project ships a browser panel with statistics, search and a knowledge graph.
This package has no web panel: the vault directory is the interface, and the tools cover the
same read and review work.

## Where it is

1. Run `memory_vault_stats`. Its first line prints the vault path in use.
2. The path is `AGH_MEMORY_VAULT` when that variable is set, otherwise `AGH_HOME/memory-vault`
   (`AGH_HOME` defaults to `~/.agh`).

Open that directory in the file manager or editor of your choice. Nothing in it is a binary
database: every card is a UTF-8 Markdown file with a small frontmatter block, so diffs, grep
and git all work.

## Layout

```
memory-vault/
  02-Projects/    project decisions and constraints
  03-Knowledge/   general findings
  04-Content/     copy, posts, outlines
  05-Prompts/     prompts worth reusing
  06-Business/    business rules
  07-Tools/       tool and command notes
  08-Mistakes/    post-mortems
  09-Core/        core memory kept for every session
  10-Skills/      skill index cards
  11-Ideas/       ideas and opportunities
```

A card looks like this:

```markdown
---
formatVersion: 1
kind: project
title: SQLite is the local index store
tags: [sqlite, storage]
created: 2026-01-02T03:04:05.000Z
updated: 2026-01-02T03:04:05.000Z
status: pending
visibility: private
source: agh-memory_vault_write
---

# SQLite is the local index store

Reason, scope and consequences of the decision.
```

`status` is `pending`, `approved` or `rejected`. `visibility` is `private` or `public`; it
records intent only — nothing is published anywhere by this package.

## Reviewing from the panel's place

- Inspect the queue: `memory_vault_review action=list`.
- Approve or reject: `memory_vault_review action=approve path=02-Projects/example.md`
  (or `action=reject`).
- Reading a card's contents: `memory_vault_recall` with a distinctive phrase, `includeBody: true`,
  or open the file directly.

Editing a file by hand is allowed. Keep the frontmatter keys and the `---` fences intact;
otherwise the card is read with defaults (`kind: knowledge`, `status: pending`).

## Rules

- Do not approve cards for the user; the status change is their decision.
- Do not move cards out of the vault to "clean up" without saying so; recall only sees files
  inside this directory.
- Do not store secrets, tokens or credentials in a card. Store where the credential lives and
  how to use it, never the value.
- If `memory_vault_stats` reports zero cards while you expected records, check `AGH_MEMORY_VAULT`
  before assuming the data is gone.

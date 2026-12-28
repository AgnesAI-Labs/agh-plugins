---
name: memory-vault-recall
description: Recall, capture and review knowledge cards in the local Markdown memory vault. Use memory_vault_recall before answering when prior context helps; use memory_vault_write for durable findings and memory_vault_review to approve them.
---

# Memory core

This agent has a local memory vault made of plain Markdown cards. Five tools expose it:

- `memory_vault_recall` — search cards (CJK bigrams + BM25, no model call).
- `memory_vault_write` — create a card; it always lands as `pending` (waiting for review).
- `memory_vault_review` — `list` pending cards, `approve` or `reject` one by path.
- `memory_vault_stats` — vault path, card counts, kinds, recent updates.
- `memory_vault_note` — per-session scratchpad; never part of the knowledge base.

The vault lives at `AGH_MEMORY_VAULT` when set, otherwise `AGH_HOME/memory-vault`.
Cards are ordinary files, so the person can edit them in any editor or keep them in git.

## When to recall

Call `memory_vault_recall` first when the request may depend on prior project decisions, past
bugs, earlier plans, domain constraints or stated user preferences. Good queries use words
likely to appear in a card; two-character Chinese fragments or a short phrase work better
than a full sentence. Narrow with `scope` (a topic folder such as `02-Projects`, or `all`).

If the result is empty, say plainly that the vault has no matching record. Never invent a
"remembered" fact, and never treat an empty result as proof that the opposite is true.

## When you need a credential

Recall first: the vault stores the **directory** — key names, where they live, and the local
command that uses them — **never the values**. Then use the value through that command.

Do not `cat` credential files (dotfiles, `.env`, `*-token`): reading them puts the secret in
the context, which is a leak. Never print a secret and never write one into a card, commit or
issue.

## When to capture

Capture at the end of work that produced a durable, reusable conclusion: a fix, a decision
with its rationale, an architecture constraint, a verified workflow. Store the conclusion,
not the transcript. `memory_vault_write` arguments:

- `title` — one sentence stating what should be remembered.
- `body` — the conclusion, why it holds, and where it applies.
- `kind` — `project`, `knowledge`, `mistake`, `tool`, `prompt`, `business`, `content`,
  `skill`, `core` or `idea`.
- `tags` — comma-separated keywords for later recall.

A card whose body is ≥0.62 similar to an existing card is not duplicated; the tool reports
the existing path so the card can be edited instead. Prefer updating that card.

## Review rule (mandatory)

New cards stay `pending`. They are not settled knowledge until a person approves them:

- `memory_vault_review action=list` shows the queue with exact paths.
- `memory_vault_review action=approve path=<relative path>` marks a card approved.
- `memory_vault_review action=reject path=<relative path>` marks it rejected.

Never approve cards on the user's behalf just because the user said "remember this". Approval
represents the person's decision. When a card you just wrote is needed immediately, write it,
then say it is waiting in the review queue. Recall marks pending cards explicitly, so quote
them as provisional.

## Session scratchpad

Use `memory_vault_note` for "where this task stands, what is next, which temporary decisions were
already confirmed". It is per-session, overwritten as a whole, capped at 200 lines / 24 KB,
requires no review, and is never recalled. Content that must survive the session belongs in
`memory_vault_write`, not in the scratchpad.

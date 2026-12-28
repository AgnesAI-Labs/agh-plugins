---
name: engramory
description: >-
  Curated, file-based long-term memory for an agent. Use it (1) at the start of a
  task or when resuming unfinished work to recall through the memory index,
  (2) during a task to save durable user, feedback, project or reference facts,
  (3) when a task finishes, to run the completion checkpoint — promote what is
  durable, retire what was only transient, and write nothing when nothing
  qualifies — and (4) before compacting or opening a fresh thread to sync the
  current goal, state, decisions, constraints, blockers and next step.
  Each memory is one small markdown file; one always-loaded index lists them.
---

# Engramory — curated file-based long-term memory

Engramory is a *discipline*, not a database. Memory is a directory of small,
human-readable markdown files plus one index. There is no vector store, no
embeddings, no server: you read the index, open the files that matter, and keep
the store clean over time.

## 0. Where memory lives

One store, at `<MEMORY_ROOT>`, visible and auditable by the user.

- Default here: `.engramory-memory/` at the workspace root. The plugin resolves
  it from the session's workspace; the store root and index name are configurable
  (`storeRoot`, `indexName`, `indexPath`, `maxLines`, `maxBytes`).
- If the store lives inside a git repository it must be git-ignored: memories
  routinely hold machine-local detail (hosts, paths, serial numbers). `engramory_init`
  writes a store-local `.gitignore` for that.
- Credential **values** never belong in memory at all (§5).

Layout:

```
<MEMORY_ROOT>/
  MEMORY.md            # the index — loaded every session, pointers only
  <slug>.md            # one memory = one file = one fact
  archive/             # retired / superseded memories (kept, out of the index)
  inbox/               # optional, unreviewed .txt proposals only (§4.1)
```

## 1. One file = one fact

Each memory is its own markdown file holding exactly one durable fact,
agreement, or state. If you are tempted to combine unrelated facts, write
separate files. A memory file opens with a level-one title, then the fact in the
user's own language, then — only if useful — a short `##` section with
evidence, a date, or the next step.

Write in the user's language. Keep names, paths, commands and API identifiers
exactly as they are.

## 2. The four types

| Type | Answers | Example file |
| --- | --- | --- |
| `user` | who the user is: role, preferences, working style | `user-prefers-chinese.md` |
| `feedback` | how you should behave: corrections, agreed rules | `feedback-no-emoji.md` |
| `project` | what we are working on and where it stands | `project-checkout-migration.md` |
| `reference` | where something is: dashboards, repos, docs | `reference-deploy-runbook.md` |

`scope` says how far a memory reaches: `global` (across projects), `project`
(this workspace), or `session` (this thread only — fold it into a project note
before the thread ends if it still matters).

Optional companion types — `moment`, `upcoming`, `self` — exist for a
character-style persona's own continuity. Use them only when the user asked for
that mode; otherwise the four types above are the whole vocabulary.

## 3. The index

`MEMORY.md` is a list of pointers, not memory itself:

```markdown
# Memory Index

- 行数与字节上限由插件强制：默认 200 行 / 25 KB。

## user
- [用户偏好中文](user-prefers-chinese.md) — 回复用中文，代码与标识符保持原样

## feedback
- [不要用表情符号](feedback-no-emoji.md) — 正式回复里不用 emoji

## project
- [结算迁移](project-checkout-migration.md) — 目标 3 月上线，卡在灰度开关

## reference
- [部署手册](reference-deploy-runbook.md) — 内网 wiki 的发布流程
```

Rules: one line per memory; the link target is the file name; after the dash,
one clause of what it is for. Never paste memory bodies into the index. Group by
type, newest first inside a group.

## 4. Recall protocol (reading)

A *task* is work the user asked for, or work already under way that this turn
continues. A greeting, an acknowledgement, or a question about the tool itself
is not a task — but never judge that by length: a one-word reply continuing an
unfinished task inherits it.

For a task:

1. Read the index (`engramory_status` shows where it is; the plugin may already
   have injected it as context).
2. Open only the memories the task plausibly needs — usually two or three.
3. Follow a `reference` only when you need the thing it points at.
4. If the index is over its cap, do not read the whole store: search it
   (`engramory_search`), then compact first (§6).

Never claim a memory you did not read. Never restate a memory as a fresh fact.

### 4.1 Optional inbox

`inbox/` holds unreviewed `.txt` proposals: things the user pasted, or a capture
from another tool. Promote a proposal into a real memory file and delete the
proposal, or drop it. The inbox is not read during recall.

## 5. Write protocol (saving)

Save when, and only when, one of these is true:

- the user states a durable preference or identity fact (`user`);
- the user corrects you, or agrees a rule you should keep (`feedback`);
- a project's goal, state, decision, constraint or blocker becomes durable
  (`project`);
- a stable location becomes worth remembering (`reference`).

Do not save: transient task detail, secrets, whole transcripts, restatements of
what the repository already records, or anything the user asked you to forget.
Credential values, tokens and private keys never go into a store file, not even
partially.

Procedure:

1. Search first (`engramory_search`) — if a memory already covers it, edit that
   file instead of adding a near-duplicate.
2. Write the small file (`engramory_add` creates it; `write`/`edit` work too).
3. Add exactly one pointer line to the index, in the right section.
4. Re-check the index size. If saving would push it over the cap, split the
   memory first, then add the pointer.

### Task-completion checkpoint

When the work is done, decide once:

- durable outcome → promote it to the right file;
- superseded memory → move it to `archive/` and drop its index line;
- transient detail → leave it out;
- nothing qualifies → write nothing, and say so if the user asked.

### Continuity sync

Before compacting, clearing context, or handing off, write or update one
`project` memory with: goal, current state, decisions made, constraints,
blockers, and the next concrete step. That note — not the transcript — is what
the next thread reads.

## 6. The bounded index (the anti-bloat rule)

Hard caps: **200 lines and 25600 bytes** by default (configurable). The plugin's
`tool_call` hook refuses a `write` or `edit` that would end over a cap AND
grew past the current file, so a shrinking rewrite always passes and an over-cap
index can be compacted in steps.

Compaction, in order, re-measuring after each step:

1. Move any prose longer than one line out of the index into its memory file.
2. Turn each entry into one pointer line: `- [title](file.md) — one clause`.
3. Merge near-duplicates into one file; archive the rest.
4. Drop entries whose memory no longer matters; keep the file in `archive/`.
5. Only if still over: shorten the pointer clauses, never the memory bodies.

`engramory_check` reports which dimension tripped — lines, bytes, or both.

## 7. Reliability model — do not oversell it

- The cap is enforced for the `write` and `edit` tools. A shell command, an
  external editor, or another tool that writes the same file is not stopped: run
  `engramory_check` after such a write and compact if it says OVER.
- The guard is a discipline rail, not a security boundary. It reads at most a
  bounded window and never treats a symlinked index as the index.
- Recall is only as good as the index: a missing pointer means a memory that
  will not be found.

## 8. Degradation on other hosts

The protocol is portable because it is plain markdown: any host that can read
and write files can follow it. Without the plugin's hook the cap degrades to
"rules plus a checker the agent has to run" — in that mode, run
`engramory_check` after every index write, and treat OVER as a stop signal.

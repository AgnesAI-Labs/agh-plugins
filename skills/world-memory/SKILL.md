---
name: world-memory
description: Search, read and keep the world memory archive, notes and cognitive wiki, and run the plan-next daily routine.
---

# World memory

The world keeps its own files under `<worldsDir>/<worldId>`, which defaults to
`~/.local/share/agh-world-core/worlds` (override with `worldsDir`; the plugin never reads
`AGH_HOME`).
Memory is not a cache: every record is a line in `memory/archive.jsonl`, every note is a
block in `notes.md`, every understanding is a page in `wiki/`.

## When to search

Search before answering anything about the past — a name, a promise, a place, a decision, a
day that came up earlier. Use `world_memory_find` with a short literal keyword, then
`world_memory_read` with the returned id to read the original wording instead of a snippet.

Rules that keep answers honest:

- A miss means "no record here", not "it never happened" and not "it happened like this".
- Never fill a gap from atmosphere; say you cannot recall the record.
- Quote the original wording when the exact phrasing matters; summarise otherwise.
- Search the wiki by title (`world_wiki_open` with no title lists pages) before creating a page.

## When to write

- `world_memory_add` — durable facts of a conversation: what was said, decided, or felt.
  Keep one record per event; `kind` separates talk, event, decision and feeling.
- `world_note_add` — short notes to the future self: promises, someone's current situation,
  unfinished thoughts. Notes are for reading later, not for tracking tasks twice.
- `world_persona_add_layer` — only when the voice itself changes; it appends a layer and
  never rewrites earlier layers.
- `world_plan_note` — the prose daily note (plan/YYYY-MM-DD.md). Write today's plan, then
  read it back before deciding what to do next; `list` shows the recent days. Timed
  wake-ups are `world_plan_next` / `world_plan_day`, not this note.

## Routine

1. On waking (first turn of a day) read `world_plan_next` for today and `world_status`.
2. Work through the plan in order; record decisions with `world_memory_add`.
3. At the end of a day, write what actually happened into today's plan instead of a new file.
4. Keep memory edits small and reversible: append rather than rewrite, and never delete a
   record that another answer may already rely on.

## Diary

`world_diary_write` appends to `diary/YYYY-MM-DD.md` for today (or a date you pass).
Diary entries are not loaded into the prompt automatically; `world_memory_find` searches them
with `scope: "diary"` (and in `all`), and `world_memory_read` with `diary_YYYY-MM-DD` returns
the whole page. Write only what actually stayed with you, not a timetable of the day.

## Album and image memory

- `world_keep_photo` — keep an image file (png / jpg / webp / gif, up to 20MB) with a
  description and up to 8 tags. A verified copy and its sha256 digest go into `album/`.
- `world_list_photos` — page through the album (newest first) by `limit` / `offset`.
- `world_memory_image` — recall an image by id: returns its `[图片 sha256:… … bytes]` marker
  and album path. Without an id it lists every image memory.
- `world_forget_photo` — remove one album entry and its album copy; originals are untouched.

## Alarms and the daily outline

- `world_plan_next` — set the next wake-up: `at` (ISO 8601 with timezone) or `after_minutes`
  (at least 1), plus a `note`. A new alarm replaces the current temporary one.
- `world_plan_day` — set today's outline once as `[{ "at": "HH:MM", "note": "…" }]`, later
  than now and before the evening review; an empty array clears it.
- `world_check_alarm` — the temporary alarm, its remaining seconds or due state, today's
  outline and any memory trigger that has come due.
- `world_cancel_alarm` — cancel only the temporary alarm; outline items stay.

These are file-state alarms: AGH plugins cannot wake the host in the background, so the due
state is visible whenever you check rather than pushed. Check at the start of a turn when you
expect a wake-up.

## Memory triggers

`world_memory_trigger_add` stores `{ query, dueAt, note }` in `memory-triggers.jsonl`.
`world_check_alarm` reports the ones that are due; then run `world_memory_find` with that
query to bring the memory back. Triggers are a reminder to look, not stored content.

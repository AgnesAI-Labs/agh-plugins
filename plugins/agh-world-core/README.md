# agh-world-core

A digital-life core for AGH: the durable, host-independent half of the upstream world runtime,
ported onto AGH's plugin surfaces.

## What it provides

| Surface | Content |
| --- | --- |
| Tools | `world_status`, `world_memory_find`, `world_memory_read`, `world_memory_add`, `world_memory_image`, `world_note_add`, `world_wiki_open`, `world_keep_photo`, `world_list_photos`, `world_forget_photo`, `world_diary_write`, `world_plan_next`, `world_check_alarm`, `world_cancel_alarm`, `world_plan_day`, `world_memory_trigger_add`, `world_persona_read`, `world_persona_add_layer`, `world_plan_note`, `world_prompt_show` |
| Skills | `world-memory` — when and how to search, read and keep memory, album, diary and the daily routine |
| Templates | `templates/world-prompt.md` and `templates/alarm.md` from the upstream package, kept as wording references |
| Projection | `world.console` — replayable snapshot of the seven console tabs (memory, notes, wiki, persona, plan, album, diary) |
| Slot | `status.line` — one-line summary of the active world |

## Data layout

Everything lives as plain files under `<worldsDir>/<worldId>` (config: `worldId`,
`worldsDir`, `timeZone`, `companionName`). `worldsDir` is the one data root the plugin is
allowed to touch; when it is omitted the plugin uses `~/.local/share/agh-world-core/worlds`
and never reads `AGH_HOME`:

```
worlds/<worldId>/
  memory/archive.jsonl   one JSON record per line: { id, at, kind, tags, text }
  notes.md               notes to the future self, separated by a lone "§" line
  wiki/<title>.md        cognitive wiki: people, places, things already understood
  diary/YYYY-MM-DD.md    diary entries, searchable from world_memory_find
  album/photos.jsonl     album index: { id, sha256, mediaType, bytes, file, description, tags }
  album/<id>.<ext>       verified copy of each kept image
  alarms.json            temporary wake-up alarm and today's plan_day outline
  memory-triggers.jsonl  memory recall triggers: { id, dueAt, query, note }
  persona.md             layered persona; layers separated by "---"
  我.md                  the self file read into the world prompt
  world-prompt.md        optional override of the bundled world prompt
  plan/YYYY-MM-DD.md     plan-next daily note
```

Writes are atomic (temp file plus rename), appends rewrite the file through that same temp
file so an interrupted append never truncates earlier records, and every file is readable
with a text editor, so the whole memory can be inspected, backed up or reverted by hand.

## Configuration

Passed to the plugin entry as the plugin config:

- `worldId` (default `default`) — which world directory to use.
- `worldsDir` — the data root; defaults to `~/.local/share/agh-world-core/worlds`.
- `timeZone` — IANA zone used for local time and day keys.
- `reviewTime` (default `23:30`) — the evening bound for `world_plan_day`.
- `companionName` / `partnerName` — filled into the `{{partner}}` placeholder of the prompt.

## Scope

The upstream package also hooks agent presets, session persistence, LLM turn scheduling, the
VA-CfC affect engine and host-managed alarm timers. AGH exposes no such host internals to
community plugins, so world switching, the affect engine and real background wake-ups are not
part of this package. The seven-tab World Console of the upstream package is re-exposed through
AGH plugin surfaces instead of host internals: the `world.console` projection carries a
replayable snapshot of all seven tabs (memory, notes, wiki, persona, plan, album, diary) built
from the same files the `world_*` tools write, and the `status.line` slot renders the active
world at a glance. The alarm, album, diary, image recall and memory trigger surfaces are kept
as file state: `world_check_alarm` reports whether the temporary alarm or a memory trigger is
due, and the agent decides what to do at that point. Nothing here runs a background daemon.

## License

MIT

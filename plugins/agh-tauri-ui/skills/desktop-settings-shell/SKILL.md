---
name: desktop-settings-shell
description: Open and drive the desktop settings sidebar, and validate desktop paths with the bundled read-only tool.
---

# Desktop settings shell

Use this skill when a user wants the desktop-style settings sidebar rather than the default host dialog.

## What the browser half provides

- A `Settings` button in the sidebar (`sidebar.settings`) that opens a full-screen settings rail (`shell.overlay`).
- A search box filtering sections by label or id, case-insensitively.
- Sections ordered by their `order` field, stable for equal orders; the active section falls back to the first visible row when the requested id is filtered out.
- A draggable separator and slider that clamp the rail width between 264 and 420 px; the default is 280 px and closing settings restores it.
- `Escape`, the back button and the rail button all close the shell.
- A `Desktop settings` item in Settings → General (`settings.general.item`) that reopens the shell at the General section.
- A `agh:settings:open` browser event (`detail.section` optional) that other client modules can dispatch to open the shell at a section.

Sections contributed by other client modules through the `settings.section` slot appear next to the built-in General, Rail width and Shortcuts sections; a foreign section renderer is mounted when it is available, otherwise a description is shown.

## What this host cannot do

The desktop shell integrations of the source are not available on an AGH host: there is no new-window command, no show-in-folder bridge, no launch-at-startup switch, no shell settings page and no shortcut catalog. The client half states this instead of faking the actions, and the `Desktop settings` item is informational.

## Tool: desktop_path_check

Validates one path exactly like the source path route did before opening a folder:

- empty or relative path → `invalid-path`
- missing path or a non-directory → `not-a-directory`
- existing absolute directory → `ok`

It is read-only and never opens a folder window. Input: `{ "path": "/data" }`. The tool always explains that folder reveal is unavailable on this host.

## Tool: desktop_settings_resolve

Recomputes the navigation state for a settings request without a browser. Input fields: `sections` (array of `{id,label,order}`), `query`, `activeId`, `railWidth`. It returns ordered rows, visible rows, the resolved active id (null when nothing is visible), and the clamped rail width. Use it to explain why a section is hidden, which section becomes active, or why a requested width was clamped.

## Limits

- At most 200 sections are accepted by the tool schema; extra sections are rejected by the host before execution.
- The client shell renders only labels it can resolve; function labels are called once per render and a throwing label falls back to the section id.
- The rail width is per open session in the browser and is not persisted.

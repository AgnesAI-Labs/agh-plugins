# agh-tauri-ui

A settings sidebar shell for the AGH web client, ported from the desktop settings sidebar.

## Browser half

- **Settings trigger** (`sidebar.settings`): opens the settings shell.
- **Settings shell** (`shell.overlay`): full-screen rail with a back button, a search box over section label and id, ordered sections, an active-item highlight, and a content pane.
- **Resizable rail**: drag the separator or use the slider in the Rail width section; the width is clamped to 264–420 px, defaults to 280 px, and resets when the shell closes.
- **Escape** closes the shell; a module can open it with `window.dispatchEvent(new CustomEvent('agh:settings:open', { detail: { section: 'general' } }))`.
- **Desktop settings item** (`settings.general.item`): an informational Settings → General row that reopens the shell and states which desktop-only integrations are unavailable.

Sections registered by other client modules through the `settings.section` slot are listed next to the built-in General, Rail width and Shortcuts sections. A foreign section renderer is mounted when it is a component, otherwise its description is shown.

## Host half

Two read-only local tools:

| Tool | Input | Output |
| --- | --- | --- |
| `desktop_path_check` | `{ "path": "/data" }` | `ok` for an absolute existing directory, `invalid-path` for an empty/relative path, `not-a-directory` for a missing path or a file |
| `desktop_settings_resolve` | `sections`, `query`, `activeId`, `railWidth` | ordered rows, visible rows, resolved active id (`null` when nothing is visible), clamped rail width |

`desktop_path_check` never opens a folder window. The desktop shell folder-open channel, new-window command, startup switch and shortcut catalog do not exist on an AGH host, so the plugin reports that limitation instead of simulating the actions.

A Skill `desktop-settings-shell` documents the controls, both tools and the limits.

## Install

```
agh plugins add ./agh-tauri-ui-1.0.0.tgz --yes
```

Requires AGH 0.1.x (`apiRange ^5.0.0`).

## License

MIT.

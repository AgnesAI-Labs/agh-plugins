---
name: playwright-mcp
description: Playwright MCP (browser_*): navigate, snapshot/ref actions, console/network, screenshot, tabs. Not test specs.
---

# Playwright MCP

Use MCP `browser_*` tools only (no shell CLI).

## Loop
`browser_navigate` (or `browser_tabs { action:"new", url }`) → `browser_snapshot` (get refs `e1`,…) → act by ref (`browser_click`/`browser_type`/`browser_fill_form`/`browser_select_option`) → re-`browser_snapshot` (DOM/nav invalidates refs).

## Rules
- **Snapshot to act; screenshot for visual proof** (never act on pixels).
- **Tab isolation:** Shared container may hold prior tabs—open fresh tab or check URL/title in scope. Never use `docker cp`.
- **Task screenshots:** Call `browser_take_screenshot` **without `filename`** (inline bytes across Docker) → `task_screenshot_save` (or `screenshot:"latest"` on `task_asset_write`/`task_finding_write`). If warned blank, verify `browser_snapshot` content or use HTTP evidence.
- **`browser_run_code_unsafe` is RCE-equivalent** (runs in server process): fallback only; never pass untrusted input.
- **Destructive tools** (click/type/drag/drop/upload/navigate/evaluate/run_code): confirm scope first.

## Tools ([references/tools.md](references/tools.md))
- **Nav/Tabs/Wait:** `browser_navigate`, `browser_navigate_back`, `browser_tabs`, `browser_wait_for`, `browser_resize`, `browser_close`
- **Observe:** `browser_snapshot`, `browser_take_screenshot`, `browser_console_messages`, `browser_network_requests`, `browser_network_request`
- **Interact:** `browser_click`, `browser_type`, `browser_fill_form`, `browser_hover`, `browser_drag`, `browser_drop`, `browser_select_option`, `browser_press_key`, `browser_file_upload`, `browser_handle_dialog`
- **JS:** `browser_evaluate`, `browser_run_code_unsafe`

## Recipes
- **Form:** `browser_fill_form { fields:[{ target:"e1", name:"Email", type:"textbox", value:"..." }] }` → `browser_click { target:"e3" }`
- **Net/Console:** `browser_console_messages { level:"warning" }` · `browser_network_requests { filter:"/api/.*", static:false }` → `browser_network_request { index:3 }`
- **Eval/Dialog/Upload:** `browser_evaluate { target:"e7", function:"(el)=>el.getAttribute('data-testid')" }` · `browser_handle_dialog { accept:true, promptText:"yes" }` · `browser_file_upload { paths:["/abs/file.pdf"] }` (omit cancels)

## References
[tools.md](references/tools.md) · [running-code.md](references/running-code.md) · [storage-state.md](references/storage-state.md) · [request-mocking.md](references/request-mocking.md) · [tracing.md](references/tracing.md) · [element-attributes.md](references/element-attributes.md) · [session-management.md](references/session-management.md) · [test-generation.md](references/test-generation.md) · [playwright-tests.md](references/playwright-tests.md)

Unavailable: video, dashboard/annotate, highlight, locator gen.

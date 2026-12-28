# Browser lifecycle and tabs

One browser context per MCP connection (no persistent profiles). `browser_close` resets cookies/storage/routes; next `browser_navigate` opens a fresh page.
- **Tabs** (share context/cookies/routes): `browser_tabs { action:"list"|"new"|"select"|"close", index?, url? }`. Isolate parallel targets via separate connections or `browser_close` between runs.
- **Viewport:** `browser_resize { width:1440, height:900 }` (or `390x844` mobile for shorter/cheaper snapshots).
- **Stuck page:** `browser_snapshot { depth:2 }` → `browser_console_messages { level:"error" }` → `browser_wait_for` → re-`browser_navigate`.

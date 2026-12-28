# Tracing (`browser_run_code_unsafe`)

```js
async (page) => { await page.context().tracing.start({ screenshots: true, snapshots: true, sources: true, name: 'debug-run' }); }
async (page) => { await page.context().tracing.stop({ path: '/abs/path/trace.zip' }); }
// Chunked: tracing.startChunk({ title:'checkout' }) ... tracing.stopChunk({ path:'/abs/path/checkout.zip' })
```
Inspect via `npx playwright show-trace /abs/path/trace.zip`. `browser_close` discards unfinished traces; omit `screenshots` for long runs. For lightweight checks use `browser_console_messages`+`browser_network_requests`.

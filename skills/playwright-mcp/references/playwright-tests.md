# Running and debugging Playwright tests

Run specs from shell (not MCP): `PLAYWRIGHT_HTML_OPEN=never npx playwright test [file] [-g "name"] [--project=chromium] [--ui|--debug|--headed|--trace on]`; view trace: `npx playwright show-trace test-results/<test>/trace.zip`.
Reproduce failing selectors live via MCP (`browser_navigate`/`browser_snapshot`/`browser_console_messages { level:"error" }`), then copy working locator to spec. Tests and MCP do not share auth state—keep creds in test fixtures/`storageState`. For MCP traces see [tracing.md](tracing.md).

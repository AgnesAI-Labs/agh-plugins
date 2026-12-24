# MCP Apps Host (AGH community plugin)

Connects one MCP server that declares the `io.modelcontextprotocol/ui` extension, keeps
`_meta.ui` intact on tool definitions and tool results, produces the sandboxed HTML card
document that an MCP Apps host renders, and serves the card-side JSON-RPC bridge.

Ported from the upstream host plugin (version 0.2.0, MIT).
The MCP wire protocol, the card format (`text/html;profile=mcp-app`), the CSP builder,
the `ui://` resource gate and the tool-name convention `mcp__<serverName>__<tool>` are
unchanged.

## Why a separate tool surface

Upstream registered every server tool directly on the host registry and rendered each
card in an iframe that reached back through an HTTP bridge route
`/mcp-apps/<serverName>/bridge`. AGH gives community plugins tools and skills, not an
embeddable conversation web view, so:

| Upstream | Here |
|----------|------|
| one host tool per MCP tool, `mcp__<server>__<tool>` | `mcp_apps_list_tools` + `mcp_apps_call_tool` (raw names, public form shown for compatibility) |
| `presentationMeta().mcpApp` handed to the slot component | `mcp_apps_call_tool` reports the preserved `_meta.ui`; `mcp_apps_render_card` returns the renderable document |
| iframe `postMessage` → HTTP bridge | `mcp_apps_bridge` serves the same methods with the same gates |
| `agent.inject()` for `ui/update-model-context` | staged per card call and returned with the next `ui/message` |

Nothing is invented: every card byte, CSP directive, sandbox attribute and security gate
comes from the upstream implementation.

## Configuration

Environment variables (or the same fields as the plugin config object):

| Field | Variable | Notes |
|-------|----------|-------|
| `serverName` | `MCP_APPS_SERVER_NAME` | `[A-Za-z0-9_-]{1,32}`, prefixes public tool names |
| `transport` | `MCP_APPS_TRANSPORT` | `stdio` (default) or `streamable-http` |
| `command` | `MCP_APPS_COMMAND` | stdio executable |
| `args` | `MCP_APPS_ARGS` | JSON array or space-separated |
| `cwd` | `MCP_APPS_CWD` | optional child working directory |
| `env` | `MCP_APPS_ENV` | JSON object of extra child env |
| `url` | `MCP_APPS_URL` | absolute `http(s)` endpoint |
| `headers` | `MCP_APPS_HEADERS` | JSON object of extra HTTP headers |
| `toolCallTimeoutMs` | `MCP_APPS_TOOL_TIMEOUT_MS` | default 60000 |

One plugin instance talks to one server; add another instance for another server. The
connection is opened on first use and reused, so an unconfigured or unreachable server
only produces readable error text at call time.

## Quick start with the bundled demo server

Zero-dependency Node stdio server, two card forms, one `ui://` resource:

```bash
MCP_APPS_SERVER_NAME=demo \
MCP_APPS_COMMAND=node \
MCP_APPS_ARGS="<plugin dir>/demo/server.mjs" \
node <plugin dir>/test/selftest.mjs
```

Or drive it by hand: `mcp_apps_host_status` → `mcp_apps_list_tools` →
`mcp_apps_call_tool {"name":"demo_interactive"}` → `mcp_apps_render_card
{"tool":"demo_interactive"}`. `demo_referenced` exercises the referenced form, where the
HTML comes from `resources/read` on `ui://demo/referenced-card`.

## Tools

- `mcp_apps_host_status` — effective settings, completeness, live probe.
- `mcp_apps_list_tools` — `initialize` with the ui extension capability, `tools/list` with
  the card form per tool, optional resources and schemas.
- `mcp_apps_call_tool` — `tools/call`; text projection, card summary, preserved
  `_meta.ui` without HTML by default, `structuredContent`; `includeCard: true` appends the
  full document.
- `mcp_apps_render_card` — the card document (CSP + sandbox attributes) from a `ui://`
  resource or from a tool call.
- `mcp_apps_bridge` — `ui/initialize` (with `lastToolResult`, `sessionId`, and the
  `ui/notifications/tool-input` / `tool-result` replay newer cards subscribe to),
  `tools/list`, `tools/call` (whitelisted, injects `session_id`), `resources/read`
  (`ui://` only), `ui/update-model-context`, `ui/message`.

Plus the `mcp-apps-host` skill with the same configuration and protocol notes.

## Limits

- No embedded web view: cards are delivered as documents, not rendered inside the
  conversation. That needs a host UI surface this plugin cannot add.
- `ui/message` cannot post a user message by itself; it returns the text to relay plus any
  staged context.
- Bridge traffic is visible in the tool result, not in a debug endpoint: the upstream
  `GET /mcp-apps/<serverName>/debug` route has no counterpart here.

## License

MIT.

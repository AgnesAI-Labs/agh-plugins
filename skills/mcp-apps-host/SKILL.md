---
name: mcp-apps-host
description: Use when an MCP Apps server (one that declares the io.modelcontextprotocol/ui extension and ships interactive HTML cards) must be configured, inspected, called, or rendered through this plugin's tools.
---

# MCP Apps host

This plugin talks to **one** MCP server that declares the `io.modelcontextprotocol/ui`
extension. The server may be local (stdio) or remote (streamable HTTP). Everything the
host does is reachable through five tools plus this skill; no conversation web view is
required.

## 1. Configure the connection

The plugin reads its connection from the host environment, or from the plugin config
object with the same field names:

| Field | Environment variable | Meaning |
|-------|----------------------|---------|
| `serverName` | `MCP_APPS_SERVER_NAME` | short id (`[A-Za-z0-9_-]{1,32}`), also the tool-name prefix |
| `transport` | `MCP_APPS_TRANSPORT` | `stdio` (default) or `streamable-http` |
| `command` | `MCP_APPS_COMMAND` | stdio executable, e.g. `node` |
| `args` | `MCP_APPS_ARGS` | JSON array or space-separated arguments |
| `cwd` | `MCP_APPS_CWD` | optional working directory for the child process |
| `env` | `MCP_APPS_ENV` | JSON object of extra child environment variables |
| `url` | `MCP_APPS_URL` | streamable-HTTP endpoint, absolute `http(s)` |
| `headers` | `MCP_APPS_HEADERS` | JSON object of extra HTTP headers (auth goes here) |
| `toolCallTimeoutMs` | `MCP_APPS_TOOL_TIMEOUT_MS` | per-call timeout, default 60000 |

Parent credentials are scrubbed before the child process is spawned; put whatever the
server needs into `env` explicitly.

A quick local check uses the bundled zero-dependency demo server:

```
MCP_APPS_SERVER_NAME=demo
MCP_APPS_COMMAND=node
MCP_APPS_ARGS=<plugin dir>/demo/server.mjs
```

Call `mcp_apps_host_status` first: it reports the effective settings, why they are
incomplete, and (with `probe: true`) the live tool count. Missing configuration and an
unreachable server always come back as readable text, never as a crashed plugin.

## 2. Discover tools and their card form

`mcp_apps_list_tools` runs the `initialize` handshake with the ui extension capability
(`mimeTypes: ["text/html;profile=mcp-app"]`) and returns every tool with its card form:

- `referenced(ui://…)` — the tool **definition** carries `_meta.ui.resourceUri`; the HTML
  is fetched through `resources/read`.
- `declared` — the definition carries `_meta.ui` without a resource URI.
- `none` — no card.

The handshake must declare the extension, otherwise well-behaved servers strip
`_meta.ui` and the tool list looks plain.

## 3. Call tools

`mcp_apps_call_tool` takes the **raw** server tool name (not the `mcp__<server>__<tool>`
public form, which is only an addressing convention) plus an `arguments` object. The text
projection of `content` comes back unchanged; the card payload is summarised
(`form=`, `uri=`, `mimeType=`, `htmlChars=`), with the full `_meta.ui` printed minus its
HTML. `structuredContent` follows, clipped. Use `includeCard: true` only when the caller
needs the whole document inline.

Server-side `isError: true` results are returned as tool errors with the server text, the
same way the runtime reports a failed MCP call.

## 4. Render a card

`mcp_apps_render_card` returns the document an embedded iframe would have loaded:

- `uri: "ui://…"` — read that resource (only `ui://` is allowed, exactly as the bridge
  gate enforces);
- `tool: "<name>"` plus optional `arguments` — call the tool, prefer the result's
  `_meta.ui.resource.text`, otherwise resolve the definition's `resourceUri`.

The reply states the CSP and the sandbox attributes
(`allow-scripts allow-forms allow-popups`). Serve it in a sandboxed frame or save it as an
HTML file; the CSP already allows inline scripts and styles, `data:`/`blob:`/`https:`
images, and `connect-src 'none'` unless the card's own `_meta.ui.csp` widens it.

## 5. Bridge card messages

Cards talk JSON-RPC over `postMessage`. `mcp_apps_bridge` serves the same methods with the
same gates:

| method | behaviour |
|--------|-----------|
| `ui/initialize` | returns `protocolVersion`, `hostInfo`, `hostCapabilities`; with `tool` it also returns `lastToolResult`, `sessionId`, and the `ui/notifications/tool-input` + `ui/notifications/tool-result` replay notifications newer cards subscribe to |
| `tools/list` | inventory with `_meta.ui` |
| `tools/call` | whitelisted to tools the server actually lists; injects `session_id` into the arguments when the caller supplies one and the argument is absent |
| `resources/read` | `ui://` only |
| `ui/update-model-context` | stages text under `callId` for the next `ui/message` |
| `ui/message` | returns the text to relay, with any staged context reported separately as invisible context |

Because no conversation view is attached, `ui/message` cannot post a user message itself:
relay the returned `text` to the user, and treat `stagedContext` as model-facing context
for that turn rather than as part of the visible message.

## Failure handling

Every tool returns readable text and never throws. Common cases:

- `no MCP Apps server configured` — fill in `serverName` plus `command`/`url`.
- `spawn failed` / `MCP server exited (code=…)` — the command is wrong or the server
  crashed; the captured stderr tail is included.
- `MCP HTTP 401/403` — put the credential into `MCP_APPS_HEADERS`.
- `timed out` — raise `MCP_APPS_TOOL_TIMEOUT_MS`.

The connection is opened lazily, reused for later calls, and dropped automatically after a
transport failure so the next call reconnects.

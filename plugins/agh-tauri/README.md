# agh-tauri

Desktop shell bridge for Agnes Harness (AGH). This package converts the native-feature bridge of a desktop shell into three AGH tools and one bundled skill, without requiring host changes.

## Surfaces

| Surface | Name | Purpose |
| --- | --- | --- |
| tool | `desktop_link_check` | Validate an absolute `http`/`https` link and return protocol, host and normalized address. Read-only, local. |
| tool | `opencode_route_check` | Decide whether a request is routed to OpenCode and needs the `x-deepseek-harness-session-id` header. Read-only, local. |
| tool | `desktop_open_target` | Hand a validated link or an existing directory to the platform launcher. Open-world side effect. |
| skill | `desktop-shell-bridge` | When to use the tools and how the routing rule behaves. |

## Origin

Adapted from the desktop shell's native bridge package. The original registered web-server routes, injected scripts into the shell's web index and hooked LLM request headers; those paths depend on host services that AGH does not expose. The reusable, host-independent logic is preserved here:

- `safeWebUrl` protocol allow-listing,
- the platform launcher selection (`xdg-open` / `open` / `explorer`),
- the OpenCode route predicate and session header name.

Wire values (`x-deepseek-harness-session-id`, the `opencode` provider prefix and the `opencode.ai` host rule) are kept unchanged so existing gateways keep working.

## Limitations

- No HTTP route or index-script injection is provided; AGH has no web-server surface.
- `desktop_open_target` depends on a desktop session. On a headless host the launcher may exit immediately.
- No credentials are read or stored.

## License

MIT.

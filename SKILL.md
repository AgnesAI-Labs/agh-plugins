# Desktop shell bridge

桌面壳桥接插件的使用说明。它把桌面壳需要重复实现的三件事收敛成三个工具：链接安全校验、交给系统打开的原生目标、以及 OpenCode 会话头判定。

## 何时使用

- 收到外部链接、通知里的跳转地址、或用户粘贴的 URL，需要先判断能不能交给系统浏览器打开时，用 `desktop_link_check`。
- 用户明确要求“在浏览器里打开这个地址”或“打开这个目录”时，用 `desktop_open_target`。
- 需要判断某次模型请求是否走 OpenCode 网关、是否要附带会话标识请求头时，用 `opencode_route_check`。

## 工具

### desktop_link_check

入参 `url`。只接受绝对 `http` / `https` 地址，返回是否安全、协议、主机与规范化后的地址。不安全时返回原因（非绝对地址，或协议不在允许范围）。该工具不打开任何东西，可以在写操作之前反复调用。

### desktop_open_target

入参 `kind`（`url` 或 `directory`）与 `target`。`url` 会在校验通过后交给平台启动器；`directory` 必须是已存在目录。拒绝时以错误结果返回，不会静默失败。该工具有外部副作用，调用前应确认用户确实要求打开。

### opencode_route_check

入参 `provider` 与可选 `baseUrl`。判定规则与桥接实现一致：`provider` 以小写 `opencode` 开头即命中；否则看 `baseUrl` 主机是否为 `opencode.ai` 或其子域。命中时请求应附带 `x-deepseek-harness-session-id` 请求头，值为当前会话标识。

## 约定

- 链接校验与头判定都是只读的，可并发调用。
- 打开目标属于开放世界操作，结果依赖本机桌面环境；无图形会话（headless）时启动器可能立即退出，这不代表链接无效。
- 协议判断只放行 `http` 与 `https`，其他协议一律拒绝。

## English summary

Three tools: `desktop_link_check` validates an absolute http(s) link and returns the normalized address; `desktop_open_target` hands a validated link or an existing directory to the platform launcher; `opencode_route_check` decides whether a request is routed to OpenCode and therefore needs the session id header. Link and route checks are read-only; opening a target is an open-world side effect.

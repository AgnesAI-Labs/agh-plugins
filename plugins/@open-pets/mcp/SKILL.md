---
name: openpets-companion-messaging
description: 与 OpenPets 桌面桌宠互动时的调用约定：先查状态、短句发言、只用服务端声明的 reaction 枚举、不发送代码与敏感内容，并说明租约与 HTTP 模式的差异。
---

# OpenPets 桌宠互动约定

本技能配套 `mcp.json` 里声明的 OpenPets MCP 连接（上游包 `@open-pets/mcp`）。连接启用后，
工具由服务端通过 `tools/list` 注册，通常包括三个：

| 工具 | 用途 | 是否只读 |
| --- | --- | --- |
| `openpets_status` | 查询桌宠是否可达、当前事件实际打给哪只桌宠 | 是 |
| `openpets_react` | 在桌宠上放一个短反应（reaction） | 否 |
| `openpets_say` | 让桌宠显示一句短消息，可附带 reaction | 否 |

连接本身是否就绪，先用本插件自带的只读工具 `openpets_connection_status` 判断（它不发网络请求）。

## 调用顺序

1. 先调 `openpets_status`。返回里 `ok: false` 或 `appRunning: false` 时，看 `unavailableReason`
   是否说明桌面应用未启动或本地 IPC 不可用；此时不要继续发反应或发言。
2. 再调 `openpets_react` 或 `openpets_say`。`structuredContent.reaction` / `result` 里是服务端
   返回的操作结果，可直接复述关键字段。
3. 需要复查时再次调 `openpets_status`，不要靠猜测确认改动是否生效。

## 发言规则（由服务端校验）

- 消息去掉首尾空白后必须非空，长度不超过 140 个字符。
- 必须单行：含换行符或 NUL 会被拒绝。
- 不要发送代码、日志、密钥、令牌、URL、文件路径、用户数据；这些内容会显示在用户桌面上的
  桌宠气泡里，属于公开展示面。
- 发言内容用用户当前使用的语言，语气简短、面向“用户看得见的一行状态”。适合的场景是
  “开始处理任务”“构建通过”“等你确认”这类状态提示，而不是把回答正文塞进去。

## reaction 规则

`openpets_react` 与 `openpets_say` 的 `reaction` 参数只能取服务端工具 schema 里的枚举值
（上游由 `@open-pets/client` 的 `allowedReactions` 决定，服务端据此生成 `z.enum`）。
不要凭印象拼写 reaction 名称：先看工具 schema 的枚举，或先发一个不带 reaction 的
`openpets_say`。服务端对非法 reaction 会返回 `Invalid reaction. Use one of: ...`，
按提示里的枚举重试即可。

## 错误与不可用

- `OpenPets is unavailable` / `OpenPets desktop app is not running or local IPC is unavailable`：
  请用户在桌面启动 OpenPets 应用后重试；工具不会因为应用未启动而抛异常。
- `OpenPets lease is unavailable`：服务端在启动时或心跳失败后没能拿到桌宠租约；先调
  `openpets_status` 看 `leaseActive` 与 `staleReason`，再决定是否重试。
- 报错文本已被服务端脱敏（IPC 路径、套接字名、令牌、本地路径都会替换掉），原样转述即可，
  不要试图还原被隐藏的路径。

## 租约与传输模式

- stdio 模式（默认）：一个 AGH 连接对应一个进程、一份租约，服务端每 5 秒心跳续租，
  关闭时释放租约。可以用 `--pet <petId>` 指定目标桌宠；`petId` 形如
  `^[a-z0-9][a-z0-9_-]{0,63}$`，且 `builtin` 是保留值。
- HTTP 模式（`--transport http [--port <port>]`）：服务端只在 `127.0.0.1` 上监听
  `POST /mcp`（默认端口 7901），要求 `Authorization: Bearer <令牌>`，并校验 Host 与 Origin。
  该模式共享默认桌宠的租约，**不接受** `--pet`。令牌来自环境变量
  `OPENPETS_MCP_HTTP_TOKEN`（32–128 位 URL 安全字符）；未设置时进程启动会随机生成一个
  只在该进程生命周期内有效的令牌，并打印到 stderr。
- 同一时刻不要为一个用户开多个 stdio 连接去抢同一只桌宠，租约是单飞恢复的：
  心跳失败时才重新申请，重复连接只会互相顶掉。

## 什么时候不要用它

- 长文本、富文本、Markdown 表格：桌宠只能显示一行短句，改用正文回答。
- 需要用户确认的危险操作：桌宠只是展示面，不承担确认职责。
- 没有用户在场（无人值守批处理）：发言会落在用户桌面上，除非用户明确要求，否则不要刷屏。

---
name: im-channel-delivery
description: 把会话产出投递到 IM 渠道（Telegram、Slack、Discord、Matrix、飞书应用、企微自建应用、QQ 官方机器人、邮箱 SMTP、自定义机器人 Webhook）：先查配置，再按渠道上限分片发送，并说明入站方向的边界。
---

# IM 渠道投递

## 何时用

- 用户要求「把这段结果发到群里 / 发到 Telegram / 发到钉钉群」。
- 需要把一份长报告投递到 IM，而对方平台有单条长度上限。
- 需要确认某个渠道到底有没有配好凭据，再决定发不发。

## 顺序

1. 先 `im_channel_status`。它只读、不发网络请求，会逐渠道报告：令牌是否配置、homeserver 是否配置、默认目标是否配置、单条字符上限。
2. 再 `im_send_message`，至少给 `channel` 与 `text`。
   - `target` 省略时取该渠道的目标环境变量；显式传入优先。
   - `dryRun: true` 只做校验与分片，返回「切几条、每条多少字符」，用于先看切点是否落在语义边界。
   - `markdown: true` 只在渠道确实支持时用：Telegram 走 MarkdownV2，工具会自己把正文里的保留字符（``_ * [ ] ( ) ~ ` > # + - = | { } . !``）逐字转义后再发，调用方不要再手工转义；Slack 走 mrkdwn，Discord 原生支持，Matrix 退回纯文本。
3. 发送失败时先读返回文本：401/403 是令牌或机器人不在群里，404 是目标标识错，429 是限速（上游对单会话默认每分钟 15 条），5xx 是渠道临时故障。文案会带服务端原话，不要凭猜测重发。

## 分片规则

- 上限：Telegram 4096、Slack 3900、Discord 2000、Matrix 16000、飞书应用 4000、企微自建应用 2000、QQ 机器人 1800、自定义机器人 20000；邮箱单封 100000。
- 切点优先落在换行，其次按上限硬切；不会切开代理对（emoji）。
- 长消息不要自己先切成多段再分别调用，交给工具：它会保证顺序并汇总「原文 N 字符 → M 条」。

## 自定义机器人 Webhook 的报文形状

钉钉、企微、飞书/Lark 的群机器人都是「一个地址 + 固定 JSON 形状」，用 `AGH_IM_WEBHOOK_URL` 配地址，用 `AGH_IM_WEBHOOK_STYLE` 选形状：

- `text`（默认）：`{"text": "..."}`，适合自建接收端。
- `dingtalk`：`{"msgtype":"text","text":{"content":"..."}}`。
- `wecom`：`{"msgtype":"text","text":{"content":"..."}}`。
- `lark`：`{"msg_type":"text","content":{"text":"..."}}`（飞书/Lark 自定义机器人用下划线键名 `msg_type`，写成 `msgtype` 会被拒）。

地址里的 `access_token` / `key` 属于秘密，不要贴进会话或写进文件；放到环境变量里。

## 入站方向的边界

上游插件的另一半能力是**入站**：机器人长轮询 / WebSocket 收群消息，按 @ 提及、白名单、会话队列的规则决定是否触发会话，再把会话里的审批卡片、状态反应、可编辑流式消息同步回群。这需要宿主提供两样社区插件没有的东西：

1. 常驻连接与重连监督（进程内的长连接生命周期）；
2. 把外部消息注入为某个会话的用户输入（会话注入面）。

所以本插件只做**出站**。要覆盖入站的场景，可行的替代是：让宿主会话（或定时任务）主动运行，把结果用 `im_send_message` 投到群里；用户想看进度就在会话里提问，而不是在群里发消息触发。

## 应用型渠道（非 Webhook）

飞书/Lark 自建应用、企微自建应用、QQ 官方机器人都是「应用凭据换 token，再按会话 ID 发」，直接给 `channel` 即可，插件内部先换 token 再发：

- `feishu`：`AGH_IM_FEISHU_APP_ID` + `AGH_IM_FEISHU_APP_SECRET` 换 tenant_access_token，再按 `chat_id` 发 `/open-apis/im/v1/messages`。
- `wecomApp`：`AGH_IM_WECOM_APP_CORP_ID` + `AGH_IM_WECOM_APP_CORP_SECRET` + `AGH_IM_WECOM_APP_AGENT_ID`，按 `touser` 发 `/cgi-bin/message/send`。
- `qq`：`AGH_IM_QQ_APP_ID` + `AGH_IM_QQ_CLIENT_SECRET`，目标写 `group:<群openid>` 或 `user:<用户openid>`。
- `email`：`AGH_IM_EMAIL_SMTP_HOST` / `AGH_IM_EMAIL_SMTP_PORT` / `AGH_IM_EMAIL_SMTP_USER` / `AGH_IM_EMAIL_SMTP_PASS` / `AGH_IM_EMAIL_FROM`，收件人给 `target`。

这些渠道的 token 由插件现取现用、不进返回值；失败时返回服务端原话（飞书看 `code`、企微看 `errcode`、QQ 看 HTTP 状态）。

## 群历史与文件

- `im_group_history`（只读）读 `AGH_IM_GROUP_HISTORY_FILE` 指向的 JSONL，可按群筛选、限制条数。
- `im_group_file` 把群附件复制进 `AGH_IM_GROUP_STAGE_DIR`，源文件不改。
- `im_return_file` 把工作区文件登记为回传文件（复制到 `AGH_IM_RETURN_DIR`，报大小与 sha256 前 16 位）。

## 未移植的部分（明确降级）

- 会话渠道投影与 Web 设置面板：上游用宿主 RPC 把每个渠道的会话状态画到侧边栏，并提供 web 设置页；AGH 社区插件没有这两个宿主 RPC，插件改为环境变量配置 + `im_channel_status` 的自检报告。
- 入站长连接（飞书/钉钉/企微/QQ 的 WebSocket、微信个人号、WhatsApp、iMessage、邮件收信）：需要宿主常驻连接与会话注入，不在社区插件面内。
- 审批卡片、状态反应、可编辑流式消息、语音：依赖各平台私有协议与二进制媒体处理，本插件只做出站文本/长文分片。

## 环境变量一览

| 变量 | 用途 |
| --- | --- |
| `AGH_IM_TELEGRAM_BOT_TOKEN` / `AGH_IM_TELEGRAM_CHAT_ID` | Telegram 机器人令牌 / 默认 chat_id |
| `AGH_IM_SLACK_BOT_TOKEN` / `AGH_IM_SLACK_CHANNEL` | Slack 机器人令牌 / 默认频道 |
| `AGH_IM_DISCORD_BOT_TOKEN` / `AGH_IM_DISCORD_CHANNEL_ID` | Discord 机器人令牌 / 默认频道 ID |
| `AGH_IM_MATRIX_HOMESERVER_URL` / `AGH_IM_MATRIX_ACCESS_TOKEN` / `AGH_IM_MATRIX_ROOM_ID` | Matrix homeserver 根地址 / 访问令牌 / 默认房间 |
| `AGH_IM_WEBHOOK_URL` / `AGH_IM_WEBHOOK_STYLE` | 自定义机器人地址 / 报文形状 |
| `AGH_IM_FEISHU_APP_ID` / `AGH_IM_FEISHU_APP_SECRET` / `AGH_IM_FEISHU_CHAT_ID` | 飞书自建应用凭据 / 默认 chat_id |
| `AGH_IM_WECOM_APP_CORP_ID` / `AGH_IM_WECOM_APP_CORP_SECRET` / `AGH_IM_WECOM_APP_AGENT_ID` / `AGH_IM_WECOM_APP_TOUSER` | 企微自建应用凭据与 AgentId / 默认收件人 |
| `AGH_IM_QQ_APP_ID` / `AGH_IM_QQ_CLIENT_SECRET` / `AGH_IM_QQ_TARGET` | QQ 机器人凭据 / 默认目标 |
| `AGH_IM_EMAIL_SMTP_HOST` / `AGH_IM_EMAIL_SMTP_PORT` / `AGH_IM_EMAIL_SMTP_USER` / `AGH_IM_EMAIL_SMTP_PASS` / `AGH_IM_EMAIL_FROM` / `AGH_IM_EMAIL_TO` | SMTP 服务器与账号 / 默认收件人 |
| `AGH_IM_GROUP_HISTORY_FILE` | 群历史 JSONL（`im_group_history` 的读取来源） |
| `AGH_IM_GROUP_ARCHIVE_DIR` | 群附件归档目录（`im_group_file` 只在这个目录内按 `attachmentId` 取文件） |
| `AGH_IM_GROUP_STAGE_DIR` | 群附件会话暂存目录（`im_group_file` 的复制目标，缺省 `$TMPDIR/agh-im-group-session`） |
| `AGH_IM_RETURN_DIR` | 回传队列目录（`im_return_file` 写入 `return-queue.jsonl`，`im_send_message` 的 `attachments` 从此读取） |

令牌只在发送时从环境读取，插件不回显、不落盘。沙箱里默认没有这些变量，所以未配置时工具返回的是「缺什么、往哪儿填」而不是空结果。

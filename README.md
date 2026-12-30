# 即时通讯渠道投递（AGH 社区插件）

把会话产出投递到 IM 渠道：Telegram、Slack、Discord、Matrix，飞书/Lark 自建应用、企微自建应用、QQ 官方机器人、邮箱（SMTP），以及钉钉 / 企业微信 / 飞书这类「自定义机器人 Webhook」。
按渠道自己的字符上限在换行处安全分片，超长自动续发，并在凭据缺失、目标缺失、服务端拒绝时返回可读的中文说明。

## 五个工具

| 工具 | 读/写 | 作用 |
| --- | --- | --- |
| `im_channel_status` | 只读 | 逐渠道报告凭据/地址/默认目标是否就位、单条上限多少、缺什么往哪儿填。不发网络请求。 |
| `im_send_message` | 写入外部系统 | 按渠道协议发送文本；`dryRun` 只预览分片，`markdown` 按渠道支持程度启用（Telegram 由工具转义 MarkdownV2），`target` 省略时取默认目标。 |
| `im_group_history` | 只读 | 读 `AGH_IM_GROUP_HISTORY_FILE` 指向的 JSONL 群历史，可按群筛选、限制条数。 |
| `im_group_file` | 写入 | 按 `attachmentId` 从 `AGH_IM_GROUP_ARCHIVE_DIR` 取群附件，复制进 `AGH_IM_GROUP_STAGE_DIR`。 |
| `im_return_file` | 写入 | 把工作区文件登记为回传附件（写入 `AGH_IM_RETURN_DIR/return-queue.jsonl`，返回 artifactId、大小与 sha256）。 |

配一个技能 `im-channel-delivery`，写明分片规则、各渠道报文形状、失败码含义，以及入站方向为什么不在社区插件范围内。

## 配置

全部通过环境变量提供，插件不回显令牌、不落盘：

```sh
AGH_IM_TELEGRAM_BOT_TOKEN=...      AGH_IM_TELEGRAM_CHAT_ID=...
AGH_IM_SLACK_BOT_TOKEN=...         AGH_IM_SLACK_CHANNEL=...
AGH_IM_DISCORD_BOT_TOKEN=...       AGH_IM_DISCORD_CHANNEL_ID=...
AGH_IM_MATRIX_HOMESERVER_URL=...   AGH_IM_MATRIX_ACCESS_TOKEN=...   AGH_IM_MATRIX_ROOM_ID=...
AGH_IM_WEBHOOK_URL=...             AGH_IM_WEBHOOK_STYLE=text|dingtalk|wecom|lark
```

缺项时 `im_channel_status` 会把缺的变量名列出来，`im_send_message` 直接拒发并给同样的清单——不会静默丢消息。

## 与上游的取舍

上游是一个面向十余个 IM 平台的**双向会话网关**：入站消息按 @ 提及、白名单、会话队列的规则触发宿主会话，出站回复再按平台能力渲染（可编辑流式消息、审批卡片、状态反应、语音、群历史）。

社区插件可以完整表达其中的**出站投递面**，因此这里保留：各平台自己的发送协议、按渠道上限的分片、Markdown 形态选择、失败码到修复建议的映射。以下部分没有移植，原因是它们依赖宿主进程内的能力或平台专有二进制：

- **入站长连接与消息注入**：需要常驻长轮询 / WebSocket 生命周期，并把外部消息注入成会话输入；社区插件面（tools / skills / hooks / services / slots / projections / resources / eventLog / providers）不提供会话注入。
- **平台专有客户端**：QQ 官方连接器、企业微信智能机器人 SDK、钉钉 Stream 长连接、WhatsApp（Baileys）、iMessage（仅 macOS）、邮件 IMAP/SMTP 收件与语音解码等，属于各自平台的私有接入，未在插件内打包二进制依赖。
- **Web 设置面板**：上游的面板是宿主客户端 UI 的注入式页面，社区插件没有等价插槽，配置改为环境变量 + `im_channel_status` 自检。

## 使用

```text
im_channel_status                       # 先看有没有配好
im_send_message {channel:"telegram", text:"...", dryRun:true}   # 看切点
im_send_message {channel:"telegram", text:"...", target:"123456"}  # 真发
```

## 许可

MIT，见 `LICENSE`。

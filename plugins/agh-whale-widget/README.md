# 小鲸鱼余额挂件

把上游挂件的余额/额度查询、用量账本、提醒与挂件界面搬到 Agnes：四个只读工具、一个常驻状态行、
一个客户端挂件页与插槽，以及一个自己写账本的观察循环。

## 工具

| 工具 | 只读 | 出网 | 说明 |
| --- | --- | --- | --- |
| `whale_balance` | 是 | 是 | 内置 DeepSeek/modelgo/openrouter 模板或 `api.json` 模型；凭据只从 AGH 凭据存储解析 |
| `whale_usage_summary` | 是 | 否 | 合并 `state.json`、`usage-archive.json` 与旧版 `usage.json`，按币种与不重叠窗口汇总 |
| `whale_reminder_policy` | 是 | 否 | 解释余额、预算与轮次提醒的开关与阈值 |
| `whale_setup_check` | 是 | 否 | 数据目录、模型、账本、素材与客户端组件是否就位 |

## 数据目录

只有一个：`<AGH_HOME>/data/whale-widget/`（`AGH_HOME` 未设置时是 `~/.agh`）。

- `state.json`：观察循环写的账本（`accounting.books`）、最近余额、`reminders`、`lastError`；
- `usage-archive.json`：归档账本，参与汇总；
- `usage.json`：旧版账本与提醒设置；
- `api.json`：余额模型注册表（`models[]`、`active`）。

## 界面与服务

- 客户端模块 `client/index.js` 的 `apply(ctx, config)` 注册 homeEntries 页面 `whale-widget` 与
  `conversation.chat.turnTail` 插槽；样式只有 `client/index.css`。
- 数据来自声明过的 profile 服务 `whale.state`（`client/agnes.client.json` 里声明了 `services` 与 `slots`）。
- 插件内核每 60 秒及每次轮次结束时观察一次余额，写入 `state.json`；命中阈值写入 `reminders`。

## 许可

MIT（代码）。角色图与两段切入音效按 MIT 随包分发，其余素材沿用上游各自的许可。

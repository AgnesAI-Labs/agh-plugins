---
name: whale-widget-config
description: 小鲸鱼余额挂件的数据目录、api.json 与内置模型、凭据来源、按币种与观测窗口的记账口径、提醒语义与不可移植边界。
---

# 小鲸鱼余额挂件：配置与记账口径

挂件本体是客户端里的角色：定时取余额、把差额记成"已观测消费"，在余额过低或预算超支时弹泡泡。
社区插件接管了它的数据面与展示面：同一套余额请求契约、同一套账本结构，加上 homeEntries 页面、
`conversation.chat.turnTail` 插槽与 `whale.state` 服务。本文所有路径与行为都与随包代码一致。

## 1. 数据目录

只有一个：`<AGH_HOME>/data/whale-widget/`（`AGH_HOME` 未设置时是 `~/.agh`）。没有别的覆盖开关。

| 文件 | 内容 | 谁写 |
| --- | --- | --- |
| `state.json` | 观察账本 `accounting.books[<modelId>-<CUR>].days[<YYYY-MM-DD>]`、最近余额、`reminders`、`lastError` | 插件内核（`.tmp` + rename，mode 0600） |
| `usage-archive.json` | 历史归档账本，参与汇总 | 挂件/用户 |
| `usage.json` | 旧版账本与提醒设置（`alert`/`budget`/`events`/`periodTip`） | 挂件/用户 |
| `api.json` | 余额模型注册表：`models[]`、`active` | 用户 |

角色图、音效、泡泡图素材随包发布在 `assets/`，不需要写进数据目录。

## 2. 余额模型与凭据

内置模型不需要写进 `api.json`：`deepseek`（`https://api.deepseek.com/user/balance`，Bearer，
余额取 `balance_infos[].total_balance`）、`modelgo`、`modelgo_intl`、`openrouter`（`total - used`）。
自定义模型两种形态都认：`request`/`response` 记录，或旧式 `balance: { url, auth, json }` / `quota` 记录（自动推导）。

```json
{ "id": "my-gateway", "label": "自建网关", "keyRef": "MY_GATEWAY_KEY", "allowCustomHost": true,
  "request": { "method": "GET", "url": "{{baseUrl}}/balance",
               "headers": [{ "name": "Authorization", "value": "Bearer {{key}}", "enabled": true }],
               "query": [], "bodyType": "none", "body": "", "timeoutMs": 15000, "sendCredentials": false },
  "response": { "balance": "data.balance", "currency": "data.currency" } }
```

- **凭据**：只从 AGH 凭据存储解析（`ctx.credentials.resolve(model.keyRef || 模板 keyRef)`）。
  插件**不读环境变量**，`api.json` 里也不放明文密钥；没有凭据时工具直接说明缺哪个 name。
- **目的地授权**：凭据只发给模板声明的端点；自建网关必须在该模型上写 `allowCustomHost: true`。
- **模板变量**：`{{key}}`/`{{secret}}`、`{{baseUrl}}`、`{{model}}`、`{{currency}}`，旧式 `{key}` 也接受。
  `{{env:NAME}}` **不展开**：模型配置不能读宿主环境变量。
- **密钥模板守卫**：地址、查询串、消息头或请求体任一处出现密钥模板时，必须 `sendCredentials: true`
  （旧式推导条目除外）才会发出请求。
- **响应解析**：`response.balance`，或 `total - used`；`response.items[]` 明细；
  DeepSeek 原生 `balance_infos[]` 多币种；`kind: "quota"` 的模型读 `windows[]`（名称、已用百分比、重置时间）。
- **请求构造**：`bodyType: "form"` 用 `application/x-www-form-urlencoded`；`Host`、`Content-Length`、
  `Connection`、`Transfer-Encoding`、`TE`、`Upgrade`、`Cookie`、`Set-Cookie`、`Expect` 等头丢弃；
  消息头/查询串剥掉换行；重定向拒绝；云元数据地址（`metadata.google.internal`、`169.254.0.0/16`、
  `100.100.100.200`）与带用户名密码的 URL 拒绝。
- **轮询模型**：观察循环用 `api.json` 的 `active`；没有 `active` 时用第一个自定义模型，都没有才用内置 DeepSeek。

## 3. 记账口径

- 观察循环每 60 秒取一次余额，`turn_end` / `turn_stopping` 钩子再触发一次；一次观测 = 一条样本。
  同一天相邻样本的下降记为消费（`debitUnits`），上升记为到账（`creditUnits`），以 1e-8 为单位的定点整数运算，
  日期按**北京时间自然日**切分；重复或时间倒流的样本直接忽略。
- 账本按 `<modelId>-<CUR>` 分本：换模型/换 key 就是换一本，旧本仍可读。
- 汇总只在**同币种**的本之间合并；窗口（当天首个样本到最后一个样本）重叠时**取较大者**
  （与上游 mergeBookSpend 一致），既不算两遍，也不会把数据整段丢掉。不同币种永不合并。
- 三个来源都参与汇总：`state.json`、`usage-archive.json` 与旧版 `usage.json` 的 `history`（标注"含旧版汇总"）。
- **部分数据**：观测起点距当日 00:00 超过 10 分钟、或已过去的某天最后一次观测距次日 00:00 超过 10 分钟，
  该行标为"部分数据"并给出原因。
- 取数失败会写入 `state.lastError` 并在客户端提示，不会把失败伪装成 0。

## 4. 提醒语义

- 观察循环命中阈值即写 `reminders`：余额低于 `alert.below`（默认 5）、当日已观测消费超过
  `budget.amount`（默认 10）。客户端随即弹出泡泡并播放所选角色的切入音效（受设置 `sound` 约束）。
- `turn_end` / `turn_stopping` 钩子会再观察一次，等价于上游轮次结束的提醒触发点。
- **提问与授权等待的泡泡不可用**：本宿主没有对应钩子，插件不声称能弹这两类提醒；
  `usage.json` 里 `events.question` / `events.approval` 只是原挂件的设置，插件不会执行它们。
- `whale_reminder_policy` 会把 `usage.json` 的设置读回来解释（阈值、自动关闭时长、开关）。

## 5. 界面与数据通路

- 客户端模块 `client/index.js` 导出 `apply(ctx, config)`：注册 homeEntries 页面（id `whale-widget`）与
  `conversation.chat.turnTail` 插槽，样式只有 `client/index.css` 一份（descriptor 的 `styles` 声明）。
  React 走模块导入，不依赖全局变量。
- 数据通路只有一条：客户端调用声明过的 profile 服务 `whale.state`（`client/agnes.client.json` 的
  `services` 与 `slots` 都写了）。页面每 20 秒查询一次，"刷新"按钮立即查询；没有事件总线、没有全局变量。
- 服务没有数据时显示空态文案，不会显示虚构数字；示例数据只在 `?agh-market-preview=sample` 下出现。
- 角色（冬装/普通款）与声音是**客户端本地状态**：初值来自 `client/agnes.client.json` 的 `publicConfig.settings.theme` / `.sound`，
  切换按钮只改本地状态，轮询不会覆盖；服务快照不返回主题。

## 6. 边界

以下只在挂件本体（Electron 壳与宿主 Web 客户端）里，社区插件无法表达：桌面模式的透明窗口与位置、
系统音频频谱律动（`lib/desktop/*`）、MOD 运行时（`assets/mods/*` 动态加载）、多语言切换与旧数据迁移。
素材中的角色图与两段切入音效按 MIT 随包分发（音效由客户端组件播放），其余素材沿用上游各自的许可。

---
name: commandcode-setup
description: 配置与排查 Command Code 供应商：密钥与多账号轮换、网关地址、模型目录，以及 HTTP 401/404/422/429 与流空闲的含义。
---

# Command Code 供应商

Command Code 是第三方模型网关。本插件把它注册成 Agnes 的模型供应商路由
`commandcode`，聊天走 Provider API 的 OpenAI 兼容通道
`{apiBase}/provider/v1/chat/completions`（SSE 流式），原样保留上游的
`Authorization: Bearer <key>`、`CommandCode-Session-Id` 与可选的 `x-cmd-zdr: 1` 头。

## 配置

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `apiKeyEnv` | `COMMANDCODE_API_KEY` | 主账号密钥所在的环境变量 |
| `accounts` | 空 | 追加账号：`{ label, apiKeyEnv }` 或 `{ label, apiKey }` |
| `apiBase` | `https://api.commandcode.ai` | 网关地址，自建反代填这里，不带尾斜杠 |
| `models` | 内置快照 | 逗号分隔的模型 id，覆盖整个目录 |
| `zdr` | `false` | true 时每个请求带 `x-cmd-zdr: 1`（要求零数据保留） |
| `maxTokens` | 不发送 | 作为 `max_tokens` 发送的输出上限 |
| `requestTimeoutMs` | `300000` | 等待响应头的上限 |
| `streamIdleTimeoutMs` | `300000` | 响应头到达后，流式数据之间的空闲上限 |

密钥只从环境变量或配置读取，插件不写任何凭据文件。

## 多账号轮换

账号按 `apiKeyEnv` → `accounts` 的顺序使用。只有上游以 **401 / 403 / 429** 拒绝时，
本轮才会被动换到下一个账号；其它状态（400/404/422）属于这次请求本身，直接报错，
不会把别的账号拖进来。全部账号都被拒绝时，错误文本会写明尝试了几个账号。

## 模型目录

内置目录就是上游快照里的全部 119 个 id（来自 model-snapshot.ts 的 KNOWN_PLANS），
每个条目带上游套餐档位、快照里声明的输出上限和图片输入标记，不编造上下文窗口或
价格。`models` 配置可整体替换这份目录，例如
`Qwen/Qwen3.8-Max,claude-sonnet-5-6,stealth/crux-alpha:free`。目录只影响模型选择器
与工具输出；上游是否真的服务某个 id 由网关决定。

## 图片附件

图片块会转成 OpenAI 的 `image_url`（内联 base64）发给网关。带 `ref` 而没有内联
数据的附件无法读取，此时会明确报错并要求重新附加，绝不会静默丢弃。

## 错误含义

- `HTTP 401 / 403`：密钥失效，换新密钥或换账号。
- `HTTP 404`：`apiBase` 上没有该路径，自建反代需要转发 `/provider/v1/chat/completions` 与 `/v1/whoami`。
- `HTTP 422`：模型不支持这次请求的能力组合，或 ZDR 容量不足。
- `HTTP 429`：套餐额度或并发到上限。
- 流空闲超时：响应头到了但长时间没有数据，本轮中止；稍后重试或换模型/账号。

## 工具

- `commandcode_models`：只读，列出目录、网关、注册状态与已配置密钥数。
- `commandcode_usage`：只读，逐个账号请求 `/v1/usage/summary?since=`（今日 UTC 零点）。
- `commandcode_account`：只读，用第一个可用密钥请求 `/v1/whoami`。

## 会话成本 projection

`commandcode.session` 把 `turn_end` / `model_usage` 事件折算成会话成本：从事件里读
输入、输出与缓存命中 token，按随包价目表（`prices.mjs`，取自源 `model-prices.ts`）
计价，按 prompt 规模选中上下文分层，并应用源里的 slug 覆盖表；状态里保留
`sessionCost`、`lastTurnCost` 与最近 64 轮成本。宿主是否接受了这次注册，由
`commandcode_models` 如实报告。

## 未移植的能力

官方 CLI 传输（`/v1/generate`）、浏览器登录回调服务、Web 搜索供应商与 TUI 设置段
没有移植：它们依赖原宿主的凭据服务、设置存储、Typert 网关与命令服务。

浏览器侧随包提供一个可编辑的设置页：`agnes.clientDescriptors` 指向
`client/agnes.client.json`，入口 `client/index.js` 导出 `mount(container)`（把
`client/index.html` 渲染到容器里）与 `describe()`。页面可编辑网关、密钥变量、账号
槽、模型白名单、ZDR 与两个超时，草稿保存在浏览器本地，并能导出一段可直接粘贴的插件
配置；还能用一次性密钥查询 `/v1/usage/summary`（密钥不保存），按 token 数与随包价目表（`client/prices.js`，取自源 `model-prices.ts`）估算单轮成本，并把过去的查询记在本地历史表里。它是设置与用量页面，
不是原 React 面板的重建（那需要本包不携带的打包器）；宿主侧持久化仍由插件
configSchema 与 `commandcode_usage` 承担。

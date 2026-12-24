# Token 用量与费用监控

本插件监控会话的 token 用量与金额。会话用量由 `token-cost` 投影从
`assistant/message` 事件自动采集，每次模型调用按其时间戳计价，不需要手动
记录。手动能力用于导入、补录、规则维护、余额记账与预算检查。

## 计费规则

价格单位是「每百万 token」，不做币种换算。规则按 provider → model 保存：

- `mode: "fixed"`：所有时段使用 `fixed` 价格。
- `mode: "peak"`：按 `periods`（北京时间，周日为 0，`start`/`end` 为当天分钟数，
  左闭右开）在 `peak` 与 `offPeak` 价格间切换；周末与中国法定节假日按低谷价。
- `tiers` / `peakTiers` / `offPeakTiers`：按输入上下文 token 分层，最后一级
  `maxInputTokens: null`；命中层优先于该时段基础价格。
- `multiplier`：必须为正数，乘在四个分项上。
- `cacheWrite`：省略或 `"input"` 表示继承该层输入价；`null` 表示该项未定价。
- `currency`：`CNY` 或 `USD`，只用于分币种汇总。
- 任一被使用 token 数对应的价格为 `null` 时，该次调用记为 `unpriced`，
  只计 token 不计金额；未知模型不会被猜成某个价格。

`provider` 属于官方族（`deepseek`、`deepseek-official`、`deepseek-api-key`、
`deepseek-account`）且没有自己的条目时，继承 `deepseek-official` 的规则。
此时 `token_monitor_billing_update` 返回 `INHERITED_BILLING_RULES` 并零写入：
新建局部条目会遮蔽继承价格。要改价格就改共享条目。

更新规则必须带当前 `revision`；冲突时重新读取再只应用用户要求的改动。
历史费用不因规则更新而改变。

## 工具

| 工具 | 用途 |
| --- | --- |
| `token_monitor_billing_get` | 读取规则、revision、规则来源；可按 provider/model 过滤 |
| `token_monitor_billing_update` | 按 revision 保存指定字段；拒绝继承条目的局部覆盖 |
| `token_monitor_balance_get` | 读取已记账的余额与滚动额度窗口 |
| `token_monitor_balance_update` | 记录一个账户余额快照 |
| `token_monitor_usage_record` | 追加导入/补录的一次用量并当场计价；`peak` 可强制峰/谷价（仅 peak 规则） |
| `token_monitor_usage_summary` | 汇总 all / 30d / 7d / today 的调用、token、缓存命中率、金额与预算 |
| `token_monitor_budget_set` | 设置每日/每月预算与告警开关 |

## 余额与通知

余额来自 `token_monitor_balance_update` 记录的账户报表；没有配置任何外部
对账单端点时，`token_monitor_balance_get` 会明确说明「未记录」，不会自行
编造余额。`token_monitor_balance_update` 可以顺带记录一个对账单路径
（`statementEndpoint`，例如 `/user/balance`），它只作参考：本插件不发起
网络请求。`token_monitor_balance_get` 的 `refresh` 会重新读取宿主插件存储，
让其他会话刚写入的余额可见，返回 `refresh.performed` 与
`statementEndpointConfigured`，不会访问该路径。预算告警在本插件内可见：
状态栏显示当日花费与是否超额，`token_monitor_usage_summary` 返回 `budget`
与最近 `alerts`，`turn_end` 钩子把最近的预算告警写入插件事件账本（`alert`）。
本插件不调用外部通知渠道。

## 峰谷强制

`token_monitor_usage_record` 的 `peak` 只改变这一次调用的时段判定：`true`
按峰价、`false` 按谷价，忽略规则时间窗；固定价规则没有峰谷之分，会返回
`PEAK_NOT_APPLICABLE`，不会静默忽略参数。自动采集的会话用量始终按规则
时间窗计价。

## 汇总口径

- 只统计本进程观察到的用量（投影自动采集 + 手动补录），按北京时间自然日分组。
- `cacheHitRate = cacheRead / (input + cacheRead)`。
- `costPer100mTokensCny = CNY 花费 / 全部 token × 1e8`。
- `billingStatus` 不是 `priced` 的记录计入调用数与 token，不计金额。

## 数据归属

规则、预算与余额保存在宿主插件存储（`capabilities.store`）中，告警与用量
明细按会话保留在内存（有上限），不读取宿主主目录，不写任意私有文件。
插件卸载后宿主回收存储；需要长期保留时用 `token_monitor_usage_summary`
导出汇总。

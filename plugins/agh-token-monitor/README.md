# Token 用量与费用监控

把上游 token 监控插件的 Agent 能力移植为 Agnes 社区插件。会话 token 用量由
`token-cost` 投影从 `assistant/message` 事件自动采集；每次调用按当时的计费规则
计价，规则支持固定价与峰谷时段、阶梯价、倍率、币种，以及官方 provider 族的
继承规则。

## 提供的表面

- **工具**：`token_monitor_billing_get`、`token_monitor_billing_update`、
  `token_monitor_balance_get`、`token_monitor_balance_update`、
  `token_monitor_usage_record`、`token_monitor_usage_summary`、
  `token_monitor_budget_set`
- **投影**：`token-cost`（会话累计调用数、各类 token、金额与最后活动时间）
- **钩子**：`turn_end` 把预算告警写入插件事件账本
- **槽位**：`status.line` 显示当日花费与预算状态
- **技能**：`token-monitor` 操作指南

## 数据与安全

计费规则、预算和余额保存在宿主插件存储（`capabilities.store`），用量明细与
告警在内存中有界保留。插件不读取宿主主目录或环境变量，不执行外部命令，
不发起网络请求；价格与余额只来自显式规则或用户记账，不会虚构。

`token_monitor_usage_record` 的 `peak` 参数可对单次导入强制峰价或谷价，仅适用
于 `mode: "peak"` 的规则；固定价规则会返回 `PEAK_NOT_APPLICABLE`。
`token_monitor_balance_update` 可记录一个对账单路径（仅作参考），
`token_monitor_balance_get` 的 `refresh` 会重新读取插件存储，让其他会话写入的
余额可见，但不会访问该路径。

## 未移植的部分

上游的通知渠道、微信联动、反馈挂件与网页面板依赖宿主私有 UI/网络/凭据服务，
本包以状态栏、投影和工具结果承载可迁移的读数与告警；本包不发起外部对账请求，
账户余额只来自用户记账或导入，记录的对账单路径仅作参考。

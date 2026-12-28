# XD Pool（AGH 版）

把**本机 WorkBuddy 桌面 App 里登录过的每个账号**合成一个额度池：一个号被限流就冷却、
请求自动落到下一个健康的号，冷却结束自动回到队列。这是该项目 3.6.0 版移植到 Agnes Harness 插件表面的版本：既是一个**模型提供方**（`providers`，池里的账号直接供模型选择器使用），
也带一套**管理工具与技能**（`tools` + `skills`）。

## 它做什么

- **零配置发现**：直接读桌面 App 自己写的凭据文件，不需要在插件里录任何东西。登过几个号就有几个号。
- **持久池**：账号身份、顺序、冷却状态落盘到 `~/.xdpool/accounts.json`（权限 0600），重启不丢。
- **真实失败切换**：模型请求按所选顺序取号，上游返回 429 时把该号写入冷却（优先用 `retry-after`，否则默认 60 秒），
  同一次请求立刻换下一个号重试；成功的那次会把「最后使用时间」与轮询游标写回池。
- **四种分配方式**：`priority`（按发现顺序）/ `round-robin`（轮询）/ `balanced`（最久未用优先）/ `sticky`（固定一个号直到它冷却），
  用 `xdpool_settings` 读写。
- **签到与积分**：按账号查今日签到状态、连登天数，并领取当日签到奖励；「已签到」「当前无签到活动」都按正常结果返回。
- **诊断**：哪些目录被扫描、哪些凭据读不出来（被 App 加密、刷新令牌过期、文件损坏），原因逐条写清。

## 工具

| 工具 | 作用 | 联网 | 写操作 |
| --- | --- | --- | --- |
| `xdpool_status` | 池健康：账号数 / 冷却数 / 下一个账号 / 状态文件位置 | 否 | 否 |
| `xdpool_accounts` | 列出账号：地区、域名、令牌到期、冷却剩余 | 否 | 否 |
| `xdpool_doctor` | 诊断发现：扫描目录、被跳过的文件与原因 | 否 | 否 |
| `xdpool_settings` | 读/改分配方式（priority / round-robin / balanced / sticky）与冷却时长 | 否 | 是 |
| `xdpool_sync_pool` | 把发现的账号写进池（可清理已离线账号） | 否 | 是 |
| `xdpool_reset_cooldowns` | 清除某个或全部账号的 429 冷却 | 否 | 是 |
| `xdpool_checkin_status` | 查今日签到状态、连登天数、每日积分 | 是 | 否 |
| `xdpool_checkin` | 领取今日签到奖励 | 是 | 是 |
| `xdpool_channels` | 列出 24 个登录通道与登录方式，标出已存 key 的厂商 | 否 | 否 |
| `xdpool_channel_login` | 某个通道的登录地址与下一步（扫码 / OAuth / 存 key） | 否 | 否 |
| `xdpool_aggregate_vendors` | 77 家聚合厂商、端点、模型数、已存 key 数 | 否 | 否 |
| `xdpool_aggregate_keys` | 已存聚合 key（只显示末四位） | 否 | 否 |
| `xdpool_aggregate_add` | 保存一家厂商的 API key 到本机聚合池（0600） | 否 | 是 |
| `xdpool_aggregate_remove` | 删除某个/全部聚合 key | 否 | 是 |
| `xdpool_usage` | 本地用量账本：服务次数、按账号/模型统计、签到积分 | 否 | 否 |
| `xdpool_gateway` | 启动/停止/查看本地 OpenAI 兼容网关（127.0.0.1:8791） | 是 | 是 |

另有技能 `xdpool-pool-guide`：操作手册（怎么加号、哪些现象不是故障、不要做什么）。

## 安装

```sh
agh plugins add ./agh-xdpool-3.6.0.tgz --yes
```

装完在插件页确认 `XD Pool` 已启用，新开会话即可看到上面十六个工具与技能 `xdpool-pool-guide`。

要让池里的账号成为**模型提供方**，把包内的 `provider.example.json` 合并进当前 AGH
档案（profile）的 provider 段：它声明一条 `xdpool` 线路（`api: workbuddy-pool`，由本插件的
`agh-xdpool` 适配器提供）和 WorkBuddy 的模型清单。未加这段配置时，插件仍可安装、工具仍可用，
只是模型选择器里不会出现这条线路。

## 加一个账号

在 WorkBuddy 桌面 App 里换登一次，然后运行 `xdpool_sync_pool` 与 `xdpool_status`。
桌面 App 在同一时间只保留当前登录账号的凭据，所以「换着登几次」就是「池里有几个号」。
桌面 App 装在非默认路径时，用环境变量 `WORKBUDDY_AUTH_FILE` 指向那个 `auth` 文件或目录，
再用 `xdpool_doctor` 确认它被扫描到。

## 数据与隐私

- 凭据只从桌面 App 的登录文件**读取**，从不写回，也从不打印令牌、刷新令牌或账号内部 id 以外的无关字段。
- 池状态文件只记账号标签、地区、令牌到期时间、加入时间与冷却时间，**不含任何令牌**。
- 上游请求只发往 WorkBuddy 自己的计费网关（国内版 `www.codebuddy.cn`，国际版 `www.workbuddy.ai` 或 `www.codebuddy.ai`），
  按账号凭据里的域名自动选择。

## 和原插件的差别（本版范围）

- **已移植**：账号发现与持久池、模型提供方（`providers` + `model-adapter`，池账号供模型选择器与请求）、
  真实 429 冷却与失败切换、四种分配方式、池健康/诊断/同步/清冷却、签到与积分；
  24 个登录通道的名册与登录指引、77 家聚合厂商的 key 池（`~/.xdpool/aggregate.json`，0600）、
  本地用量账本（`~/.xdpool/ledger.jsonl`）、本地 OpenAI 兼容网关（`/v1/models`、`/v1/chat/completions`，
  池模型与 `<厂商>/<模型>` 聚合转发）。
- **未移植**（本版明确不声称）：原插件的设置面板与七页客户端 bundle（账号池、通道、
  额度中心、账本、路由、网关、融合页）。AGH 的 `slots` / `projections` 只提供工具卡、
  侧栏动作与状态行等挂点，没有等价的整页表单宿主；本版没有伪造这些界面。
- **自动化范围**：通道登录只给出该厂商的真实登录地址与下一步，不代替你在厂商页面扫码；
  原插件内嵌的浏览器登录流程图（browser-login / manual-callback）没有移植。
- **已知能力差异**：模型适配器只声明文本输入（`imageInput: false`）且未透传工具调用
  （`tools: false`）；WorkBuddy 原生支持这两项，后续需要在适配器里补齐工具调用事件后再打开。

## 已知限制

- **WorkBuddy 主账号的登录仍走桌面 App**：token 由 App 的腾讯 SSO 铸造并和设备绑定，插件不会代你登录。
- **依赖 WorkBuddy 客户端接口**（不是官方开放 API），App 更新后可能需要跟着调整。
- **国际版没有积分活动**：上游对国际版不提供签到，`当前无签到活动` 是正常回答，不是故障。
- **网络失败与账号失效分开报**：连不上网关时写「网络不可达」，不会让你误删账号。
- **模型请求失败时按 429 / 401 / 其它错误分别处理**：429 冷却并换号，401/403 提示重新登录并换号，其它错误带上游原文返回。

## 许可证

MIT，见 [LICENSE](./LICENSE)。原项目作者 XDTrees。

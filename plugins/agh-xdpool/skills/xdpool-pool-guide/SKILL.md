---
name: xdpool-pool-guide
description: Run the WorkBuddy multi-account quota pool from AGH — discover accounts, read pool health, clear 429 cooldowns, check in and read credits.
---

# XD Pool 账号池操作手册

本插件把**本机 WorkBuddy 桌面 App 里登录过的每个账号**记成一个池，并把这个池注册成 AGH 的模型提供方；池里按顺序做失败切换：
一个号被限流（429）就冷却，请求落到下一个健康的号；冷却结束自动回到队列。凭据始终来自
桌面 App 自己的登录文件，插件从不替你登录、也不保存令牌。

## 什么时候用哪个工具

| 想知道什么 | 用哪个工具 | 联网 |
| --- | --- | --- |
| 池里几个号、几个在冷却、下一个轮到谁 | `xdpool_status` | 否 |
| 每个号的名字、地区、令牌到期、冷却剩余 | `xdpool_accounts` | 否 |
| 为什么某个号没被发现 / 文件读不出来 | `xdpool_doctor` | 否 |
| 改分配方式 / 冷却时长 | `xdpool_settings` | 否 |
| 把当前发现的号写进池（冷却与顺序跨重启保留） | `xdpool_sync_pool` | 否 |
| 某个号误判限流了，立刻恢复 | `xdpool_reset_cooldowns` | 否 |
| 今天签到了没、连登几天 | `xdpool_checkin_status` | 是 |
| 领今天的签到奖励 | `xdpool_checkin` | 是 |

## 加号的唯一方式

在 WorkBuddy 桌面 App 里换登一次。桌面 App 同一时间只保留当前登录账号的凭据，所以插件
在每次扫描时把**当前**文件吸收进池：换着登几个号，就有几个号。登录后依次运行
`xdpool_sync_pool`（持久保存）和 `xdpool_status`（确认）。

如果桌面 App 装在非默认位置，设置环境变量 `WORKBUDDY_AUTH_FILE` 指向那个 `auth` 文件或
它所在目录，再运行 `xdpool_doctor` 确认目录被扫描到。

## 读结果时注意

- **冷却不是故障**：`冷却中 · 剩余 N 秒` 表示这个号刚被上游限流，等它结束即可，不要反复清除。
  模型请求收到 429 时会自动写入冷却并换下一个号，不需要手工干预。
- **令牌过期要回桌面 App 重新登录**：插件不会用刷新令牌以外的办法续期，也从不代替你登录。
- **国际版账号可能没有签到**：上游对国际版不提供积分活动，`当前无签到活动` 是正常回答。
- **网络失败会写清是网络问题**：不要把它当成账号坏了，也不要据此删号。

## 不要做的事

- 不要把令牌、`accounts.json` 内容贴进对话；工具输出里本来就没有令牌字段。
- 不要手工编辑 `~/.xdpool/accounts.json`：写坏的池会被按空池处理（`xdpool_doctor` 会报出来）。
- 不要为了「让某个号先跑」而反复清除冷却：真正限流的号立刻再请求只会再被拒一次。

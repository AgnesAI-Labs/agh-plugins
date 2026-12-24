---
name: notify-me
description: Configure and verify desktop and push notifications for AGH turns and approvals.
---

# 提醒配置（notify-me）

插件在两个时机提醒：一轮结束（`turn_end` 钩子）和请求审批（`approval_request` 钩子）。提醒先走系统自带通知通道，配置了推送网关时再同时转发一份。

## 通道

| 平台 | 通道 | 依赖 |
| --- | --- | --- |
| macOS | 通知中心（`osascript display notification`） | 系统自带 |
| Windows | Toast（PowerShell + `Windows.UI.Notifications`，AUMID `AGH.NotifyMe`） | 系统自带 PowerShell |
| Linux | `notify-send` | 需安装 libnotify |

`notify_me_status` 的 `channel` / `available` / `reason` 三行说明当前机器实际能不能发。没有通道时工具仍可调用，返回可读原因，不会抛出异常。

## 设置文件

默认路径 `$AGH_HOME/agh-notify-me/settings.json`（未设置 `AGH_HOME` 时用 `~/.agh`），权限 0600，写入为“临时文件 + 原子 rename”。字段：

- `enabled`：钩子提醒总开关。
- `turnEnd` / `approval`：两个时机各自的开关。
- `throttleMs`：同一会话两条钩子提醒的最小间隔，默认 15000；`0` 表示不限。
- `titlePrefix`：钩子提醒标题前缀，默认 `AGH`。
- `historyLimit`：投递日志条数，默认 50。
- `sound` / `urgency`：本地通知的默认声音与紧急度（`low` / `normal` / `critical`）。
- `relay.target`：网关 URL，只接受绝对 http(s) 地址。
- `relay.credentialsFile`：凭据文件路径。
- `relay.headers`：每次请求附带的额外请求头。
- `relay.bodyTemplate`：自定义 JSON 模板。
- `relay.timeoutMs`：网关超时，默认 10000。

用 `notify_me_configure` 修改，它只合并传入字段并回写整份文件。

## 网关与凭据

默认请求体是 Apprise 的 `notify` 形状：

```json
{ "title": "AGH turn finished", "body": "…", "type": "info" }
```

网关要别的字段时给 `relay.bodyTemplate` 一个 JSON 模板，可用占位符 `{{title}}` `{{body}}` `{{text}}` `{{event}}` `{{time}}` `{{session}}` `{{source}}` `{{version}}`。模板必须渲染成 JSON 对象；非法模板在写入设置时就被拒绝，不会留到发提醒时才失败。

凭据文件是独立 JSON，不要把密钥写进设置或回复里：

```json
{ "user": "apprise", "password": "…" }
```

或 `{ "authorization": "Bearer …" }`。401 / 403 时会重读一次凭据文件再重试一次，这覆盖了“密码已轮换”的常见情况。用 `notify_me_relay_probe` 判断是网络不通还是凭据被拒。

## 验证顺序

1. `notify_me_status` —— 看通道是否可用、设置路径与最近投递。
2. `notify_me_send`（`channel: "local"`）—— 只验系统通知。
3. `notify_me_configure` 写入 `relayTarget`，再 `notify_me_relay_probe` —— 只验网关。
4. `notify_me_history` —— 看每次投递各通道的真实结果。

## 边界

- 提醒不会阻塞对话：钩子失败只写一条日志。
- 同一会话的连发由 `throttleMs` 抑制，手动 `notify_me_send` 不受限。
- 上游的窗口聚焦点击、页面在线租约与 toast 内审批按钮依赖宿主界面，本插件不提供。

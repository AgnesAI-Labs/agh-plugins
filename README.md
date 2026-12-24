# AGH Notify Me

一轮结束或需要审批时发系统通知，配置了网关时同时转发到外部推送通道。上游 1.28.17 是浏览器插件（页面自己弹 `Notification`，宿主另外提供窗口聚焦路由与转发路由），AGH 宿主没有插件自有的 Web 路由与页面注入点，因此本包保留能跨过宿主边界的部分：系统通知通道、网关转发、节流与投递记录。

## 能力

| 表面 | 内容 |
| --- | --- |
| tools | `notify_me_status`、`notify_me_send`、`notify_me_relay_probe`、`notify_me_configure`、`notify_me_history` |
| hooks | `turn_end`、`approval_request`（按会话节流，永不抛出） |
| skills | `notify-me` |

## 通道

- macOS：`osascript -e 'display notification …'`，走通知中心。
- Windows：PowerShell 调 `Windows.UI.Notifications`，AUMID `AGH.NotifyMe`。标题与正文作为脚本参数传入，不拼进脚本源码。
- Linux：`notify-send`（需安装 libnotify）。

三条通道都返回 `{ ok, channel, detail }`，缺依赖时把原因写成文字，不抛异常。

## 设置

`$AGH_HOME/agh-notify-me/settings.json`，权限 0600，原子写入。字段见随包技能 `notify-me`。`notify_me_configure` 合并传入字段。

## 网关

默认请求体为 Apprise 的 `{ title, body, type }`；`relay.bodyTemplate` 可换成自定义 JSON 模板（占位符 `{{title}}` `{{body}}` `{{text}}` `{{event}}` `{{time}}` `{{session}}` `{{source}}` `{{version}}`）。凭据放在单独的 JSON 文件（`user`/`password` 或 `authorization`），401/403 时重读一次并重试一次。

## 与上游的差异

- 上游的“点通知把窗口提到前台”：依赖宿主窗口与自定义深链，AGH 无对应表面，不提供。
- 上游的页面在线租约、页面语言同步与“页面已提醒则宿主让位”去重：页面侧不存在，改为按会话的时间节流。
- 上游 toast 里的审批按钮：HTML 通知不承载按钮，改为只提醒、审批仍在会话里完成。
- 上游经宿主 Web 路由转发（解决浏览器 CORS 与凭据落地问题）：插件进程自己发请求，CORS 不再适用，凭据不进页面，安全性更强。

## 许可

MIT，见 `LICENSE`。

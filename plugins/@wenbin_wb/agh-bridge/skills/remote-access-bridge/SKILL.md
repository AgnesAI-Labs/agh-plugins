---
name: remote-access-bridge
description: 用 AGH 远程连接插件把本机工作区开放给手机或公网：起代理、开隧道、接 IM 机器人，并逐步验证真的能连上。
---

# 远程连接：从本机到手机/公网

本技能覆盖「人不在电脑前，也要继续用这台机器上的工作区」的完整链路。三层可以单独用，也可以串起来。

## 0. 先确认源站

代理需要一个真实的源站地址（宿主工作区 HTTP 端口，常见 `http://127.0.0.1:3081`）。不确定时先看宿主启动日志里的监听端口；不要凭猜测填写，也不要把代理指向另一个代理。

需要改动前先看现状：`bridge_status` 会告诉你代理/隧道/网关各自是否在跑。

## 1. 起前置代理（必做）

```
bridge_proxy_start { upstream: "http://127.0.0.1:3081", port: 3082, bindAll: true, token: "<至少8位随机串>" }
```

- 只要 `bindAll: true`，就必须给 `token` 或 `password`，否则局域网内任何人都能进工作区。
- 返回里会列出本机每个网卡的手机访问地址；`bridge_lan_addresses` 可随时复算排序。
- 代理自带 SSE 空闲保活（默认 15s），手机锁屏后长连接不会立刻被中间层掐断。
- 移动端页面会注入 viewport 与移动样式；桌面端不显示底部横幅。不需要时传 `mobile: false`，HTML 会原样透传。
- 代理不可逆改不了宿主：host 的 loopback 凭据 cookie 只透传，不做重签。遇到 401 先确认宿主自身凭据，不要指望插件伪造。

验证：在手机浏览器打开返回的 `http://<局域网IP>:3082/`，应出现鉴权页；输入 token 后进入工作区。打不开时用 `bridge_path_check` 校验具体资源路径，或确认手机与电脑在同一网段（访客 Wi-Fi 常做客户端隔离）。

## 2. 需要公网时再开隧道

```
bridge_tunnel_start { origin: "http://127.0.0.1:3082", mode: "quick" }
bridge_status
```

- `quick` 模式从 cloudflared 输出里解析 `https://*.trycloudflare.com`，进程重启会换域名。
- 固定域名用 `mode: "token"` 并传隧道 token。
- 只有明确探测通过的参数才写进 `supported`；未声明的 `protocol`/`edgeIpVersion`/`region` 一律不下发，因为 cloudflared 对未知参数是致命错误。可用 `bridge_cloudflared_args` 先看会下发什么。
- 找不到 cloudflared 时插件不会自行下载执行远程二进制：装上并放进 PATH，或用 `AGH_BRIDGE_CLOUDFLARED` 指向它。
- 异常退出会按 1s/2s/4s… 退避重启，上限 5 次；`bridge_status` 的 `lastError` 给出最后一次退出码。

验证：手机流量（关 Wi-Fi）打开隧道地址 + `/__bridge/health`，应返回 `ok: true`；再打开根路径确认鉴权生效。

## 3. IM 机器人（可选）

```
bridge_gateway_start { port: 3083, forwardUrl: "http://127.0.0.1:3081/<你的回调路径>", forwardToken: "<回调令牌>", botToken: "<Telegram Bot token>" }
```

- 网关默认只绑 `127.0.0.1`。需要公网/隧道回调时显式传 `bindAll: true`，并先把平台的验签凭据填好。
- Telegram 走 Bot API 长轮询，无需公网入口，最适合先打通。
- 飞书填事件订阅地址 `https://<公网域名>/webhook/feishu`，必须传 `feishuVerificationToken`（未配置时该路径一律 401，不放行匿名事件）；`url_verification` 会在 token 校验通过后回显 `challenge`。配了 `feishuEncryptKey` 时额外校验 `X-Lark-Signature`；加密模式不支持，会返回可读错误而不是静默丢消息。
- 微信/企业微信填 `/webhook/wechat`：先校验 `sha1(sort(token,timestamp,nonce))`，后台「服务器配置」的 GET 校验会把 `echostr` 原样回显，签名不对返回 403；安全模式（AES）会返回可读的 unsupported 文本。
- QQ 填 `/webhook/qq`：`qqSecretHex` 既可以是 32 字节 Secret 种子，也可以是完整 PKCS8 DER 十六进制；op=13 用它签名握手，op=0 事件必须带合法的 `X-Signature-Ed25519` + `X-Signature-Timestamp` 才会转发，否则 401。
- 没配 `forwardUrl` 时消息会被接收但无法投递，`bridge_status` 会记录该错误——看到它就先补回调地址。
- 公网暴露前自查：`bridge_status` 中网关应为 `running`，且对应平台的 token 已配置；任何 401 都是拒绝生效，不是环境问题。

验证：给机器人发一条消息，确认工作区收到；再检查 `bridge_status` 的 `received`/`forwarded` 计数是否同步增长。

## 收尾

公网用完后 `bridge_tunnel_stop` + `bridge_proxy_stop`，不要让带鉴权的入口长期挂着。凭据只经工具参数传入，不要写进仓库、脚本或截图。

# AGH 远程连接（agh-bridge）

从手机、平板或公网继续用这台机器上的 AGH 工作区。提供三层可独立使用的真实能力，而不是配置建议：

1. **前置反向代理**：带 token/密码鉴权、SSE 空闲保活、移动端页面注入、WebSocket 直通。
2. **Cloudflare 隧道**：定位 `cloudflared`，启动临时（`trycloudflare.com`）或 token 固定域名隧道，异常退出按退避自动重启。
3. **IM 网关**：Telegram 长轮询，飞书 / 微信 / QQ webhook（微信 `echostr` 回显、飞书 Verification Token、QQ Ed25519 事件验签 `X-Signature-Ed25519`），消息转发到工作区回调地址。默认只绑 `127.0.0.1`，需显式 `bindAll` 才对外监听。

## 工具

| 工具 | 只读 | 作用 |
| --- | --- | --- |
| `bridge_status` | 是 | 代理 / 隧道 / 网关运行状态与最近错误 |
| `bridge_proxy_plan` | 是 | 校验代理参数并给出手机访问地址，不启动服务 |
| `bridge_cloudflared_args` | 是 | 只对显式 `supported` 的能力生成 cloudflared 参数 |
| `bridge_lan_addresses` | 是 | 列出可用的局域网 IPv4，按私有网段排序 |
| `bridge_url_normalize` | 是 | 规范化隧道/自定义域名地址，识别临时隧道 |
| `bridge_path_check` | 是 | 校验请求路径是否越出根前缀 |
| `bridge_proxy_start` / `bridge_proxy_stop` | 否 | 起停前置代理 |
| `bridge_tunnel_start` / `bridge_tunnel_stop` | 否 | 起停并监督 cloudflared |
| `bridge_gateway_start` / `bridge_gateway_stop` | 否 | 起停 IM 回调网关 |

`services` 暴露 `agh.bridge.status` 查询；`status.line` 槽位显示当前入口地址。

## 快速开始

```
bridge_proxy_start { "upstream": "http://127.0.0.1:3081", "port": 3082, "bindAll": true, "token": "<至少8位>" }
bridge_status
```

拿到返回里的局域网地址后用手机打开，先看到鉴权页，再进入工作区。需要公网时：

```
bridge_tunnel_start { "origin": "http://127.0.0.1:3082", "mode": "quick" }
bridge_status
```

## 设计边界

- **upstream 必须显式给出**：上游插件跑在宿主进程内，能直接读宿主 webServer 端口；社区插件拿不到该私有句柄，因此源站由调用方指定。
- **cookie 只透传**：宿主 loopback 凭据的签发与重签属于宿主账本，本插件不伪造，也不会把代理会话票据转发给源站。
- **不自动下载二进制**：`cloudflared` 需由用户安装（PATH 或 `AGH_BRIDGE_CLOUDFLARED`）。执行远程下载并运行的二进制不在插件权限内。
- **可选参数需先探测**：`--protocol` / `--edge-ip-version` / `--region` 只在 `supported` 中声明后下发，因为 cloudflared 对未知参数是致命错误。
- **凭据不落盘**：token、密码、Bot token、QQ 私钥只存在于进程内存与调用参数中。
- **回调默认拒绝**：网关默认只绑 `127.0.0.1`；飞书未配 `feishuVerificationToken`、QQ 未配 `qqSecretHex`、微信未配 `wechatToken` 时，对应路径直接拒绝（401/403）而不是转发匿名消息。飞书配了 `feishuEncryptKey` 后还会校验 `X-Lark-Signature`。
- **移动端注入可关**：`bridge_proxy_start { mobile: false }` 时 HTML 原样透传，不注入 viewport/样式/横幅。
- **停止不会卡住**：`bridge_proxy_stop` 先强断 SSE/保活连接再关闭监听，3 秒兜底返回，不会因长连接挂死。

## 许可证

MIT，见 [LICENSE](LICENSE)。

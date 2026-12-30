---
name: remote-p2p-pairing
description: Pair two devices by one shared 32-byte key, open an authenticated WebRTC data channel, exchange ordered text or binary messages, and diagnose pairing failures. Use when two hosts that share an existing trust channel must talk directly without deploying a relay server.
---

# Remote P2P 配对

两端各调用一次 `p2p_connect`，传入**同一把配对密钥**和**同一信令服务**。SDK 负责配对、双向认证和消息分片；认证完成后信令连接关闭，消息在设备之间直接传输。

## 何时使用

- 两台设备已有可信渠道可以安全地交换一把密钥，但不想再部署服务端做消息中转。
- 需要在两台设备间传递有序的文本或二进制数据，单条最多 4 MiB。
- Node.js 双端在同一局域网内，希望完全不依赖信令服务器、STUN 或 TURN，可用 `mode: "lan"`。

不需要使用的场景：单向推送、需要离线补发的消息队列、需要中继穿透严格防火墙的跨网连接（本 SDK 不使用 TURN，只支持直连）。

## 前提

1. 宿主必须有 WebRTC 实现：浏览器/Electron 渲染进程自带全局 `RTCPeerConnection`；Node.js 需要外部提供。
2. 宿主可导出 `AGH_P2P_RTC_FACTORY=<模块路径>`，该模块导出 `createRtcFactory()`，返回 `{ create({ iceServers }) }` 形式的工厂，其返回值实现 `createDataChannel`、`createOffer`、`createAnswer`、`setLocalDescription`、`setRemoteDescription`、`addIceCandidate`、`getStats`、`close` 及对应的 `on*` 回调字段。
3. 没有可用后端时，`p2p_connect` 会返回配置指引，不会假装已连接。

## 步骤

1. **生成密钥。** 在任一端调用 `p2p_pair_key_generate`，得到无填充 Base64URL 的 43 字符密钥。每对设备只生成一把。把密钥放进源码、URL 或日志都是错误的。
2. **交给另一端。** 通过应用已有的可信渠道分发；不要通过待建立的这条通道本身分发。
3. **校验密钥（可选）。** `p2p_pair_key_check` 只做本地校验：格式、明显弱模式，并给出派生的房间标识。两端密钥不同会一直等到 `P2P_TIMEOUT`。
4. **检查信令地址。** 省略 `host` 时使用默认共享服务；自托管时先跑 `p2p_signal_host_check`，确认 `wss://`（仅回环允许明文 `ws://`）、路径为空或 `/ws/v1/p2p`、且不带查询参数。
5. **连接。** 两端各调用一次 `p2p_connect`。返回会话标识后即可用 `p2p_send` 发送、用 `p2p_session_read` 取回对端已送达的消息。
6. **收尾。** 结束时调用 `p2p_close` 释放数据通道与对等连接资源。

## 参数要点

- `timeoutMs`：默认 60000 毫秒；设为 `0` 持续等待对端上线，此时进程会一直挂着，交互式调用不要这样设。
- `timeoutMs` 匹配成功后包含前面的等待时间，最多再等 60 秒完成协商与认证。
- 连接建立后没有 60 秒限制。认证失败、协议错误或匹配后断线时不会自动重连，重新调用 `p2p_connect` 即可。
- 会话只存在于当前进程内，宿主重启后需要重新配对。
- 对端可能在 `p2p_connect` 返回前就发出消息，此时消息会先进入本地缓冲，随后用 `p2p_session_read` 取回。缓冲区有界，超出上限的旧消息计入 `droppedMessages`。

## 局域网模式

`mode: "lan"` 只支持 Node.js 双端。要求双方有可互访的 RFC1918 私网 IPv4 地址，并允许 UDP 组播 239.255.42.99:45872（TTL 1）。访客网络隔离、VPN 或组播过滤会导致超时。此模式不能指定 `host`，也不需要信令服务器、STUN 或 TURN，超时不会回退到共享服务。

## 排错

| 现象或错误码 | 先检查什么 |
| --- | --- |
| 一直等待或 `P2P_TIMEOUT` | 两端是否使用同一把密钥和同一信令服务；网络是否允许 WebRTC 直连 |
| `RTC_UNAVAILABLE` | 宿主的 WebRTC 后端：全局 `RTCPeerConnection`、`AGH_P2P_RTC_FACTORY`，或独立 Node 进程中的原生后端 |
| `P2P_SIGNAL_FAILED` | 地址、TLS 证书、浏览器 Origin 和反向代理的 WebSocket 配置 |
| `P2P_SIGNAL_CLOSED` | 服务端等待期限、连接限制和同一密钥的并发使用情况 |
| `P2P_INVALID_SIGNAL` | 自托管信令服务的协议实现，以及是否下发了不受支持的 TURN 配置 |
| `RTC_ABORTED` | 调用方取消了连接请求 |

参数校验和认证错误可能没有错误码。需要确认送达时，请由接收方发回业务回执，不要在结果未知时直接重发。

## 安全边界

- 信令服务器能看到配对标识、SDP 和 ICE 候选，收不到原始密钥。
- 局域网模式用密钥派生 AES-256-GCM 加密发现消息，但局域网内仍可观察到组播流量和源地址。
- 明显弱的密钥在联网前就会被拒绝。

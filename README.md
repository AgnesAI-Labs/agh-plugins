# Remote P2P

上游 `ds-harness-remote-p2p` 的 AGH 社区插件移植：有序 WebRTC 数据通道、可插拔信令、有界分片与 ICE 路径诊断。

- 包名沿用上游 `ds-harness-remote-p2p`，版本 `0.6.13`，许可证 MIT。
- `vendor/` 是上游 `src/*.ts` 逐文件编译产物，行为保持一致：数据通道传输、4 MiB 分片编解码、配对密钥派生与双向认证、服务端信令重试、Node 局域网发现、ICE 摘要与直连竞争。
- `index.mjs` 只增加 AGH 工具与会话登记，不改动传输语义。

## 工具

| 工具 | 作用 | 只读 | 联网 |
| --- | --- | --- | --- |
| `p2p_pair_key_generate` | 生成 32 字节配对密钥（无填充 Base64URL） | 是 | 否 |
| `p2p_pair_key_check` | 本地校验密钥格式与弱模式，给出派生房间标识 | 是 | 否 |
| `p2p_signal_host_check` | 按上游规则检查信令地址，返回每行接受原因 | 是 | 否 |
| `p2p_ice_candidate_inspect` | 汇总 ICE candidate 类型、地址族与作用域 | 是 | 否 |
| `p2p_connect` | 配对、协商、双向认证并保留会话 | 否 | 是 |
| `p2p_send` | 通过会话发送一条文本 | 否 | 是 |
| `p2p_session_read` | 取回对端已送达的缓冲消息 | 否 | 否 |
| `p2p_session_status` | 读取模式、字节计数与缓冲统计 | 是 | 否 |
| `p2p_close` | 关闭会话并释放资源 | 否 | 是 |

配套技能 `remote-p2p-pairing` 提供完整配对流程、局域网模式说明与排错表。

## WebRTC 后端

上游在 Node.js 中同样不内置 WebRTC：它要求调用方传入 `factory`、在浏览器运行，或安装原生后端。本插件按同一契约处理：

1. 宿主存在全局 `RTCPeerConnection` 时直接使用；
2. 否则读取环境变量 `AGH_P2P_RTC_FACTORY=<模块路径>`，该模块导出 `createRtcFactory()`，返回 `{ create({ iceServers }) { ... } }`；
3. 两者都没有时 `p2p_connect` 返回配置指引与 `RTC_UNAVAILABLE` 说明，不伪造会话。

## 会话生命周期

会话保存在当前进程内，`p2p_connect` 返回 `sessionId`。宿主重启后会话消失，需要重新配对。对端在连接返回前发来的消息会先进入有界缓冲区（每会话 64 条 / 1 MiB），用 `p2p_session_read` 取回，被丢弃的数量在 `droppedMessages` 中报告。

## 离线自检

四个只读工具均可离线运行，不访问网络：

```sh
node -e "import('./index.mjs').then(async m => { const tools=[]; await m.main({ tools:{register:t=>tools.push(t)}, skills:{register(){}} }); console.log(tools.map(t=>t.name).join('\n')) })"
```

## 许可证

MIT，随包附 `LICENSE`（上游版权声明保留）。

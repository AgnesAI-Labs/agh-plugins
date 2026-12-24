# managed-agents（AGH 社区插件）

把 [managed-agents](https://github.com/sandbaseai/sandbase-harness)（SandBase
Harness）自托管运行时的 MCP 桥接入 AGH。

## 这个插件做什么

- `mcp.json` 声明上游随包发布的 stdio MCP 桥镜像
  `ghcr.io/sandbaseai/sandbase-harness-mcp:0.3.8`，把 AGH 连接到**你自己启动的**
  运行时（`MANAGED_AGENTS_URL`，可选 `MANAGED_AGENTS_API_KEY`）。
- 注册一个只读工具 `managed_agents_bridge_status`，检查地址格式与启动前提，
  并在缺失时给出可复制的修复步骤。

插件不托管运行时、不内置密钥、不探测网络：运行时地址不可达时的错误由桥的
MCP 调用返回给用户。

## 安装

```bash
agh plugins add ./managed-agents-0.3.8.tgz
```

然后在 AGH 的 Connections（MCP）中填写运行时地址并启用连接。完整说明见
[SETUP.md](./SETUP.md)。

## 连接启用后提供的工具

`list_agents`、`create_session`、`run_session`、`get_session`、
`list_artifacts`、`stop_session` —— 全部来自上游 MCP 桥，本插件不复制实现。

## 许可

Apache-2.0，与上游包一致。见 [LICENSE](./LICENSE)。

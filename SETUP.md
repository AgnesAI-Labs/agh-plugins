# managed-agents 接入配置

本插件通过 `mcp.json` 把 **managed-agents（SandBase Harness）** 自托管运行时的
MCP 桥声明为 AGH 连接。桥是一个 stdio MCP 服务，本身不托管运行时、不存凭据，
只把请求转发给使用者自己启动的运行时地址。

## 1. 要填的是什么

两件事：**运行时地址**，以及（仅当运行时要求鉴权时）**API Key**。

| 变量 | 含义 | 是否必填 |
| --- | --- | --- |
| `MANAGED_AGENTS_URL` | 已启动的 managed-agents 运行时 `/v1` API 地址，例如 `http://host.docker.internal:3000` | 必填 |
| `MANAGED_AGENTS_API_KEY` | 该运行时的访问密钥；只填占位符 `${MANAGED_AGENTS_API_KEY}`，**不要在插件里写真实密钥** | 运行时启用鉴权时必填 |

`mcp.json` 中已写好占位符：

```json
{
  "mcpServers": {
    "managed-agents": {
      "type": "stdio",
      "command": "docker",
      "args": [
        "run", "--rm", "-i",
        "--add-host=host.docker.internal:host-gateway",
        "-e", "MANAGED_AGENTS_URL",
        "-e", "MANAGED_AGENTS_API_KEY",
        "ghcr.io/sandbaseai/sandbase-harness-mcp:0.3.8"
      ],
      "env": {
        "MANAGED_AGENTS_URL": "${MANAGED_AGENTS_URL}",
        "MANAGED_AGENTS_API_KEY": "${MANAGED_AGENTS_API_KEY}"
      }
    }
  }
}
```

桥以容器方式运行，所以地址是**从容器内看**运行时的位置：运行时跑在宿主上时用
`host.docker.internal`（Linux 需要 `--add-host=host.docker.internal:host-gateway`，
`mcp.json` 已带）。运行时若也跑在容器里，请填容器网络内的服务名。

## 2. 在哪里改

1. **本包内的 `mcp.json`**：安装前的声明来源，随插件包发布。
2. **安装后**：在 AGH 的 **Connections（MCP）** 里编辑该连接，改 `command`、
   `args` 与 `env`；改完需要重新审查并启用，旧定义的启用状态不会顺延。
3. 环境变量的真实值放在运行 AGH 的宿主环境里（或连接自身的 `env` 中），
   不写进 `mcp.json`、不提交到仓库。

## 3. 运行时与密钥从哪来

- 运行时就是本项目的 `managed-agents` 包本身：按其仓库 README 的安装步骤在
  本机或容器里启动，监听端口默认 3000。
- API Key 由**你自己的运行时**签发或配置，本插件不提供注册入口、不内置任何密钥；
  上游文档中没有公开的托管注册服务，因此这里不给出虚假的申请地址。
- 桥镜像为上游发布的 `ghcr.io/sandbaseai/sandbase-harness-mcp:0.3.8`。

## 4. 启用后能做什么

连接启用后由桥提供六个工具：

| 工具 | 作用 |
| --- | --- |
| `list_agents` | 列出运行时里配置的代理 |
| `create_session` | 为某个代理创建会话 |
| `run_session` | 向会话发送消息并等待本轮结束 |
| `get_session` | 读取会话状态与用量 |
| `list_artifacts` | 列出会话产物 |
| `stop_session` | 中断当前轮次并保留沙箱 |

这些工具由 MCP 服务提供；插件本身只额外注册一个只读自检工具
`managed_agents_bridge_status`，用于确认地址格式与启动前提，它不发起网络请求。

## 5. 常见失败

- `MANAGED_AGENTS_URL 未设置` → 宿主环境里补上该变量，再重新启用连接。
- 容器内连不上 `127.0.0.1:3000` → 容器里的 127.0.0.1 是容器自己；改成
  `host.docker.internal` 或容器网络里的服务名。
- `docker: command not found` → 先安装并启动 Docker，桥以容器方式运行。
- 401/403 → 运行时启用了鉴权，补上 `MANAGED_AGENTS_API_KEY`。

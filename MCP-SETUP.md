# HackerOne MCP 配置说明

本插件随包携带上游内置的 HackerOne MCP 服务器（`mcps/hackerone/server.py`，附带 `h1_reference.py` 参考数据）。它默认**停用**，因为需要你自己的 HackerOne API 凭据；未配置凭据时启用只会让 MCP 启动失败。

## 1. 申请凭据

在 HackerOne 账户的 API 设置页创建 API Token（需要用户名 + Token 两项）。本插件不提供注册链接，请从你自己的 HackerOne 账户获取。

## 2. 填写位置

编辑本包根目录的 `mcp.json`：

- `mcpServers.hackerone.env.H1_API_TOKEN`：填你的 API Token，保持 `${H1_API_TOKEN}` 占位符形式时由宿主环境变量注入；
- `mcpServers.hackerone.env.H1_API_USERNAME`：填你的 HackerOne 用户名；
- `mcpServers.hackerone.disabled`：改为 `false` 即启用。

推荐做法：不要改包内文件，而是在宿主的 MCP 设置里为 `hackerone` 服务器配置环境变量 `H1_API_TOKEN` 与 `H1_API_USERNAME`，再启用该服务器。

## 3. 验证

启用后询问模型「列出我可见的 HackerOne 项目」：应返回程序列表。若返回认证错误，说明 Token 或用户名不正确；若返回连接错误，说明 `python3` 不在 PATH 或 `server.py` 路径不对——把 `args` 改成绝对路径即可。

## 4. 说明

该服务器只读取 HackerOne 公开 / 你账号可见的项目、范围与策略信息，不做任何提交动作。测试前请以项目 scope 为准，遵守平台规则。

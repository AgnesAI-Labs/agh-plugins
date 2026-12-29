# Next AI Draw.io 绘图接入（AGH 社区插件）

上游包 `@next-ai-drawio/mcp-server`（Apache-2.0）是一个独立的 MCP 服务：模型用 16 个工具
读写一张 draw.io 画布，用户同时在浏览器预览页里看、也能自己改，每次改动自动存版本，
Ctrl+Z 就能撤回模型刚做的改动。

本插件按 **mcp_bridge** 方式转换，只保留三件事：

1. `mcp.json`：原样声明上游 README 与 `server.json` 记录的 stdio 启动命令
   `npx -y @next-ai-drawio/mcp-server@0.4.17`，连接名 `drawio`。工具面由服务端在连接
   启用后按 `tools/list` 自己注册，本插件不复制、不伪造任何绘图工具。
2. `drawio_connection_status`（只读工具）：报告声明的启动命令、PATH 中的 `node` /
   `npx`、上游包能否从当前工作目录解析、`DRAWIO_*` 环境变量档位、预览端口范围、
   已保存图档目录，以及无图形界面时预览链接怎么用；缺失时给出可复制的修复步骤。
   不发起网络请求，不启动服务。
3. `drawio-diagram-workflow`（技能）：先 `start_session`、图标先查库、按 id 改图、
   导出选对格式、撤销用 `restore_version`、跨对话用 `list_saved_diagrams` 继续。

## 不需要配置的东西

- **没有 MCP URL**：上游是 stdio 服务，不是远程端点。
- **没有 API Key**：上游不提供托管账号，也不需要令牌；`mcp.json` 里不要写真实凭据。

## 安装

```bash
agh plugins add <本包>.tgz --yes
```

安装后在 AGH 的 Connections（MCP）里确认 `drawio` 连接已启用。首次连接时 `npx` 会联网
下载该版本及其依赖。详细配置、环境变量与远程预览说明见 `SETUP.md`。

## 用法

1. `start_session` → 返回预览 URL 与绘图指南（无图形界面时把 URL 交给用户）。
2. `create_new_diagram` 画整张图，或 `edit_diagram` 按 id 增删改。
3. `screenshot_diagram` / `get_selection` / `get_diagram` 自检与读回。
4. `export_diagram` 导出 `.drawio` / `.png` / `.svg` / `.drawio.svg`。
5. `restore_version` 撤销，`list_saved_diagrams` + `start_session(session_id)` 跨对话继续。

## 许可

上游与本插件均为 Apache-2.0，见 `LICENSE`。

# @next-ai-drawio/agh

Next AI Draw.io 的 AGH 社区插件：把上游的画布 MCP 服务声明为 AGH 的 `drawio` 连接，
让模型在 draw.io 上画图、逐次改图并留下可回滚的版本。

- 连接声明：包内 `mcp.json` 声明 stdio 服务 `npx -y @next-ai-drawio/mcp-server@latest`，
  无需凭据；由使用者在 AGH 的 MCP 管理里确认、信任并启用。
- 投影与界面：`canvas` 会话投影把成功的 `start_session` 结果折叠成每会话画布状态，
  `client/` 同时提供侧栏画布面板（`sidebar.action`）与工具结果卡片面板（`tool.card.inline`），两者都按上游规则解析预览地址；`drawio_canvas_status`（只读）报告连接声明、画布投影状态、
  启动命令、预期工具前缀、预览地址形态与启用/修复步骤，不启动进程也不发网络请求。
- 技能：`drawio-live-canvas` 给出绘图顺序（先 `start_session`、再 `get_diagram`、
  最后 `edit_diagram`）、截图自检、导出与版本回滚，以及回环预览地址的使用规则。

画布工具本身由 MCP 服务提供，启用后名为 `mcp__drawio__start_session`、
`mcp__drawio__edit_diagram`、`mcp__drawio__get_diagram`、`mcp__drawio__screenshot_diagram`、
`mcp__drawio__export_diagram`、`mcp__drawio__restore_version` 等；本插件不复制、不伪造
这些工具。

## 安装

1. 在 AGH 的设置 → 插件里安装并启用本包（会注入 `tools` 与 `skills`）。
2. 按 `SETUP.md` 把 `drawio` 连接信任并启用；这一步与插件安装分开，因为 MCP 定义由
   宿主统一管理。
3. 新建会话，先调用 `drawio_canvas_status` 自检，再调用 `mcp__drawio__start_session`。

## 与上游的差异

- 上游从 `start_session` 的返回文本里解析预览地址写入会话状态，并在客户端右侧边栏用
  iframe 标签页展示。这里对应地注册 `canvas` 会话投影（同样的回环主机 + `mcp=` 会话名
  匹配规则）并附带侧栏画布面板（`client/` 下的 client descriptor，槽位 `sidebar.action`，
  同样的 sandbox、`referrerPolicy`、按 `seq` 重新加载与回环校验）。投影若被宿主拒绝，
  `drawio_canvas_status` 会给出原始原因，面板同时保留「用浏览器打开 Browser URL」的退路。
- 上游的 stdio 服务由宿主补丁挂载；AGH 的 MCP 定义不随插件安装自动登记，所以声明放进
  `mcp.json` 并由使用者显式启用。
- 上游的 en/zh 文案只有在多语言宿主里才有意义，这里面板只保留中文提示。

## 许可

Apache-2.0，见 `LICENSE`。上游项目：Next AI Draw.io（DayuanJiang/next-ai-draw-io）。

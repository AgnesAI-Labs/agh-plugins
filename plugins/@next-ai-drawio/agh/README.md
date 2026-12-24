# @next-ai-drawio/agh

[Next AI Draw.io](https://github.com/DayuanJiang/next-ai-draw-io) 的 AGH 插件。它声明 [`@next-ai-drawio/mcp-server`](https://www.npmjs.com/package/@next-ai-drawio/mcp-server) MCP 服务，让助手在会话里画 draw.io 图；同时把上游的「实时画布」跟踪逻辑移植为 AGH 原生会话投影和一个只读工具。

## 安装

在 **设置 → 插件** 中安装本包并启用，然后在 **设置 → MCP** 里按 `SETUP.md` 的说明信任并启用导入的 `drawio` 服务。需要 Node.js 18 或以上；首次调用时 `npx` 会下载 MCP 服务。

## 使用

让助手画图，例如「读一下这个仓库并画出架构图」。MCP 服务会启动一个本机预览画布并返回形如 `http://localhost:6002/shell/?mcp=mcp-xxxx` 的地址；对话里会保留这个链接，可以直接打开预览、手工编辑，助手每次修改都会留下可回退的版本。

随时可以问「当前会话的画布地址是什么」，只读工具 `nextaidrawio_canvas` 会返回本会话记录的、经过校验的画布地址：

- 只接受 `localhost` / `127.0.0.1` / `[::1]` 的回环预览地址，远程地址不会被记录；
- 会话投影 `nextaidrawio.canvas` 暴露 `{ url, seq, reveal }`，其他消费者可以直接读取；
- 一轮对话结束时 `reveal` 归位为 `false`，地址本身保留，方便回头再打开。

工具名形如 `mcp__drawio__<tool>`：`start_session`、`create_new_diagram`、`edit_diagram`、`get_diagram`、`screenshot_diagram`、`export_diagram`、`restore_version` 等，完整列表见 [MCP 服务说明](https://github.com/DayuanJiang/next-ai-draw-io/tree/main/packages/mcp-server#readme)。

`screenshot_diagram` 需要预览已打开，并且需要支持图片输入的模型；纯文本模型会收到一段文字说明而不是截图。

## 与上游浏览器插件的差异

上游插件还注册一个侧边栏标签页来内嵌预览页。那个标签页依赖宿主专有的 Web 客户端接口，本包没有发布对应的 AGH 客户端面板，画布以「返回的预览链接 + 会话投影」的方式提供。`mcp.json` 已随包带上内嵌与超时设置，链接可以在支持内嵌预览的界面里直接使用。

## 设置

`mcp.json` 已经带上 `DRAWIO_ALLOW_EMBED=true`、`BROWSER=none` 与 `toolCallTimeoutMs=120000`。需要追加 `DRAWIO_LANG` 等变量时，在 **设置 → MCP** 的 `drawio` 服务配置里补充，并保留原有命令与环境变量。

## 移除

先在 **设置 → MCP** 中禁用并移除 `drawio`，再停用本插件。

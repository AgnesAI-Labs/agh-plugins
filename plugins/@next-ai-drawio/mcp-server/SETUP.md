# Next AI Draw.io 接入配置

本插件通过 `mcp.json` 把上游包 **`@next-ai-drawio/mcp-server`** 的 MCP 服务声明为
AGH 连接，连接名 `drawio`。该服务用 **stdio** 在本机运行，**没有要填的 URL，也没有要
申请的 API Key**；它自己会在 `127.0.0.1` 上起一个预览页，把 draw.io 画布给用户实时看。

## 1. 要填的是什么

`mcp.json` 已经写好上游 README 与 `server.json` 记录的启动命令，安装后一般不用改：

```json
{
  "mcpServers": {
    "drawio": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@next-ai-drawio/mcp-server@0.4.17"]
    }
  }
}
```

- **没有 MCP URL**：这是本机 stdio 服务，不是远程 HTTP 端点，不要填任何地址。
- **没有 API Key**：上游不提供托管账号，也不需要令牌；本文件里不要写任何真实凭据。
- **`command` / `args`**：保持 `npx` + `["-y", "@next-ai-drawio/mcp-server@0.4.17"]`。
  首次连接时 `npx` 会联网安装该版本及其依赖（`@modelcontextprotocol/sdk`、`linkedom`、
  `pako`、`saxes`、`zod`、`open`）。要跟随最新版可把版本号换成 `@latest`，但那样每次
  都可能装到新的行为。
- **已经全局装过**：`npm i -g @next-ai-drawio/mcp-server@0.4.17` 之后，也可以在
  AGH 的 Connections（MCP）里把启动命令改成该包自己的可执行入口 `next-ai-drawio-mcp`
  （包内 `bin` 指向 `dist/index.js`），效果相同且启动更快。
- **离线/内网**：包内置离线 draw.io 编辑器，绘图本身不需要外网；只有 `npx` 首次下载
  与 `DRAWIO_BASE_URL` 指向的自建 draw.io 需要网络。

## 2. 在哪里改

- 本包内的 `mcp.json`：安装前的声明来源，随插件包一起发布。
- 安装后：在 AGH 的 **Connections（MCP）** 里编辑 `drawio` 连接，改启动命令、参数或
  环境变量。改完需要重新审查并启用，旧定义的启用状态不会顺延。
- 容器或 CI：把下节的环境变量直接导出到启动 AGH 的环境里，不必改文件。

## 3. 环境变量（可选）

在 AGH 启动环境或该连接的 env 里设置，都会传给 MCP 服务进程：

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `PORT` | `6002` | 预览页端口；被占用时顺延，最多到 `6020` |
| `DRAWIO_DATA_DIR` | `~/.next-ai-drawio` | 已保存图档与 `instructions.md` 的目录；`off` 关闭自动保存 |
| `BROWSER` | 未设置 | `none` 表示不自动开浏览器，`start_session` 只返回预览链接 |
| `DRAWIO_AUTO_SCREENSHOT` | 未设置 | `true` 时每次 create/edit 结果附带截图（每次多 2–10 秒） |
| `DRAWIO_BASE_URL` | 内置 draw.io | 改用自建 draw.io，例如 `http://localhost:8080` |
| `DRAWIO_ALLOW_EMBED` | 未设置 | `true` 允许本机页面（`localhost`、`127.0.0.1`）内嵌预览 |
| `DRAWIO_PREVIEW_URL` | 未设置 | 私有 HTTPS 反代后的预览源，只接受规范 origin |
| `DRAWIO_PREVIEW_UI` | `shell` | `classic` 用旧预览页（没有变更描边、Ctrl+Z、`get_selection`） |
| `DRAWIO_LANG` | 未设置 | 固定编辑器与预览语言，如 `zh`、`en`、`ja` |
| `DRAWIO_UI` | 未设置 | 固定 draw.io 主题：`kennedy`、`atlas`、`dark`、`min`、`sketch`、`simple` |
| `DRAWIO_DARK` | `auto` | `1` 深色、`0` 浅色、`auto` 跟随系统 |
| `DEBUG` | 未设置 | `true` 把调试信息写到 stderr |

`PORT` 必须是纯数字；写错会让服务启动失败而不是回退到默认值。

## 4. 无图形界面（SSH、容器、CI）

没有 `DISPLAY` / `WAYLAND_DISPLAY`（且不在 WSL）时，服务不会声称打开了标签页。

- 把 `start_session` 返回的预览 URL 原样交给用户，在用户自己机器的浏览器里打开；
  但预览只监听 `127.0.0.1`，跨机器要自己做端口转发（例如 `ssh -L 6002:127.0.0.1:6002`）
  或按上游 README 配私有 HTTPS 反代，并设置 `DRAWIO_PREVIEW_URL`。
- 不想它尝试开浏览器就设 `BROWSER=none`。
- 截图与 PNG/SVG 导出依赖预览标签页真的在渲染；纯 headless 环境里这些调用容易超时，
  失败时服务会返回可读的错误，照实转达即可。

## 5. 安全提醒

预览页里带着一个 API token，**能访问该端口的人就能读改这张图**。默认只监听
`127.0.0.1`，不要把端口直接暴露到公网；需要远程访问时用带认证的私有反代，并限制来源。
`DRAWIO_PREVIEW_URL` 里的主机名不是身份认证。

## 6. 装完怎么用

1. 启用连接，确认 AGH 的工具列表里出现 `drawio` 服务端的工具（16 个：`start_session`、
   `create_new_diagram`、`edit_diagram`、`get_diagram`、`export_diagram` 等）。
2. 先调 `start_session`，拿到预览链接与绘图指南。
3. 想先确认环境（node/npx、上游包解析、端口、数据目录）时，调本插件的只读工具
   `drawio_connection_status`。
4. 具体绘图约定见随包技能 `drawio-diagram-workflow`。

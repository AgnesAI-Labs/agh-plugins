# Draw.io MCP 配置说明

本包在根目录附带 `mcp.json`，声明 Draw.io 的本地 stdio MCP 服务，安装插件时由 AGH 的 MCP 管理导入：

```json
{
  "mcpServers": {
    "drawio": {
      "command": "npx",
      "args": ["-y", "@next-ai-drawio/mcp-server@latest"],
      "toolCallTimeoutMs": 120000,
      "env": {
        "DRAWIO_ALLOW_EMBED": "true",
        "BROWSER": "none"
      }
    }
  }
}
```

三项设置随包安装，不需要用户再手工补齐：

| 设置 | 作用 |
| --- | --- |
| `DRAWIO_ALLOW_EMBED=true` | 允许预览页被内嵌在画布视图里显示 |
| `BROWSER=none` | 服务只返回画布链接，不另外打开独立浏览器标签页 |
| `toolCallTimeoutMs=120000` | `screenshot_diagram`、`export_diagram` 常超过默认 60 秒，放宽到 120 秒 |

## 需要做什么

1. 在 **设置 → 插件** 中安装并启用本包。
2. 打开 **设置 → MCP**，找到导入的 `drawio` 服务，确认命令与上面的环境变量。
3. 按界面给出的 revision 审核、信任并启用：

   ```sh
   agh mcp trust drawio --expected-revision <revision> --yes
   agh mcp enable drawio --expected-revision <revision> --yes
   ```

4. 启用后运行 `agh mcp tools drawio`，应能看到 `mcp__drawio__start_session` 等工具。

## 关于 URL 与密钥

该服务通过 `npx` 启动本地 stdio 进程，不需要填写 MCP URL 或 API Key，因此本包不包含 `${API_KEY}` 占位符。首次使用时 `npx` 会从 npm 下载 `@next-ai-drawio/mcp-server`。若所在网络无法访问 npm，请先自行配置 npm 镜像或在 MCP 设置中改用可用的本地命令。

## 可选设置

需要 `DRAWIO_LANG` 等其他环境变量时，在 **设置 → MCP** 的 `drawio` 服务配置里追加；追加时请保留上面的 `env` 三项与本包声明的命令，否则画布内嵌和超时行为会退回默认值。

## 移除

先禁用并移除 `drawio` MCP 服务，再停用并移除本插件。

# 接入说明：drawio MCP 连接

本插件把上游 Next AI Draw.io 的画布能力接到 AGH：用包内的 `mcp.json` 声明一个
**本地 stdio MCP 服务**，再由 AGH 的 MCP 管理把它注册、信任并启用。启用后模型得到
`mcp__drawio__*` 系列工具（开画布、读图、改图、截图、导出、回滚版本）。

## 一、要连的是什么

- 服务名：`drawio`（决定工具前缀 `mcp__drawio__`）
- 传输方式：stdio，本地进程，**不需要 API Key，也不需要 MCP URL**
- 启动命令：`npx -y @next-ai-drawio/mcp-server@latest`
- 工具超时：`toolCallTimeoutMs: 120000`（截图与导出可能超过默认 60 秒）
- 服务环境变量：`DRAWIO_ALLOW_EMBED=true`（允许页面被嵌入）、`BROWSER=none`
  （不另外弹浏览器标签页，改为把链接交给使用者）
- 前提：本机 Node.js 18 以上；首次运行需要能访问 npm 源，npx 会把上游服务下到本地缓存

## 二、在哪里改

1. **只改环境变量或参数**：编辑插件包内的 `mcp.json`，`mcpServers.drawio` 里
   `command`、`args`、`env` 都可以改。例如要固定语言，加
   `"DRAWIO_LANG": "zh"`；截图与导出较慢时，按上游说明调大超时（上游补丁里给的是
   120000 毫秒）。
2. **改用已在别处启动的服务**：把 `mcp.json` 里的条目换成对应的 `url` 与 `type`
   （`http` 或 `sse`），再重新启用连接。
3. **用命令行登记**：如果不想改文件，可在已经安装本插件的机器上执行

   ```sh
   agh mcp add drawio --name "Next AI Draw.io" --stdio npx --arg -y --arg @next-ai-drawio/mcp-server@latest
   agh mcp get drawio
   ```

   然后对 `mcp get` 返回的最新 revision 执行 `mcp trust` 与 `mcp enable`。

## 三、密钥放在哪里

本连接**没有密钥**。上游 MCP 服务是本地进程，不读令牌。如果日后换成需要认证的远程
部署，把令牌放进 AGH 的密钥引用（SecretRef）或设置页，不要写进 `mcp.json`、插件说明
或对话里。

## 四、启用与自检

1. 在 AGH 设置 → MCP 里确认 `drawio` 定义，选择信任并启用；提交在回合边界生效，
   之后新建的会话才会出现工具。
2. 新建会话，先调用 `drawio_canvas_status` 看声明与启用步骤；它不会启动进程，也不发
   网络请求。
3. 再调用 `mcp__drawio__start_session`。返回里的 `Browser URL` 形如
   `http://localhost:<端口>/shell/?mcp=mcp-<会话>`。

## 五、关于边栏画布

画布面板在 `client/agnes.client.json` 里声明了两个槽位：`sidebar.action`（侧栏画布）与
`tool.card.inline`（工具结果卡片）。两者都用 `client/parse.js` 解析 `start_session` 的返回文本，
规则与上游一致：只认回环主机（localhost、127.0.0.1、[::1]），且 `mcp=` 上的会话名要与
Session ID 相同；命中后用 iframe 打开，带与上游相同的 sandbox、`referrerPolicy: no-referrer`，
并按结果文本的散列值重新加载。服务端 `canvas` 投影是附加来源：宿主授予时提供
`{ url, seq, reveal }`，被拒绝时面板回落到上面的解析路径。两条路都不通时（例如地址不是回环
地址），把 `start_session` 返回的 `Browser URL` 原样在运行该服务的同一台电脑的浏览器里打开。

## 六、常见问题

- 工具不出现：连接还没启用，或当前会话是在启用前建立的新会话，请换一个新会话。
- 链接打不开：MCP 服务重启过，旧会话失效；再调一次 `start_session`。
- 首次调用很慢：正在下载上游服务，保持网络可用后重试。
- 截图没有图片：当前模型不接受图片输入，改用 `get_diagram` 读结构自检。

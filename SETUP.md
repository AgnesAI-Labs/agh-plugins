# Computer Use Win 接入（AGH MCP 桥接）安装说明

本插件把 **Computer Use Win** 的 Windows 桌面与浏览器操控能力接入 AGH。上游是一个**本地 stdio MCP 服务**：以 npm 包分发，命令行入口为 `wcu-mcp`（对应包内 `mcp/server.mjs`），服务端注册 26 个以 `windows_computer_use_` 为前缀的工具：

- 观察：`windows_computer_use_health`、`windows_computer_use_snapshot`、`windows_computer_use_accessibility_tree`、`windows_computer_use_list_windows`、`windows_computer_use_find`、`windows_computer_use_element_info`、`windows_computer_use_ocr`、`windows_computer_use_screenshot`、`windows_computer_use_wait`、`windows_computer_use_wait_for`
- 输入与窗口：`windows_computer_use_click`、`windows_computer_use_double_click`、`windows_computer_use_move`、`windows_computer_use_drag`、`windows_computer_use_scroll`、`windows_computer_use_type_text`、`windows_computer_use_keypress`、`windows_computer_use_focus`、`windows_computer_use_invoke`、`windows_computer_use_set_value`、`windows_computer_use_activate_window`、`windows_computer_use_close_window`、`windows_computer_use_move_window`、`windows_computer_use_launch_app`
- 批量与管理：`windows_computer_use_batch`（一次下发 1–20 个已规划动作）、`windows_computer_use_tools`（工具发现与管理入口）

底层由 Windows UIA、WinRT OCR 与 PowerShell 后端执行。本插件**不包含**这些服务端工具的实现，也不复制它们：插件只做两件事——在 `mcp.json` 里声明该 stdio 连接，并提供一个只读自检工具 `computer_use_win_bridge_status`。

上游发布页与安装说明：

- npm 包页：https://www.npmjs.com/package/dsh-computer-use-win
- 仓库：https://github.com/Yu-tao-Li/dsh-computer-use-win

## 1. 前置条件

| 项目 | 要求 |
|---|---|
| 操作系统 | **Windows 10/11**（桌面 UIA、截图、OCR、键鼠注入均依赖 Windows 后端；Linux / macOS 上连接会失败） |
| Node.js | **22 或更高**（上游服务端 `engines.node` 为 `>=22`） |
| npm / npx | 随 Node 一起安装；默认声明用 `npx` 启动上游入口 |
| AGH | 0.1.x（本插件 `engines.agh` 为 `>=0.1.0 <0.2.0`） |
| 浏览器扩展（可选） | 需要操作已登录的 Edge / Chrome / Firefox 时，另按上游文档安装浏览器连接扩展；未连接时上游会回退到它自带专用浏览器 |

这里**不需要 API Key、不需要 MCP 远程 URL、不需要任何账号**：全部通信是本机子进程的 stdio。因此本仓库没有任何密钥占位符，也不要向 `mcp.json` 写入密钥。

## 2. `mcp.json` 的默认声明（可直接启动）

本插件自带的 `mcp.json` 已经是可直接启动的声明，**不需要逐台机器修改**：

```json
{
  "mcpServers": {
    "computer-use-win": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "--package",
        "https://registry.npmjs.org/dsh-computer-use-win/-/dsh-computer-use-win-0.7.1.tgz",
        "wcu-mcp"
      ],
      "env": { "WCU_HARNESS_ID": "agh" }
    }
  }
}
```

要点：

- `type` 必须是 `stdio`；上游不提供需要鉴权的公网 HTTP/SSE 端点，也没有官方远程 URL 可填。
- `--package` 的取值是**上游 0.7.1 发布 tarball 的 URL**（npm registry 上的官方制品）。用 URL 声明而不是裸包名有两个好处：版本被固定在本插件对应的 0.7.1，且不依赖 registry 上的包名字面量；`npx` 会把该 tarball 拉入缓存并运行其中的 `wcu-mcp` 入口（需 Node.js 22+），首次启动需要联网。
- 想确认解析后的声明：`node -p "require('./mcp.json').mcpServers['computer-use-win'].args[2]"`（输出即上面那个 tarball URL）。
- 若希望固定到本机已安装的版本、避免每次从缓存解析，先在 Windows 终端全局安装上游发布制品：

  ```powershell
  # 全局安装上游 0.7.1 发布制品（提供 wcu-mcp、wcu-settings、wcu-install 三个入口）
  $tgz = 'https://registry.npmjs.org/dsh-computer-use-win/-/dsh-computer-use-win-0.7.1.tgz'
  npm install -g $tgz
  # 从 tarball 文件名推导全局安装目录名（去掉 -<版本>.tgz 后缀）
  $pkg = (Split-Path $tgz -Leaf) -replace '-\d+\.\d+\.\d+\.tgz$', ''
  # 确认入口文件存在
  Test-Path (Join-Path (Join-Path (npm root -g) $pkg) 'mcp\server.mjs')   # 应为 True
  ```

  安装后有两种等价写法：
  - 把 `command` 改为 `wcu-mcp`、`args` 改为 `[]`；
  - 或用 `node` 的绝对路径（如 `C:\\Program Files\\nodejs\\node.exe`）作 `command`，`args` 写成 `["<(npm root -g)\\$pkg\\mcp\\server.mjs"]`（`$pkg` 见上一步推导）。

- `env.WCU_HARNESS_ID` 决定上游的数据目录隔离：经验、工作流与独立设置会写到 `%LOCALAPPDATA%\\win-computer-use\\harnesses\\agh`，与上游给其他客户端用的目录互不覆盖。取值为 `^[a-z][a-z0-9-]{0,31}$`。
- 如果改用 `node <绝对路径>` 形式，也可以额外设置环境变量 `WCU_SERVER_ENTRY` 指向该路径；自检工具会把它纳入检查。

改完后在 AGH 里重新加载插件/连接，然后运行自检工具：

```text
computer_use_win_bridge_status
```

它会报告平台、Node 版本、`mcp.json` 声明的命令是否在 `PATH` 中、参数是否仍含占位符、声明的入口文件是否存在；全部通过时输出「桥接声明就绪」。加 `verbose: true` 可看到命中的命令路径与原始声明。

## 3. 上游本机设置页（`wcu-settings`）

上游自带一个**只监听 127.0.0.1 的本机 Web 设置页**与同名的 CLI 入口 `wcu-settings`（对应包内 `mcp/settings-web.mjs`）。浏览器通道开关、指示器样式、经验与工作流、连接体检等都在这里配置；本插件不复制也不改写这些设置，只在下文说明如何打开。

先按第 2 节在 Windows 终端全局安装上游 0.7.1 发布制品，然后任选一种方式：

```powershell
# 方式 A：启动本机 Web 设置页（随机端口，仅 127.0.0.1 可访问）
wcu-settings web
# 终端会打印形如 http://127.0.0.1:<端口>/#pair=<一次性配对码> 的地址，
# 在浏览器打开该地址即完成配对；配对码只能使用一次，请勿分享。
# 页面空闲一段时间后会自动退出，重开即重新生成地址与配对码。

# 方式 B：直接用 CLI 读写设置（CI/脚本友好）
wcu-settings get
wcu-settings set <字段> <值>
wcu-settings reset
wcu-settings doctor
```

- 只想用桌面、不想让上游接管浏览器时：打开上面的设置页，关闭**浏览器通道**（Browser channel）开关；也可以 `wcu-settings set browserEnabled false`（字段名以 `wcu-settings get` 打印的为准）。
- 设置页只监听回环地址、带 Host 头校验与一次性配对码，且不提供 CORS；它**不是**公网服务，也不要反向代理到外网。
- 若未全局安装也可以临时拉起：`npx -y --package https://registry.npmjs.org/dsh-computer-use-win/-/dsh-computer-use-win-0.7.1.tgz wcu-settings web`。

## 4. 常见问题

- **自检提示平台不受支持**：这是 Windows 专用后端，必须在 Windows 主机上运行；WSL2 里的 AGH 需要按上游文档改用镜像网络或改用 Windows 侧路径。
- **自检提示命令不在 PATH 中**：先执行 `npm install -g https://registry.npmjs.org/dsh-computer-use-win/-/dsh-computer-use-win-0.7.1.tgz`；若继续使用 `npx` 声明，确认本机 `npx` 可执行（`npx --version`），必要时把 `command` 写成 `npx.cmd` 的绝对路径。
- **自检提示参数仍是占位符**：说明 `mcp.json` 被改成了 `node "${WCU_SERVER_ENTRY}"` 之类的模板，请照第 2 节恢复默认声明。
- **连接建立但工具调用失败**：先在 Windows 终端里用同一命令手动启动（`npx -y --package https://registry.npmjs.org/dsh-computer-use-win/-/dsh-computer-use-win-0.7.1.tgz wcu-mcp`），再回看上游的连接体检（`wcu-settings doctor` 或 `wcu-install doctor`）说明；权限不一致、浏览器扩展未连接、管理员权限会话等问题由上游 Doctor 定位，本插件不重复实现。
- **想改上游行为（指示器、浏览器通道、经验库等）**：见第 3 节，用 `wcu-settings web` 打开上游设置页；本插件不改变上游的任何安全策略（密码/验证码人工接管、高危操作审批等在桥接后仍然生效）。

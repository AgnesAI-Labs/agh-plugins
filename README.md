# agh-computer-use-win

AGH 社区插件：把 [Computer Use Win](https://github.com/Yu-tao-Li/dsh-computer-use-win) 的 Windows 桌面与浏览器操控能力接入 AGH。

## 这是什么

上游是一个面向 Windows 的桌面与浏览器 Computer Use **本地 stdio MCP 服务**（UIA 树、截图、OCR、键鼠输入、窗口管理、浏览器扩展通道）。它以 npm 包分发（[npm 包页](https://www.npmjs.com/package/dsh-computer-use-win)），命令行入口为 `wcu-mcp`，服务端注册 26 个 `windows_computer_use_*` 工具（24 个操作工具 + `batch` 批量执行 + `tools` 管理入口）。它不属于 AGH 宿主能力缺口，因此本插件走 `mcp_bridge` 接入：

| 文件 | 作用 |
|---|---|
| `mcp.json` | 把上游 stdio 服务声明为 AGH MCP 连接（`command: npx`，`args: [-y, --package, <上游 0.7.1 发布 tarball URL>, wcu-mcp]`，版本固定、无需手改路径、无占位符） |
| `index.mjs` | 导出插件 `main`，注册只读工具 `computer_use_win_bridge_status` |
| `SETUP.md` | 中文安装步骤：前置条件、默认声明与等价写法、`WCU_HARNESS_ID` 隔离、上游本机 Web 设置页（`wcu-settings web`）、常见问题 |

本插件**不复制**上游服务端代码，也不伪造服务端工具：26 个工具由 MCP 连接在启用后由上游提供。本插件只做声明与只读自检。

## 自检工具

`computer_use_win_bridge_status`（只读，不启动服务、不操控桌面）：

- 平台是否为 Windows；
- Node 是否 >= 22；
- `mcp.json` 是否有可用的 `mcpServers` 声明、`type` 是否为 `stdio`；
- 声明的 `command` 是否能在 `PATH` 中解析到可执行文件；
- `command` / `args` / `env` 中是否仍残留 `${...}` 占位符；
- 声明里出现绝对 `.mjs` 入口（或显式 `serverEntry` 参数、`WCU_SERVER_ENTRY` 环境变量）时，该入口是否为可读普通文件。

存在阻塞项时按序号给出修复步骤；参数加 `verbose: true` 可输出命中的命令路径与原始声明。

## 安装

见 [SETUP.md](SETUP.md)。简要步骤：在 Windows（Node 22+）上加载本插件 → 默认 `npx` 声明即可直接启动上游 `wcu-mcp` 入口（无需手填路径）→ 重新加载连接并运行 `computer_use_win_bridge_status` 自检。

## 兼容性

- Node.js `>=22`，AGH `>=0.1.0 <0.2.0`，插件 API `^5.0.0`。
- 上游桌面/浏览器后端仅支持 Windows 10/11；非 Windows 主机上连接会失败，自检会直接说明。
- 上游的安全策略（密码/验证码人工接管、高危桌面操作审批、污点隔离等）在桥接后仍然由上游执行，本插件不改变它们。

## 许可

MIT，见 [LICENSE](LICENSE)。上游同样以 MIT 发布；`wcu-mcp` 等入口名与 `WCU_HARNESS_ID` 等属于上游协议值，保持原样。

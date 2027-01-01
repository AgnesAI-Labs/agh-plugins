# OpenPets 桌宠接入 · 配置说明（SETUP）

本插件把上游 npm 包 `@open-pets/mcp`（OpenPets 桌面应用的 MCP 服务端）声明为 AGH 的一个连接。
**工具由服务端自己注册**，本插件不复制、不伪造任何桌宠工具；它只负责声明连接、提供一个只读自检工具
`openpets_connection_status`，以及一份互动约定技能 `openpets-companion-messaging`。

## 一、前置条件

1. 本机安装并运行 **OpenPets 桌面应用**（上游仓库 `https://github.com/OpenPetsHQ/openpets`）。
   桌宠工具实际通过桌面应用的本地 IPC 生效；应用没启动时，工具只会返回可读的“不可用”提示。
2. 本机有 **Node.js 20 或更高版本**（自带 `npx`）。用 `node -v`、`npx --version` 自查。

## 二、需要你填的东西

| 位置 | 字段 | 填什么 |
| --- | --- | --- |
| 插件包内 `mcp.json`，或 AGH 连接（MCP）设置里的 `openpets` 条目 | `command` / `args` | 默认已给出 `npx` + `["-y","@open-pets/mcp"]`，无需修改即可用 |
| 同上 | `args` 末尾（可选） | `["--pet","<petId>"]`，指定目标桌宠；`petId` 形如 `^[a-z0-9][a-z0-9_-]{0,63}$`，保留值 `builtin` 不能用 |
| 改用 HTTP 模式时的连接地址 | URL | `http://127.0.0.1:7901/mcp`（端口可换，但必须与服务端 `--port` 一致） |
| 改用 HTTP 模式时的请求头 | `Authorization` | `Bearer ${OPENPETS_MCP_HTTP_TOKEN}`，占位符保持原样，**不要**把真实令牌写进任何提交到仓库的文件 |
| 运行 AGH 的进程环境 | `OPENPETS_MCP_HTTP_TOKEN` | 32–128 位 URL 安全字符（`A-Z a-z 0-9 . _ ~ -`），由你自己生成，例如 `openssl rand -base64 48` 后替换掉非 URL 安全字符 |

## 三、方式一：stdio（默认，开箱即用）

`mcp.json` 已声明：

```json
{
  "mcpServers": {
    "openpets": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@open-pets/mcp"]
    }
  }
}
```

- **在哪里改**：直接改插件包里的这个 `mcp.json`；或在 AGH 的连接（MCP）界面里选中 `openpets`
  这个连接改它的 `command` / `args`，改的是同一份声明。
- 如果不想让 `npx` 每次联网取包，可以先 `npm i -g @open-pets/mcp`，再把 `command` 改成
  全局安装后的 `open-pets-mcp` 可执行文件绝对路径，`args` 清空。
- stdio 模式下可以用 `--pet <petId>` 指定桌宠；一个连接对应一个进程和一份桌宠租约。

## 四、方式二：本机回环 HTTP（可选，多客户端共享）

上游支持 `--transport http`，只监听 `127.0.0.1`，路径固定 `POST /mcp`，默认端口 `7901`，
并强制校验 bearer 令牌、`Host` 与 `Origin`。

1. 先在本机启动服务端（AGH 不代管这个进程，需要你自己常驻）：

   ```bash
   npx -y @open-pets/mcp --transport http --port 7901
   ```

2. 令牌从哪来：
   - 若启动前已设置 `OPENPETS_MCP_HTTP_TOKEN`（32–128 位 URL 安全字符），服务端就复用它，
     重启后令牌不变；
   - 若没设置，服务端会随机生成一个**只在本次进程内有效**的令牌，并把
     `Authorization: Bearer ...` 打到 stderr。之后重启令牌就变了，需要同步更新连接配置。
   - 本项目**没有**账号或 API Key 申领流程：令牌就是本机自己定的字符串，不需要向任何人申请。
3. 把这个连接改成 HTTP：

   ```json
   {
     "mcpServers": {
       "openpets-http": {
         "type": "http",
         "url": "http://127.0.0.1:7901/mcp",
         "headers": { "Authorization": "Bearer ${OPENPETS_MCP_HTTP_TOKEN}" }
       }
     }
   }
   ```

4. HTTP 模式共享桌面默认桌宠的租约，**不接受** `--pet`；也不要同时为同一位用户开多个
   HTTP 监听进程去抢同一只桌宠。

## 五、验证步骤

1. 调只读工具 `openpets_connection_status`：它会报告 `mcp.json` 声明的命令、`node` / `npx`
   是否在 PATH、`@open-pets/client` 能否从插件目录或当前目录解析、`OPENPETS_MCP_HTTP_TOKEN`
   是否设置（只报有无与格式，不打印值）。缺东西时它直接给出可复制的修复步骤。
2. 在 AGH 的连接（MCP）界面点该连接做连接测试，确认服务端 `tools/list` 返回三个工具：
   `openpets_status`、`openpets_react`、`openpets_say`。
3. 启用后先调 `openpets_status`，确认 `appRunning: true`；再试一次 `openpets_say`，
   消息用一句话、不超过 140 字符。
4. 打不开时按顺序排查：桌面应用是否在运行 → `node -v` / `npx -v` 是否可用 →
   是否有网络去下载 `@open-pets/mcp` 及其依赖 → HTTP 模式下端口、令牌、`Origin` 是否一致。

## 六、隐私与边界

- 桌宠气泡是**用户桌面上的公开可见面**：不要发送代码、日志、密钥、URL、文件路径、用户数据。
- 服务端会对错误文本脱敏（IPC 路径、套接字名、令牌、本地路径），照原样转述即可。
- 本插件自身不发起网络请求、不启动子进程、不读取用户文件；它只在被调用时读同包内的
  `mcp.json` 和 `PATH` 环境变量。

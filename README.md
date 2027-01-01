# OpenPets 桌宠接入（AGH 社区插件）

把上游 npm 包 [`@open-pets/mcp`](https://github.com/OpenPetsHQ/openpets)（OpenPets 桌面应用的
MCP 服务端，MIT）声明为 AGH 的一个连接，并附带一个只读自检工具和一份互动约定技能。

## 上游到底是什么

`@open-pets/mcp` 是 OpenPets 桌面应用对外的 MCP 服务端，本身提供两种传输：

- **stdio（默认）**：`open-pets-mcp`，可选 `--pet <petId>` 指定桌宠；
- **Streamable HTTP**：`--transport http [--port <port>]`，只监听 `127.0.0.1`，路径固定
  `POST /mcp`（默认 `7901`），强制 bearer 令牌，并校验 `Host` 与 `Origin`。

服务端自己注册三个工具：`openpets_status`、`openpets_react`、`openpets_say`，并对发言做
“单行、非空、≤140 字符”的校验，对桌宠租约做启动申请、5 秒心跳、关闭释放的处理，
错误文本会脱敏掉 IPC 路径、套接字、令牌与本地路径。

## 本插件做了什么

| 文件 | 作用 |
| --- | --- |
| `mcp.json` | 原样声明上游 stdio 启动命令 `npx -y @open-pets/mcp`；工具面由服务端 `tools/list` 注册 |
| `index.mjs` | 注册只读工具 `openpets_connection_status` 与技能 `openpets-companion-messaging` |
| `SKILL.md` | 桌宠互动约定：先查状态、短句发言、reaction 取服务端枚举、错误与租约说明 |
| `SETUP.md` | 中文配置说明：改哪个文件、HTTP 地址与端口、令牌从哪来、如何验证 |

**不做什么**：不复制或伪造上游的桌宠工具、不代管 HTTP 服务端进程、不发起网络请求、
不读取用户文件。自检工具只读同包内的 `mcp.json` 与 `PATH` 等环境变量。

## 只读自检工具

`openpets_connection_status` 报告：`mcp.json` 声明的连接与命令、声明命令里是否带 `--pet`、
本机 `node` 与 `npx` 是否在 `PATH`、`@open-pets/client` 能否从插件目录或当前工作目录解析、
可选 bearer 环境变量 `OPENPETS_MCP_HTTP_TOKEN` 是否设置及格式是否合规（只报状态，不打印值），
并在缺失时给出可复制的修复步骤。参数只有可选的 `includePaths`（列出被检查的 PATH 目录）。

## 安装与配置

见 [SETUP.md](./SETUP.md)。最短路径：装好 Node 20+、启动 OpenPets 桌面应用、启用本插件的
`openpets` 连接，然后先调 `openpets_connection_status`，再调 `openpets_status`。

## 许可

MIT，跟随上游 `@open-pets/mcp` 5.0.0（`LICENSE` 原样保留上游版权声明）。

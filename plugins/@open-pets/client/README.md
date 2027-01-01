# OpenPets 桌面伙伴（AGH 社区插件）

把上游 `@open-pets/client`（OpenPets 桌面应用的核心 IPC 客户端库）转换为 AGH
原生工具。插件读取桌面端写出的 discovery 文件，校验端点与令牌，然后用换行分隔的
JSON 请求调用桌面端的宠物接口；桌面端不可用时返回可读的修复步骤，不会抛错。

## 安装与前提

OpenPets 桌面应用需要在同一台机器上运行。启动后它写出 discovery 文件：

| 平台 | 路径 |
| --- | --- |
| macOS | `~/Library/Application Support/OpenPets/runtime/ipc.json` |
| Windows | `%APPDATA%\OpenPets\runtime\ipc.json` |
| Linux | `$XDG_RUNTIME_DIR/openpets/ipc.json`（目录需为 `0700` 且属主是本用户），否则 `~/.config/OpenPets/runtime/ipc.json` |

路径不同时设置 `OPENPETS_DISCOVERY_FILE` 指向实际的 `ipc.json`。

## 工具

只读：`openpets_status`、`openpets_list_pets`、`openpets_search_catalog`、
`openpets_list_companions`、`openpets_app_guide`、`openpets_diagnostics`、
`openpets_list_plugins`、`openpets_plugin_logs`。

写入：`openpets_say`、`openpets_react`、`openpets_install_pet`、
`openpets_remove_pet`（破坏性）、`openpets_lease`、`openpets_show_media`。

技能：`openpets-companion`，说明如何组合上述工具表达任务进度。

## 协议

与桌面端一致的 `openpets-ipc` v1：

- 请求：`{ id, version: 1, token, method, params }`，单行 JSON + `\n`；
- 响应：`{ id, ok: true, result }` 或 `{ id, ok: false, error: { code, message } }`；
- 连接超时 2s，响应超时默认 3s（安装最长 120s），单条消息上限 16KB；
- 端点只允许 OpenPets 的 Unix socket（`openpets-*.sock`）、Windows 命名管道
  （`\\.\pipe\openpets-*`），或私有/本地地址的 TCP：回环、`10/8`、`172.16/12`、
  `192.168/16`、`169.254/16`、`100.64/10`、IPv6 回环与 ULA。通配地址与公网地址会被拒绝。

## 远端模式（可选）

设置 `OPENPETS_REMOTE_ENDPOINT`（`tcp://<私有或本地 IPv4>:<端口>`）与
`OPENPETS_REMOTE_TOKEN`（43-256 位，字母数字 `_` `-`）后，客户端改用
`openpets-remote` v1 协议，仅支持 `status`、`pet.react`、`pet.say`；其余工具返回
“该操作只在本地模式可用”。可选 `OPENPETS_REMOTE_CLIENT_ID` 标识调用方。

远端消息限制为单行 1-140 字符（最多 560 字节），响应上限 4KB。

## 错误处理

错误按协议错误码映射为中文修复建议：

- `unavailable` / `connect_timeout`：桌面端未运行或 discovery 路径不对；
- `invalid_token`：桌面端重启后令牌变化，重试或重启桌面端；
- `invalid_discovery`：discovery 文件内容不合协议；
- `invalid_response`：桌面端版本与客户端协议不一致；
- `response_timeout`：桌面端未在超时时间内响应。

## 许可

MIT，与上游 `@open-pets/client` 一致。

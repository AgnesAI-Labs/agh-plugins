---
name: openpets-companion
description: 通过 AGH 工具驱动 OpenPets 桌面宠物：查状态、装宠物、发租约、表情反应与气泡说话。
---

# OpenPets 桌面伙伴

OpenPets 是一个桌面宠物应用，会用一个本地 IPC 端点（Unix socket、Windows 命名
管道或私有地址 TCP）对外提供宠物操作。本插件把这些操作暴露成 AGH 工具，让 Agent
能在任务进行时用桌面上的宠物表达进度。

## 连接前提

桌面端必须在**同一台机器**上运行：启动后它会写出 discovery 文件。

- macOS：`~/Library/Application Support/OpenPets/runtime/ipc.json`
- Windows：`%APPDATA%\OpenPets\runtime\ipc.json`
- Linux：`$XDG_RUNTIME_DIR/openpets/ipc.json`（仅当该目录权限为 `0700` 且属主是本用户），
  否则 `~/.config/OpenPets/runtime/ipc.json`

文件路径不同时，用环境变量 `OPENPETS_DISCOVERY_FILE` 指向实际的 `ipc.json`。

discovery 文件里包含 `protocolVersion: 1`、`protocol: "openpets-ipc"`、`endpoint`、
`token`、`appVersion`、`pid` 与 `platform`。令牌只来自桌面端，不要手工填写或外传。

## 远端模式

设置 `OPENPETS_REMOTE_ENDPOINT`（`tcp://<私有或本地 IPv4>:<端口>`）与
`OPENPETS_REMOTE_TOKEN` 后进入远端模式：只支持 `status`、`react`、`say` 三个操作，
其余工具会返回“该操作只在本地模式可用”。可选 `OPENPETS_REMOTE_CLIENT_ID` 用于
标识调用方。

## 工具选择

| 想做的事 | 工具 |
| --- | --- |
| 确认桌面端是否在运行 | `openpets_status` |
| 看已安装了哪些宠物、默认是谁 | `openpets_list_pets` |
| 去商店找新宠物 | `openpets_search_catalog` |
| 看当前伙伴实例与主伙伴 | `openpets_list_companions` |
| 查桌面端有哪些能力/诊断信息 | `openpets_app_guide`、`openpets_diagnostics` |
| 排查桌面端插件问题 | `openpets_list_plugins`、`openpets_plugin_logs` |
| 让宠物说一句话 | `openpets_say` |
| 播放表情反应 | `openpets_react` |
| 安装 / 移除宠物 | `openpets_install_pet`、`openpets_remove_pet` |
| 多宠物定向操作 | `openpets_lease` |
| 展示本地图片或 GIF | `openpets_show_media` |

## 常见流程

**任务进度提示**（无租约，操作默认宠物）：

1. `openpets_react`，`reaction: "thinking"` —— 开始思考；
2. `openpets_react`，`reaction: "working"` 或 `"testing"` —— 执行中；
3. `openpets_say`，`message: "构建已通过"`，`reaction: "success"` —— 收尾。

**指定某只宠物**：

1. `openpets_lease`，`action: "acquire"`，`requestedPetId: "<宠物 ID>"`；
2. 用返回的 `leaseId` 调 `openpets_react` / `openpets_say` / `openpets_show_media`；
3. 操作完成后 `openpets_lease`，`action: "release"`，`leaseId: "<leaseId>"`。
   长任务中途用 `action: "heartbeat"` 续期，避免租约过期。

**找并装一只新宠物**：

1. `openpets_search_catalog`，`query: "cat"`，`limit: 5`；
2. 从结果里取宠物 ID，`openpets_install_pet`，`petId: "<id>"`，`show: true`。

## 表情取值

`idle`、`thinking`、`working`、`editing`、`running`、`testing`、`waiting`、`waving`、
`success`、`error`、`celebrating`。

## 失败时怎么办

- `unavailable` / `connect_timeout`：桌面端没运行，或 discovery 文件不在预期位置。
  启动桌面端；必要时设置 `OPENPETS_DISCOVERY_FILE`。先用 `openpets_status` 复测。
- `invalid_token`：桌面端重启后令牌会变，重试一次；仍失败就重启桌面端。
- `invalid_discovery`：文件内容不合协议，重启桌面端让它重写。
- `invalid_response`：桌面端版本与客户端协议不一致，升级桌面端。
- 远端模式下 `remote_method_not_supported`：改用本地模式，或只调 `status`/`react`/`say`。

所有失败都以可读文本返回，不会中断会话；不要反复重试同一失败调用，先按提示修复连接。

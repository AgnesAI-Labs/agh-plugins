# 腾讯会议 CLI 接入（@tencentcloud/tmeet）

把腾讯会议命令行工具 `tmeet` 及其配套 CLI 技能一起接入 AGH：模型既能按上游场景手册
完成任务，也能直接执行 CLI 命令拿到腾讯会议开放平台的返回。

## 上游是什么

- **CLI**：`tmeet`，Go 编写，基于腾讯会议开放平台 OAuth2 设备码授权，覆盖会议管理、
  录制检索与内容读取、参会报告、会中控制、通讯录解析（仅用于已提出动作的身份解析）、
  元宝笔记、事件订阅、应用配置与问题排查。
- **技能**：同仓的 CLI-SKILL，含场景索引（按时段批量查会议内容、按发言人找发言、
  跨会追溯议题、录制权限、事件订阅等）、逐命令参数参考，以及写操作确认与成员回显规则。

上游二进制按平台分发、不随本包提供，因此：

- 本插件只做命令面与文档的接入，不重写参数契约；
- 未安装或未登录时，工具返回可读的修复步骤，不抛错；
- `auth login`（前台等待授权）与 `event consume`（长驻 NDJSON 流）不由工具代跑，
  交给用户在终端执行。

## 提供的工具

| 工具 | 作用 | 读写 |
|---|---|---|
| `tmeet_query` | 执行只读命令：`meeting get/list/list-ended/search/invitees-list/attachment-download`、`record search/content/access`、`report *`、`minutes *`、`contact *`、`app get`、`tshoot log`、`auth status`、`event list/schema/status` | 只读 |
| `tmeet_command` | 执行改变远端状态的命令：`meeting create/update/cancel/list-add/invitees-*`、`record share-set/settings-set/permission-apply`、`control call/kick/waiting-room`、`app set`、`tshoot feedback`、`event stop`、`auth logout` | 写入，需先确认 |
| `tmeet_docs` | 读取随包分发的场景手册与命令参考（`scenes/…`、`references/…`），`list: true` 列出全部文档 | 只读 |
| `tmeet_doctor` | 自检：可执行文件解析结果、配置目录来源、登录态是否有效 | 只读 |

`args` 是纯参数数组，逐项透传给 `tmeet`，不经 shell。例：

```json
{ "args": ["meeting", "list", "--start", "2026-04-01T00:00:00+08:00"] }
{ "args": ["record", "content", "--action", "minutes", "--record-file-id", "1234567890"] }
```

工具回包保留 `stdout` / `stderr` / `exit`，退出码非零即 `isError: true`；上游响应的
`{ok, code, trace_id, message, data}` 信封原样保留，判断成败只看 `ok`。

## 技能

注册 `tmeet` 技能，内容即上游主 SKILL.md（场景索引、命令总览、安全规则、参数规范、
分页与响应处理），并加了一段接入说明：命令改由 `tmeet_query`/`tmeet_command` 执行，
文档改由 `tmeet_docs` 读取。

## 前置条件

1. Node.js 24.10+（AGH 宿主运行插件所需的版本，`package.json` 的 `engines.node` 同此要求）。
2. 安装 CLI 并在 PATH 上可执行，或用 `TMEET_BIN` 指定绝对路径：

   ```bash
   npm install -g @tencentcloud/tmeet@latest
   tmeet auth status
   ```

3. 完成一次授权：在终端里执行 `tmeet auth login`，按提示打开授权链接。
   凭证保存在 `~/.tmeet/`（可用 `TMEET_CLI_CONFIG_DIR` 覆盖）。

## 安装

```bash
agh plugins add <本包 .tgz>
```

安装后可用 `tmeet_doctor` 自检接入状态。

## 许可

MIT，随包 LICENSE 来自上游仓库。

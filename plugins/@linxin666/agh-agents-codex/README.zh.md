# @linxin666/agh-agents-codex

[English](README.md) | 中文

在 Agnes 中以非交互方式运行 OpenAI Codex CLI。包内提供一个 `codex` 适配器：它拼装一次性 `codex exec` 命令行，并解析 Codex 写到标准输出的 JSONL 事件流。

上游包把这个适配器注册到另一个插件提供的 harness 面板行中。Agnes 没有这种 harness 注册表，因此同一份适配器改为由两个工具驱动，而不是在面板中选择。调用规则、事件解析和安全模型保持不变。

## 工具

- `codex_exec` —— 运行 `codex exec --json --sandbox danger-full-access --skip-git-repo-check`，把 prompt 写入标准输入，并返回事件流中最后一条 `agent_message`。每次调用都需要宿主确认，且不会被当作只读操作。
- `codex_adapter_info` —— 返回适配器描述以及给定参数下将要执行的 argv 和启动计划，不启动任何进程。只读、可并发、不访问网络。
- `codex_interpret_stream` —— 解析以文本传入的已捕获 `codex exec --json` 事件流，按 `codex_exec` 的同一规则返回运行文本、会话 ID 与失败原因，不启动任何进程。只读、可并发、离线。

## 没有 CLI 时如何读一次运行

`codex_interpret_stream` 不需要安装 Codex、不需要 PATH、也不访问文件系统：把捕获到的行放进 `stdout` 即可。给定以下三行

```text
{"type":"thread.started","thread_id":"thread-42"}
{"type":"item.completed","item":{"type":"agent_message","text":"Patched the parser and reran the suite."}}
{"type":"turn.completed"}
```

它返回 `ok: true`、agent 消息文本与 `sessionId: "thread-42"`；若事件流里没有 agent 消息，则返回文档中约定的失败文本。`stderr` 与 `exitCode` 是可选上下文字段。

这也是在没有安装 Codex 的机器上、或只能调用这些工具而无法执行 shell 去安装桩脚本的会话里验证本适配器的方式：`codex_adapter_info` 与 `codex_interpret_stream` 不需要任何可执行文件，而 `codex_exec` 只有在 CLI 已安装时才会成功。

## 参数

`codex_exec` 需要一个必填的 `prompt`，以及适配器支持的配置字段：

- `command`：要运行的可执行文件；留空使用 `codex`，前后空白会被去掉。
- `model`：作为 `--model <model>` 传入；留空使用 CLI 默认值。
- `reasoningEffort`：去空白后非空时变成 `--config model_reasoning_effort=<level>`，其中 `<level>` 按 TOML 字符串用 JSON 引号包裹（例如 `model_reasoning_effort="high"`）。
- `cliProfile`：1–64 个字母、数字、`_` 或 `-`（拒绝点和路径分隔符），作为 `--profile <name>` 传入。
- `args`：追加在适配器参数之后，每个元素是一个 argv 值，不做 shell 引号处理；不会解释 shell 语法。
- `env`：为 CLI 进程追加的环境变量，叠加在继承环境之上。
- `cwd`：进程工作目录，默认使用当前会话目录。
- `timeoutMs`：超时后取消运行并停止整个进程树（CLI 及其启动的子进程），立即返回而不等待残留进程。默认 600000 毫秒，上限 86400000 毫秒。
- `permissions`：`auto`（默认）使用 `--sandbox danger-full-access`；`manual` 在启动进程前就被拒绝，因为一次性执行路径无法请求权限。

## 事件流

一次性路径只读取以下 JSONL 事件：

- `thread.started` 提供 `thread_id` 作为会话 ID。
- 最后一条 item 类型为 `agent_message` 的 `item.completed` 事件成为运行文本。
- `turn.failed` 或 `error` 事件用 `event.message` 或 `event.error.message` 让运行失败。
- 非 JSON 行会被忽略。

若整条流中没有任何 agent 消息，则返回 `the Codex event stream ended without an agent message`。

## 安全模型

harness 配置即被视为在其工作区中行动的授权。

- `codex_exec` 始终传入 `--sandbox danger-full-access`：Codex 可以读写文件、执行命令且没有审批提示。工具本身在每次调用前请求宿主确认。
- `permissions: manual` 在启动进程前被拒绝；一次性执行内部没有审批循环。
- 插件只拼装 argv 并解析输出，不引入 shell、不建立网络路由、不保存凭据、不提供设置界面。
- prompt 只通过标准输入传入，绝不拼进 shell 命令行。

## 运行条件

- 必须已安装 Codex，并可通过 `command` 或 `PATH` 找到。本包不打包 CLI，也不安装运行时依赖。`codex_adapter_info` 与 `codex_interpret_stream` 完全不需要 CLI。
- 找不到可执行文件时，工具会返回可读的失败信息，指明尝试的命令和参考地址，然后停止。

## 已知限制

- 只驱动一次性 `codex exec` 路径。上游包还声明了 `codex-app-server` 持久流式协议，由另一个宿主通过 stdio 驱动；Agnes 不运行这种 JSON-RPC 驱动，因此持久会话、`thread/start` 模型覆盖、`cliProfile` TOML 覆盖和交互式审批在此不可用。
- `codex_adapter_info` 仍会返回 `codex-app-server` 启动计划供参考，并标注需要外部驱动。
- 运行是非交互的：无法使用登录流程和斜杠命令。
- `settings`、`settingsPath`、`appDataDir`、`agent`、`sessionMode`、`authMethod` 在 Codex 中没有对应项，本包不接受。
- 不提供 `ssh` 远程传输；请在装有该 CLI 的主机上运行。
- 若宿主已提供官方按需 Codex 委派提供方，本地一次性且无逐次覆写的委派可以交给它；本插件保留一次性路径上的逐次 `model`、`reasoningEffort`、`cliProfile`、`args`、`env`、`cwd` 与 `timeoutMs` 覆写。

## 许可证

Apache-2.0。

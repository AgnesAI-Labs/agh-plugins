# @linxin666/agh-agents-claude-code

[English](README.md) | 中文

把 Claude Code 命令行以无头打印模式接入 Agnes Harness：预览实际启动命令行，按次执行一条提示，并解析命令行输出的 JSON 结果信封，让结果文本、会话 ID 与错误信息对智能体可见。

## 提供的能力

- `claude_code_plan`（只读）：返回适配器将使用的命令行参数，包括一次性打印模式和常驻 `claude-stream-json` 启动两套，并带上权限、模型、思考强度、子智能体、设置与额外参数。任何请求都会额外给出 `manualPermissionMode` 区块：其一次性条目因打印模式无法询问权限而被拒绝（`refused`），其常驻条目展示 `manual` 权限下的启动参数。不会启动任何进程。
- `claude_code_run`（写入）：按同样规则拼出一次性命令行，把提示写入标准输入，带超时等待进程结束，并返回解析后的信封。
- 技能 `claude-code-delegation`：说明何时把任务交给命令行、如何填写字段、如何读取结果以及必须说明的限制。

## 安装

```sh
agh plugins add ./linxin666-agh-agents-claude-code-0.4.43.tgz
```

Claude Code 必须已安装，并能通过 `command` 字段或会话 PATH 找到；本包不内置命令行工具，也不安装运行期依赖。

## 参数

- `command`：要运行的可执行文件；留空使用 `claude`，首尾空白会被去掉。
- `model`：非空时作为 `--model <model>` 传入；留空沿用命令行默认模型。
- `reasoningEffort`：去空白后非空时作为 `--effort <level>` 传入（Claude Code 的档位包括 `low`、`medium`、`high`、`xhigh`、`max`）；留空不加该参数。
- `agent`：去空白后非空时作为 `--agent <name>` 传入，用于选择子智能体；留空不加该参数。
- `settings`：JSON 对象，用 `JSON.stringify` 序列化后作为 `--settings <json>` 传入；优先于 `settingsPath`，且内联设置高于用户设置文件。
- `settingsPath`：仅当 `settings` 不是对象时使用，去空白后非空则作为 `--settings <path>` 传入。
- `args`：追加在适配器参数之后，每一项是一个命令行参数，不做 shell 引号处理。
- `permissions`：`auto`（默认）传 `--dangerously-skip-permissions`；`manual` 在常驻启动行传 `--permission-prompt-tool=stdio --permission-mode default`，并拒绝一次性执行，因为打印模式无法弹出权限询问。
- `cwd` 与 `env`：作用于命令行进程；`env` 条目叠加在继承的环境变量之上。
- `timeoutMs`：中止超时过长的执行（默认五分钟，最长三十分钟）。

## 结果

`claude_code_plan` 输出 JSON：`adapter`、`command`、`permissions`、`oneShot`、`persistent`、`manualPermissionMode` 与 `notes`。无论请求哪种权限模式，`manualPermissionMode.oneShot.refused` 都给出 `manual` 下的拒绝说明，`manualPermissionMode.persistent.argv` 都给出 `manual` 的启动命令行。

`claude_code_run` 输出一个 JSON 对象：`ok`、`text`、命令行报告时的 `sessionId`、失败时的 `error`、`exitCode` 以及命令名。成功信封转换为 `ok: true` 与 `result` 文本；`is_error: true` 转换为失败，错误内容取 `result` 文本或报告的子类型；输出不是结果信封时，以标准错误第一行或固定提示失败。退出码非零本身不是结论，以信封为准。

## 安全模型

- 默认 `auto` 模式下每次执行都带 `--dangerously-skip-permissions`：命令行可在 `cwd` 内读写文件、执行命令且不再确认，因此请传入仅限本次任务的目录。
- `manual` 模式下的常驻启动行会通过 stream-json 协议请求权限，但本包无法承载该协议，因此一次性路径会在启动进程前被拒绝。
- `settings` 与 `settingsPath` 会原样交给命令行，可能改变其钩子与权限规则；只指向可信内容。
- 插件只负责拼参数与解析输出，不新增网络通路、不保存凭据、不提供设置界面。

## 已知限制

- 仅支持无头打印模式：没有登录流程、斜杠命令、交互式追加消息与增量流式输出。
- 每次调用只执行一条提示；要继续对话，需把此前往返内容放进新的提示里。
- 常驻 `claude-stream-json` 会话需要能持有单个长驻进程并复用其输入输出的会话宿主；本包只报告该启动命令行。
- 一次性路径要求标准输出恰好是一个 JSON 结果信封；混入警告或信封结构变化会直接失败，而非猜测结果。
- `args` 的每一项都是一个命令行参数，不会解释 shell 语法。

## 转换说明

本包是上游 Claude Code 适配器包（`@linxin666` 作用域，版本 0.4.43，Apache-2.0）的 Agnes Harness 版本。上游只向另一个宿主插件提供的 agents-harness 服务注册 `claude-code` 适配器，本身没有工具面。转换保留了命令行拼接、权限模式、信封解析与会话 ID 上报的全部规则；注册入口改为两个工具加一个技能，因为 Harness 向插件开放的是工具与技能，没有可挂载的适配器注册服务。没有重命名任何命令行参数、报文格式、环境变量或协议取值。

## 许可证

Apache-2.0。

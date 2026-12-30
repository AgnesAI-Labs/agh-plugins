# @linxin666/agh-agents-claude-code

[English](README.md) | 中文

面向 AGH 的 Claude Code 委派插件：拼出精确的无头命令行、执行一次无人值守的 print 模式任务，并解析 CLI 打印的 JSON 结果信封。

上游包把 Claude Code 适配器注册进宿主提供的 agentsHarness 服务，而 AGH 不提供该服务。因此本包保留适配器真正的行为——一次性路径与 `claude-stream-json` 持久路径的 argv 拼装，以及结果信封解析——并以四个工具呈现，无需任何宿主服务、浏览器半区或设置卡片即可工作。

## 工具

- `claude_code_launch_plan`（只读、本地）：不启动进程，直接返回一次无头运行的 argv。`mode=one-shot` 构造 print 模式命令行，提示词经标准输入传入；`mode=stream-json` 构造持久协议命令行 `claude -p --output-format stream-json --verbose --input-format stream-json --include-partial-messages`。
- `claude_code_result`（只读、本地）：读取 `{"type":"result"}` 信封，返回 `ok`、结果文本、错误文本与会话 ID。
- `claude_code_doctor`（只读、本地）：以 `--version` 运行指定程序，报告版本，或给出可读的未安装说明。
- `claude_code_run`（无人值守运行）：经标准输入传入一段提示词，运行 CLI 并返回结果文本；非零退出、超时、找不到程序或缺少结果信封都会以可读错误文本报告。

## 命令行规则

- `command` 缺省为 `claude`；首尾空白会被裁掉，空值回退为默认值。
- `model` 映射为 `--model <model>`，`reasoningEffort` 映射为 `--effort <level>`，`agent` 映射为 `--agent <name>`，两条路径都只在值非空时追加。
- `settingsJson` 是 JSON 对象文本，序列化后以 `--settings <json>` 传入；优先级高于 `settingsPath`，后者仅在未提供内联对象时以 `--settings <path>` 传入。
- `permissions` 缺省为 `auto`，追加 `--dangerously-skip-permissions`；`manual` 在流式路径追加 `--permission-prompt-tool=stdio --permission-mode default`，并拒绝一次性路径，因为一次性运行没有任何渠道询问权限。
- `args` 在固定参数之后原样追加，每项就是一个 argv 值，不做 shell 引号处理。
- 参数顺序固定：程序名、协议参数、权限参数、`--model`、`--effort`、`--agent`、`--settings`，最后是 profile 的 args。

## 结果信封

一次性运行的输出必须是单个 `type` 为 `result` 的 JSON 对象。成功时返回 `result` 文本；`is_error` 为 true 时返回失败，并以 `result` 文本或上报的 subtype 作为错误；存在 `session_id` 时作为会话 ID 上报。不是结果信封的输出会以标准错误首行或固定文案失败，不做猜测。

## 安全模型

- 权限处理跟随 `permissions`；默认 `auto` 模式下 Claude Code 不弹确认即可行动，因此工作目录必须限定在该代理允许改动的范围内。
- `settingsJson` 与 `settingsPath` 原样传给 Claude Code，可能改变其钩子或权限规则；`agent` 会选择子代理定义。
- 本插件只拼 argv 并解析输出，不引入 shell、不注册网络路由、不保存凭据，也不提供设置入口。
- `claude_code_run` 每次调用都要求审批，并以 `isOpenWorld: true` 声明结果来自外部代理。

## 已知限制

- Claude Code 必须已安装，并能通过 `command` 或 `PATH` 找到；本包不携带 CLI，也不引入运行时依赖。
- 只支持无头运行：登录流程与斜杠命令不可用，权限提示只存在于流式路径。
- 不支持远程传输：请在拥有工作区的主机上运行该 CLI。
- `args` 不做 shell 引号处理，每一项必须已经是完整的 argv 值。

## 许可证

Apache-2.0。

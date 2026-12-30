# @linxin666/agh-agents-antigravity

在 AGH 的 `providers` 能力面上注册 Antigravity 无头 CLI 为子智能体 provider，使会话可以把一件独立任务交给 `agy` 执行并读取其 JSON 结果信封。

## 功能

- 插件挂载时注册 `antigravity` 子智能体 provider（`child-agent` 类型）。本包没有浏览器端、没有设置面板，也没有自己的 HTTP 路由。
- 默认走 CLI 的 ACP 会话：`agy [--settings …] acp [--app-data-dir <目录>] [--agent <名称>] <参数>` 启动常驻会话，首个任务与后续消息都作为 `session/prompt` 轮次发送，输出以 `agent_message_chunk` 文本事件流式返回，模型与推理强度通过 `session/set_config_option` 作用于会话公布的选项，`sessionMode` 通过 `session/set_mode` 应用；权限请求按配置处理：`auto` 选择允许项，`manual` 先发 waiting_approval 状态再选择拒绝项，因为子智能体 provider 无法弹出确认界面。
- 保留源插件的一次性回退：
  `agy --prompt=<任务> --output-format json --dangerously-skip-permissions`，随后按固定顺序追加 `--settings`、`--app-data-dir`、`--model`、`--effort`、`--agent`，最后原样追加配置里的额外参数。提示词作为单个 `--prompt=<任务>` 参数传递，不写标准输入。
- 读取标准输出里的 JSON 结果信封：`SUCCESS` 状态，或无状态且无错误字段，视为成功，用 `response` 文本完成本次运行，并在存在时把 `conversation_id` 作为会话 id。
- 信封里的 `error` 使运行失败；状态不是 `SUCCESS` 且没有错误字段时失败信息为 `Antigravity reported status "<status>"`。输出不是 JSON 信封时，用标准错误的第一行或一句固定说明报错。
- 推送状态事件（`starting`、`running`、`completed`、`failed`、`interrupted`）、最终 `text` 事件和失败时的 `error` 事件，调用方无需轮询即可看到进度。
- 沿用调用方 cwd，支持单次请求指定模型、通过请求的取消信号中止、`interrupt()` 与销毁。超过 `timeoutMs` 的运行会被终止并记为失败。

## 能力声明

| 标志 | 取值 | 含义 |
| --- | --- | --- |
| `continuable` | ACP 为 `true`，oneshot 为 `false` | 通过 `session/prompt` 接受后续消息 |
| `interrupt` | `true` | `interrupt()` 终止进程并结算本次运行 |
| `modelSelection` | ACP 为 `true`，oneshot 为 `false` | ACP 通过 `session/set_config_option` 应用请求的模型；一次性回退改为从配置或请求取 `--model`，不再声明模型选择能力 |
| `inheritsParentContext` | `false` | 任务文本就是全部提示词 |
| `worktree` | `false` | 不创建隔离的 git worktree |
| `budget`、`toolFilter` | `false` | 本 provider 不设额度上限，也不过滤工具 |

## 安装

```sh
agh plugins add ./linxin666-agh-agents-antigravity-0.4.44.tgz --yes
```

Antigravity CLI 必须已安装，并可通过 `command` 或 `PATH` 解析；本包不附带 CLI，也不安装运行时依赖。

## 配置

所有字段都有可用默认值，空配置同样有效。

- `command`：要执行的程序；留空使用 `agy`，首尾空白会被去除。
- `args`：追加在固定参数之后的额外参数，每项一个 argv 元素，不做 shell 引用。
- `model`：请求未指定模型时作为 `--model` 传入；留空使用 CLI 默认值。
- `reasoningEffort`：去空白后非空时作为 `--effort` 传入。
- `agent`：去空白后非空时作为 `--agent` 传入。
- `appDataDir`：作为 `--app-data-dir` 传入，隔离登录、设置与状态目录。
- `settings`：JSON 对象，序列化为 `--settings <json>`，优先于 `settingsPath`。
- `settingsPath`：仅在 `settings` 不是对象时使用，去空白非空时作为 `--settings <路径>`。
- `transport`：`acp`（默认）运行常驻 ACP 会话；`oneshot` 运行一次性 JSON 信封回退。
- `sessionMode`：非空时通过 `session/set_mode` 应用 ACP 会话模式。
- 一次性回退始终追加 `--dangerously-skip-permissions`，这是该参数唯一出现的位置；ACP 传输从不传它，改由下面的权限应答决定。
- `permissionMode`：`auto` 用允许项应答 ACP 权限请求；`manual` 先发 waiting_approval 状态再用拒绝项应答，且在一次性回退下被拒绝，因为该路径无法询问。
- `timeoutMs`：单次运行的实际耗时上限，1000 至 3600000 毫秒，默认 600000。
- `env`：CLI 进程的额外环境变量，叠加在继承环境之上。

## 工具与技能

- `antigravity_launch_plan`（只读）：返回 provider 对某个任务会使用的传输、可执行文件和完整 argv，不启动任何进程。可覆盖 `task`、`transport`、`command`、`model`，并把 agy-magpie 的拒绝作为错误结果返回，便于在委派前检查启动规则。
- `antigravity-delegate` 技能：说明如何选择 `acp` 或 `oneshot`、如何写独立任务、如何处理权限与读取失败。

## 安全模型

- provider 只拼装 argv、驱动 ACP 会话与解析输出：不引入 shell、不开网络路由、不存储凭据。
- 默认 ACP 传输不会传 `--dangerously-skip-permissions`；`auto` 模式下 provider 自己用会话公布的允许项应答每个 ACP 权限请求，因此 Antigravity 仍可在无人工确认的情况下读写文件、执行命令。请把每个被委派的任务视为对调用方 cwd 的授权。
- `appDataDir` 会改变 CLI 读取哪套登录凭据、设置与状态；`settings` 或 `settingsPath` 会覆盖权限规则等 CLI 设置。
- `manual` 模式仍会通过 ACP 启动 CLI：它上报 waiting_approval，并对每个权限请求选择拒绝项，因此工具不会执行；只有一次性回退会在启动进程前拒绝 manual 配置。

## 已知限制

- ACP 的后续消息依赖 agent 保持会话；一次性回退没有后续消息，也没有交互式登录或斜杠命令。
- 标准输出必须是一个 JSON 结果信封；混入 stdout 的告警或改变的信封结构会直接失败，不做猜测。
- 提示词是单个 argv 元素，超大任务受操作系统参数长度限制。
- 请求了模型或推理强度、而 ACP 会话未公布对应配置项时会直接报错失败，与源驱动一致。
- 每个 `session/prompt` 轮次受 `timeoutMs` 限制；超时的轮次会被取消，而不是在固定的请求超时处被静默截断。

## 许可证

Apache-2.0，见 `LICENSE`。

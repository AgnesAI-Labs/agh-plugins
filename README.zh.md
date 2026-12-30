# @linxin666/agh-agents-antigravity

面向 Agnes Harness 的 Antigravity 命令行适配器：它负责 harness 配置与 Antigravity 无头命令行之间的协议——
启动参数怎么排，返回的 JSON 信封怎么读。

## 它做什么

- 把一个配置的启动渲染成参数表：每一行一个参数，并说明它为什么排在那里。不启动任何进程，所以可以先核对配置，再决定是否真的执行。
- 按 `command`、`model`、`reasoningEffort`、`agent`、`settings`、`settingsPath`、`appDataDir`、`args`、
  `permissions` 生成启动参数，并由 `mode` 决定使用哪一种形态。
- 不经 shell 执行一次性启动：提示词始终是单个 `--prompt` 参数，不向标准输入写任何内容。
- 读取 JSON 结果信封：`status` 为 `SUCCESS`，或没有状态且没有 `error`，即为成功并返回 `response` 文本；
  `conversation_id` 作为会话 id 返回。
- 协议无法满足的情况会给出可读的拒绝理由：提示词为空或过长、一次性形态下要求 `manual` 权限、
  包装脚本自带 settings 时再覆盖 settings、可执行文件不存在。

## 两种启动形态

一次性，适用于 `auto` 权限：

```
agy --prompt=<prompt> --output-format json --dangerously-skip-permissions
    [--settings <json|path>] [--app-data-dir <dir>] [--model <id>]
    [--effort <level>] [--agent <name>] [配置 args...]
```

常驻 ACP 会话，由驱动经标准输入输出协商：

```
agy [--settings <json|path>] acp [--app-data-dir <dir>] [--agent <name>] [配置 args...]
```

顺序上有三条硬规则：

1. `agy acp` 不接受子命令之后的 `--settings`，所以 settings 放在根命令位置、`acp` 之前；没有 settings 时，
   `acp` 就是第一个用户参数，包装脚本正是这样检查的。
2. `agy acp` 也不接受子命令之后的 `--model` 与 `--effort`，所以 ACP 会话通过会话配置项接收模型与推理强度，
   而不是命令行参数；一次性形态则照常使用这两个开关。
3. `--agent` 与 `--app-data-dir` 在 `acp` 之后可用；配置里的 `args` 永远排在最后，每项一个参数，不做 shell 引用。

## 工具

| 工具 | 形态 | 作用 |
| --- | --- | --- |
| `antigravity_plan` | 只读 | 按 `mode`（`oneshot` 或 `acp`）把启动渲染成参数表 |
| `antigravity_run` | 破坏性 | 执行一次性启动并报告结果信封 |
| `antigravity_interpret` | 只读 | 解析已经拿到的结果信封 |

随包附带的 `antigravity-cli` 技能用说明文字承载同一套协议，智能体可以在规划启动前先读顺序规则。

## 字段

- `command` — 要执行的程序；留空使用 `agy`，首尾空白会被去掉。
- `model` — 一次性形态下作为 `--model`；ACP 会话中作为会话配置项。
- `reasoningEffort` — 一次性形态下作为 `--effort`；ACP 会话中作为会话配置项，是否被接受取决于驱动公布的配置项。
- `agent` — 两种形态都以 `--agent <名称>` 传入。
- `settings` — 对象序列化为一个 `--settings` 参数，优先级高于 `settingsPath`。
- `settingsPath` — 仅当 `settings` 不是对象时使用的设置文件。
- `appDataDir` — 登录、设置与状态目录；它会改变命令行读取谁的凭据，应当按身份切换对待，而不是缓存目录。
- `args` — 追加在最后，每项一个参数。
- `permissions` — `auto`（默认）在一次性形态下带 `--dangerously-skip-permissions`；`manual` 会在启动进程前被拒绝。

## 安装

```sh
agh plugins add ./agh-agents-antigravity-0.4.45.tgz --yes
```

安装后注册三个工具与一个技能。本包不内置命令行：Antigravity 需要已安装，并能通过配置里的 `command` 或 `PATH` 解析。

## 安全模型

- `auto` 模式下一次性形态以完整权限运行，因此一份配置就是在其工作区中行动的授权。
- `manual` 配置会被一次性形态拒绝，而不是被悄悄提权：该形态无法发起权限询问。ACP 会话由驱动呈现权限请求。
- `settings`、`settingsPath` 与 `appDataDir` 会改变命令行设置与凭据选择，应当按特权字段对待。
- 本插件只拼接参数、每次运行启动一个进程并解析标准输出；它不引入 shell、不开放网络、不保存凭据，也没有自己的设置界面。

## 已知限制

- 不含 ACP 客户端：`acp` 配置只做规划，不负责驱动。请把该启动交给真正的 ACP 驱动。
- 一次性提示词是单个参数，超大提示词受操作系统参数上限约束；本适配器最多接受 32000 个字符。
- 一次性形态要求标准输出整体就是一个 JSON 信封。混入标准输出的告警或变化的信封结构会直接判定失败，不做猜测。
- 运行达到超时（默认 300000 毫秒）会以 `SIGKILL` 取消。

## 许可

Apache-2.0。

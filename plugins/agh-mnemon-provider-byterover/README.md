# agh-mnemon-provider-byterover

把 ByteRover 的本地分层知识树接入 AGH：通过本机 `brv` CLI 做状态检查、知识查询与记忆归档。

## 安装

1. 单独安装 `brv`：`npm install -g byterover-cli`（或 `pnpm add -g byterover-cli`、`yarn global add byterover-cli`）。
2. 在 AGH 中启用本插件。插件安装时不需要 `brv` 存在，缺 CLI 时工具返回带安装指引的可读文本。
3. `brv` 首次使用前请在知识目录里完成 ByteRover 自身的登录或初始化（由 `brv` 命令行自行管理）。

## 配置（环境变量）

本插件只读取进程环境变量，不读取其他配置文件：

| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `AGH_BYTEROVER_CLI_PATH` | `brv` 可执行文件，按 PATH / PNPM_HOME 解析；Windows 上支持 `brv.cmd` shim | `brv` |
| `AGH_BYTEROVER_DIR` | 默认知识目录，可用绝对路径或相对 AGH 状态目录的路径 | `<AGH 状态目录>/byterover/default` |
| `BRV_API_KEY` | 可选，云同步用的 ByteRover API Key，仅在调用 `brv` 时注入，不会出现在工具返回里 | 空 |
| `AGH_BYTEROVER_QUERY_TIMEOUT_MS` | `byterover_query` 默认超时毫秒数 | `10000` |
| `AGH_BYTEROVER_CURATE_TIMEOUT_MS` | `byterover_curate` 默认超时毫秒数 | `120000` |

AGH 状态目录取 `AGH_HOME`（其下的 `state`）、否则 `XDG_STATE_HOME`（其下的 `agh`）、否则 `~/.agh/state`。

## 工具

| 工具 | 行为 | 元数据 |
| --- | --- | --- |
| `byterover_status` | 执行 `brv status --format json` 并解析 `command` / `success` / `data`，同一目录的成功结果缓存 60 秒 | 只读、并发安全、非开放世界 |
| `byterover_query` | 执行 `brv query -- <问题>`，命中时返回知识树上下文（超长输出截断到 8000 字符） | 只读、并发安全、非开放世界 |
| `byterover_curate` | 执行 `brv curate -- <内容>`，把结论归档进知识树 | 写入、破坏性、非并发安全 |
| `byterover_knowledge_dir` | 解析实际使用的知识目录，不调用 CLI、不写文件 | 只读、并发安全、非开放世界 |

`brv` 未安装、未就绪、超时或返回非 JSON 时，工具返回可读的错误文本，不会抛出未捕获异常。

## 技能

随包提供 `byterover-memory` 技能，说明何时查询、何时归档以及归档内容的写法。

## 与上游 Memory Spaces 子模块的关系

上游包是 Memory Spaces 的子模块，通过父插件提供的 `provider-sdk` 注册驱动器；该 SDK 属于上游生态的组合约定，不是 AGH 宿主能力。本插件用 AGH 工具面等价表达同一组动作（status / query / curate）与目录解析，并把原实现的超时、输出裁剪、状态缓存、后台环境变量（`BRV_DISABLE_AUTOUPDATE`、`NO_UPDATE_NOTIFIER`）与 Windows shim 解析逻辑一并带过来，因此不需要宿主改动。

## 许可证

MIT，见 [LICENSE](./LICENSE)。

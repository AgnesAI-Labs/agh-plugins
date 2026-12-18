# agh-mnemon-provider-byterover

把 ByteRover 的本地分层知识树接入 AGH：通过本机 `brv` CLI 做状态检查、知识查询与记忆归档。

## 安装与配置

1. 单独安装 `brv`：`npm install -g byterover-cli`（或 `pnpm add -g byterover-cli`、`yarn global add byterover-cli`）。
2. 在 AGH 插件配置中按需填写：
   - `cliPath`：`brv` 可执行文件路径，默认 `brv`（按 PATH / PNPM_HOME 解析；Windows 上支持 `brv.cmd` shim）。
   - `defaultDirectory`：默认知识目录，留空时使用 `~/.agh/state/byterover/default`（受 `AGH_HOME` / `XDG_STATE_HOME` 影响）。
   - `apiKey`：可选，云同步用的 ByteRover API Key，调用时注入为 `BRV_API_KEY`，不会出现在工具返回里。
   - `timeoutMs` / `curateTimeoutMs`：查询与归档超时，默认 10 秒 / 120 秒。
3. `brv` 尚未安装或未登录时，工具返回带安装指引的可读错误文本，不会让会话崩溃。

## 工具

| 工具 | 行为 | 元数据 |
| --- | --- | --- |
| `byterover_status` | 执行 `brv status`，返回健康状态、可执行文件与知识目录 | 只读、并发安全、非开放世界 |
| `byterover_query` | 执行 `brv query -- <问题>`，命中时返回知识树上下文 | 只读、并发安全、非开放世界 |
| `byterover_curate` | 执行 `brv curate -- <内容>`，把结论归档进知识树 | 写入、破坏性、非并发安全 |
| `byterover_knowledge_dir` | 解析实际使用的知识目录，不调用 CLI | 只读、并发安全、非开放世界 |

## 技能

随包提供 `byterover-memory` 技能，说明何时查询、何时归档以及归档内容的写法。

## 与上游 provider SDK 的关系

上游包是 Memory Spaces 的子模块，通过父插件提供的 `provider-sdk` 注册驱动器；该 SDK 属于上游生态的组合约定，不是 AGH 宿主能力。本插件用 AGH 工具面等价表达同一组动作（status / query / curate），并把原实现的目录解析、超时、输出裁剪与 Windows shim 解析逻辑一并带过来，因此不需要宿主改动。

## 许可证

MIT，见 [LICENSE](./LICENSE)。

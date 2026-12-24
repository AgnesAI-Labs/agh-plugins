# agh-mnemon

Mnemon 的跨会话持久记忆插件（AGH 版）。把本机 `mnemon` 记忆引擎的
`remember` / `link` / `recall` 协议接入 AGH：Agent 可以写入值得长期保留的
结论、按意图检索既往记忆、并在两条记忆之间建立因果或语义关系。

原包是一个编排捆绑：安装它等于把 `mnemon` 记忆引擎和面向宿主的技能文本
一起准备好。AGH 版保留同一套能力边界，用工具面表达动作，用内置技能表达
使用规范。

## 能力

| 工具 | 作用 | 读写 |
|---|---|---|
| `mnemon_status` | 查看数据目录、活动记忆库、记忆与边的概况 | 只读 |
| `mnemon_remember` | 写入一条持久记忆（类别、重要度、实体、来源） | 写入 |
| `mnemon_recall` | 意图感知检索：图遍历 + 可选向量融合，返回信号与候选边 | 只读 |
| `mnemon_link` | 在两条记忆间建立 `causal` / `semantic` / `temporal` / `entity` 边 | 写入 |
| `mnemon_search` | 直接关键词/向量检索，不做意图图遍历 | 只读 |

同时注册 `mnemon` 技能，说明何时检索、如何写入、如何判断候选关系。

## 前置条件

记忆引擎优先使用独立的 `mnemon` 可执行文件；插件不内嵌模型，也不保存任何密钥。

安装（任选其一）：

```sh
npm install --global @mnemon-dev/mnemon
# 或从源码构建
go build -o mnemon . && make install
```

验证：

```sh
mnemon --version
mnemon status
```

未安装也能用：工具检测不到二进制时自动切换到插件内置的本地记忆引擎，
把同一组动作落在 `<dataDir>/agh-memory/<store>.json` 上（确定性写入、去重、
关键词检索与一跳图扩展，无网络、无模型）。结果为 JSON 文本，`mode` 字段为
`builtin_fallback` 时即表示由内置引擎产生。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `binaryPath` | `mnemon` | 可执行文件路径；默认从 `PATH` 查找 |
| `dataDir` | 空 | 覆盖 `MNEMON_DATA_DIR`（默认 `~/.mnemon`） |
| `store` | 空 | 覆盖 `MNEMON_STORE`，选择命名记忆库 |
| `timeoutMs` | `20000` | 单次调用默认超时毫秒数 |

## 失败行为

- 未安装 `mnemon`：自动改用内置本地记忆引擎，工具照常返回 JSON 结果并在
  `mode: builtin_fallback` 与 `engineNote` 中说明；不伪造 CLI 结果。
- 超时或非零退出：返回超时/退出码与 stderr 摘要，不抛出未捕获异常。
- 内置引擎读写失败（如目录不可写）：返回可读错误文本并标记 `isError`。

## 内置引擎与 CLI 的差异

| 能力 | `mnemon` CLI | 内置引擎 |
|---|---|---|
| 存储 | `mnemon.db`（SQLite 四图） | `<dataDir>/agh-memory/<store>.json` |
| 检索 | 图遍历 + 可选向量融合 | 关键词重合 + 重要度/访问加权 + 一跳图扩展 |
| 向量 / 嵌入 | 支持（Ollama / OpenAI 兼容端点） | 不支持，纯词面 |
| 删除 / store 管理 | `mnemon forget` / `mnemon store` | 不提供，需手工处理或安装 CLI |

两者互不迁移数据；安装 CLI 后自动优先使用 CLI。

## 边界

- 记忆引擎的网络与嵌入能力（可选 Ollama / OpenAI 兼容端点）仍由 `mnemon`
  自身配置，插件不读取、不转发任何模型密钥。
- 删除记忆（`mnemon forget`）与存储管理（`mnemon store ...`）有意不暴露为
  工具，避免误删；需要时在终端显式执行。
- 许可证：Apache-2.0。

# Workflow Lite（AGH 社区插件）

轻量 agent 工作流：**一张图 = 一个 JSON**（React Flow 原生的 `nodes` / `edges` / `viewport`），
节点提示词内联在 `node.data.prompt`。插件把图编译成一份**派发计划**交给模型自己执行——
它不做调度，所以也没有并发、超时、重试、锁、心跳。

上游插件是宿主的双半插件（host 工具 + web 画布客户端）。本包只承接可以在 AGH 插件面上表达的
那一半：**图文件仓储 + `workflow_lite` 工具 + 两个技能**。

## 装了什么

- 一个模型可见工具 `workflow_lite`，用 `action` 选动作（枚举本身就是能力清单）：

| 动作 | 作用 |
| --- | --- |
| `list` | 列出工作流与步骤模板 |
| `read` | 不给 `node` 只回索引与问题；给 `node` 才回那一步的正文 |
| `check` | 一张图的全部问题（错误 / 警告） |
| `compile` | 编译成派发计划；`full: true` 是整卷预览，不建实例 |
| `create` / `rename_workflow` / `delete_workflow` | 建图、改名、删图 |
| `write_node` / `set_label` / `delete_node` | 步骤增改、显示名、删除（连带删线） |
| `connect` / `disconnect` | 增删连线（步骤 → 步骤 = 交接上游结论） |
| `save_as_template` | 把步骤存成模板 |
| `configure` | 图设置：`goal`、`mode`、`reuse`、`run_state` |
| `host_info` | 数据目录与本机可用能力 |
| `runs` / `resume` / `state` | 实例列表、拿计划接着跑、看或记运行状态 |
| `version` | `op: list / save / restore` 版本快照 |

- 两个技能：`workflow-authoring`（怎么设计一张图、建完怎么自检）、
  `workflow-run-state`（运行状态字段与 `state` 用法）。

## 数据放哪

缺省 `<AGH_HOME 或用户主目录>/.agh-workflow-lite/`：

```
workflows/<图名>.json      图（一张一个文件，原子写）
templates/nodes/<id>.json  步骤模板
runs/<实例>/run.json       实例：图的快照 + 状态
runs/<实例>/tasks/<步>.md  该步的任务描述（compile 不带 full 时写）
runs/<实例>/out/           缺省产出根目录
versions/<图名>/<版本>.json 版本快照
```

用环境变量 `AGH_WORKFLOW_LITE_HOME` 换根目录（启动时定住，改了要重启会话）。

## 失败姿态

所有失败都是**返回**结构化 `{ error: { code, message, detail? } }` 并带 `isError: true`，
不抛未捕获异常。`code` 只有五个：`not_found`、`invalid_args`、`blocked`、`conflict`、`io_error`。

## 没有承接的部分（不伪造）

这些需要宿主进程提供本包拿不到的服务，本包不复刻：

- **web 画布客户端**（React Flow 画布、拖拽、看板、RPC）——需要宿主的前端外壳与连接通道；
- **触发卡片**（HTTP 监听、定时、条件轮询、进程池、排队）——需要常驻服务与进程管理；
- **资源节点 / 记忆卡 / 输入节点**——依赖画布与工作区路径约定；
- **`dispatch`（按步骤建子代理）**——依赖宿主的子代理服务接口。

因此 `workflow_lite` 的动作枚举里**没有** `write_resource`、`write_trigger`、`test_trigger`、
`trigger_queue`、`dispatch`、`decline`、`export_workflow`、`import_workflow`、`export_skill`。
调用未知动作会返回 `invalid_args` 并列出可用动作。

## 协议

- `package.json`：`type: module`、`exports: ./index.mjs`、`agnes.plugins[0]` 命名导出 `main`、
  `apiRange: ^5.0.0`、`inject: ["tools", "skills"]`。
- 工具参数是 TypeBox 风格的 JSON Schema（每个节点带 `TypeBox.Kind`），返回值一律
  `{ content: [{ type: "text", text }] }`。
- 许可：MIT（沿用上游）。

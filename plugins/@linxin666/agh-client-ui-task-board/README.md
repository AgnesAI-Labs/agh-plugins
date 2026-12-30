# 任务看板账本（AGH 插件）

上游包是一个 Web GUI 插件：宿主权威的任务看板、嵌在侧边栏的 React 看板界面、宿主 cron 调度，
外加一组 `task_board_*` agent 工具。本插件把其中能落在 AGH 插件表面上的部分完整搬过来：

- 一份**原子写入的 JSON 账本**（先写同目录临时文件再 `rename`），是列、父子链接、执行记录与
  定时计划的唯一权威；
- 八个工具：`task_board_list`、`task_board_get`、`task_board_create`、`task_board_update`、
  `task_board_set_parent`、`task_board_run`、`task_board_manage`、`task_board_schedule`；
- 一个 `task-board` 技能，说明建卡、拆子任务、领取执行与写回结论的顺序。

## 安装

```sh
agh plugins install ./agh-client-ui-task-board-0.4.45.tgz
```

安装后八个工具在任意会话可用，`task-board` 技能随插件注册。

## 数据放在哪

默认是当前工作目录下的 `.agh-task-board/board.json`，因此不同项目的看板互不干扰。
需要固定位置时设置 `AGH_TASK_BOARD_HOME`：

| 环境变量 | 作用 | 默认 |
| --- | --- | --- |
| `AGH_TASK_BOARD_HOME` | 账本目录 | `<cwd>/.agh-task-board` |
| `AGH_TASK_BOARD_TIME_ZONE` | cron 墙钟时区（IANA） | 进程时区 |
| `AGH_TASK_BOARD_SESSION_PERMISSION` | 会话默认权限 | `read-only` |
| `AGH_TASK_BOARD_MAX_SUBTASK_DEPTH` | 子任务层数上限，夹在 1..3 | `1` |

账本损坏时工具返回 `board-unreadable` 并**不覆盖**原文件，先修文件或用另一个目录。

## 卡片与列

列是 `todo` / `running` / `done` / `failed`，另有 `archivedAt` 表示归档。卡片字段：
`title`、`description`、`prompt`、`parentId`、`tags`（最多 8 个，名称 ≤32 字符，`promptPrefix`
≤200 字符）、`permission`、`workspaceId`、`mode`、`model`、`reasoningEffort`、`reuseSession`、
`schedule`。有了执行记录之后，`title` / `description` / `prompt` 冻结，执行目标仍可改（只影响
后续运行）。

`task_board_set_parent` 会拒绝：父卡不存在或已归档、形成环、超出层数上限、卡片还有未结束执行。

子任务继承：不显式指定的 `workspaceId` / `mode` / `permission` / `model` / `reasoningEffort` 都从父卡
继承（连同父卡已获得的人工权限确认）；显式传入的值覆盖继承值。

归档：`archive` 只把这张卡和它的子孙移出看板，祖先留在原地；成员有未结束执行、或落在 `running`
列时拒绝（只有 `todo` / `done` / `failed` 可归档），归档时一并解除被带走卡片的定时计划。
`restore` 连同祖先与子树一起恢复。

## 执行语义与上游的差异

上游宿主自己启动会话，`task_board_run` 能拿到 `sessionId`。AGH 插件没有宿主会话启动器，也没有
看板界面，所以：

1. `task_board_run` 把卡置为 `running`、写入一条执行记录，并把 `prompt`（含标签的 `promptPrefix`）
   返回给调用方；
2. 真正干活的是当前会话或它派出的子 agent；
3. 干完必须用 `task_board_manage` + `action=record-outcome`、`result=succeeded|failed`、
   `initiatedBy=...`（可选 `summary`）写回结论，`done` / `failed` 列才有执行记录支撑；
4. 卡死时用 `action=settle` 把未结束执行记成 `cancelled` 并退回 `todo`；
5. `move-*` 只写列、不伪造执行记录，用于「在别处已经完成」的声明。

权限门保留：卡片 `permission` 高于 `AGH_TASK_BOARD_SESSION_PERMISSION` 时 `run` 返回
`confirmation-required`。上游靠人在界面点确认；本插件没有这个界面，也**不提供**让 agent 自我确认的
工具，只能由部署方调整默认权限，或让用户用 `task_board_update` 把权限降到默认值以内。

## 定时计划

- 5 段 cron（分 时 日 月 周）：日与周同时受限时任一命中即触发（Vixie 语义），周字段 0 与 7 都是周日；
- 一次性 `once` + `at`（毫秒时间戳，必须在未来）；
- `maxRuns` 为计划实际启动的次数上限；一次性计划隐含预算 1；`0` 表示清除上限；
- 时区按 IANA 名称读取墙钟；夏令时跳过的时刻不触发，回拨造成的重复时刻只在前一个时刻触发一次。

AGH 没有宿主 cron，因此规则在**读取看板时**求值：`task_board_list` 的 `dueSchedules` 给出已到点的
规则（`fireable` 表示是否在宽限期内），`task_board_run` + `scheduled=true` 消费一次。只有落在
5 分钟宽限期内的时刻算「到点」；更早的时刻是错过的时刻：一次性计划直接结束
（`endedReason=missed`），cron 规则移到下一个未来时刻并记下 `skippedReason=missed`，两者都返回
`occurrence-missed`。错过就是不跑，绝不迟跑；需要重新开始时用 `task_board_schedule` +
`enabled=true` 重置。手动运行不消耗预算；卡片正在运行时其触发点被跳过且不消耗预算。

## 未搬运的部分

- 侧边栏看板界面与 React 组件：AGH 插件可以向客户端注册槽位与投影，但上游界面依赖宿主客户端
  的 workspace / session 控制器与看板宿主服务，本插件不复制这些组件，也不伪造一个替代界面；
- 与会话执行器耦合的远程主机 run handle、空闲系统睡眠保护、共享看板文件（`.dsh/boards.json`）
  与模型目录联动：它们都需要宿主进程能力，与本包的账本语义无关；
- 上游为看板单独注入给模型的系统提示段落：AGH 侧改为 `task-board` 技能，内容与工具语义一致。

## 许可

Apache-2.0，与上游一致（见 `LICENSE`）。

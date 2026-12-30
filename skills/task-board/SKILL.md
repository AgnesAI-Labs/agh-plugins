---
name: task-board
description: Drive the local task board ledger with the task_board_* tools — plan cards, link subtasks, claim and settle runs, and schedule recurring work.
---

# Task board

看板是一个本机 JSON 账本（默认 `<当前工作目录>/.agh-task-board/board.json`，可用环境变量
`AGH_TASK_BOARD_HOME` 指向别的目录）。它是卡片列、父子链接、执行记录与定时计划的唯一权威；
工具调用要么提交一个完整的新版本，要么什么都不改。

## 什么时候用它

- 用户要一个跨会话可见的待办/任务清单，而不是会话顶部的临时计划时。
- 一件事需要拆成父卡 + 子任务、逐个执行并保留每次执行的结论时。
- 需要「到点再跑」的重复工作（例如每天早上整理一次看板）时。

只需一次性列步骤时，用会话自己的计划工具就够，不必建卡。

## 卡片的字段

| 字段 | 说明 |
| --- | --- |
| `title` | 一行标题，必填且非空 |
| `description` | 给人看的较长说明 |
| `prompt` | 执行时交给执行方的指令；为空时用标题 |
| `status` | `todo` / `running` / `done` / `failed` |
| `parentId` | 父卡 id，存在即为子任务 |
| `tags` | 最多 8 个标签，`name` 最长 32 字符，`promptPrefix` 最长 200 字符 |
| `permission` | `read-only` / `workspace-write` / `danger-full-access` |
| `schedule` | 定时计划：`cron` 或 `once` |

子任务层数受 `AGH_TASK_BOARD_MAX_SUBTASK_DEPTH` 限制，默认 1 层、最多 3 层：默认配置下
「子任务的子任务」会被拒绝。子任务不显式指定的 `workspaceId` / `mode` / `permission` / `model` /
`reasoningEffort` 从父卡继承，连同父卡已获得的人工权限确认。

## 一次完整的工作流

1. `task_board_list` 看现状（列、标签、`dueSchedules`）。
2. `task_board_create` 建卡；需要拆分时先建父卡，再用 `parentId` 建子卡。
3. `task_board_get` 读要动的那张卡的完整内容；改内容用 `task_board_update`。
4. `task_board_run` 领取卡片：它把卡置为 `running`、写入一条执行记录，并把 `prompt` 返回给你。
5. 真正去做那件事（直接做，或用 subagent 做）。做完必须用
   `task_board_manage` + `action=record-outcome`、`result=succeeded|failed`、`initiatedBy=你的名字`
   写下结论——`done` / `failed` 列必须有对应的执行记录，不能用 `move-done` 假装完成。

## 运行语义（重要）

- 上游宿主有「会话启动器」，AGH 插件没有。所以 `task_board_run` 只做两件事：占住卡片、把
  `prompt` 交回给你。真正执行的是当前会话或它派出的子 agent。
- 占用期间卡片停在 `running`，再次 `run` 会被 `run-in-flight` 拒绝；确实卡死时用
  `task_board_manage` + `action=settle` 把它记成 `cancelled` 并退回 `todo`。
- 卡片 `permission` 高于部署会话默认权限（`AGH_TASK_BOARD_SESSION_PERMISSION`，默认
  `read-only`）时，`run` 会返回 `confirmation-required`。AGH 没有看板界面，工具也不能代替人确认：
  要么让用户用 `task_board_update` 把 `permission` 降下来（空字符串清除），要么由部署方调高默认权限。

## 定时计划

- `task_board_schedule` 支持 5 段 cron（分 时 日 月 周，Vixie 语义：日与周同时受限时任一命中即触发）
  与一次性 `once` + `at`（毫秒时间戳，必须在未来）。
- 时区用 IANA 名称（如 `Asia/Shanghai`），省略则用看板的宿主时区。夏令时跳过的时刻不触发，
  回拨造成的重复时刻只在前一个时刻触发一次。
- AGH 没有宿主 cron：规则在**读取看板时**求值。`task_board_list` 的 `dueSchedules` 列出已到点的
  规则（`fireable` 表示是否在宽限期内），用 `task_board_run` + `scheduled=true` 消费一次。
- 只有 5 分钟宽限期内的时刻算到点。更早的时刻是错过的时刻：一次性计划结束
  （`endedReason=missed`），cron 规则移到下一个未来时刻并记 `skippedReason=missed`，两者都返回
  `occurrence-missed`。错过就不跑，绝不迟跑；要重新开始用 `task_board_schedule` + `enabled=true`。
- 达到 `maxRuns` 的规则在看板里自行结束（`endedReason=limit`），手动运行不消耗预算。

## 归档与删除

- `archive` 只把这张卡和它的**子孙**移出看板，祖先留在原地；成员有未结束执行、或落在 `running`
  列时拒绝（只有 `todo` / `done` / `failed` 可归档）；归档时一并解除被带走卡片的定时计划。
- `restore` 连同祖先与子树一起恢复。
- `delete` 只删一张卡：有子任务或有未结束执行时拒绝。

## 结果约定

工具成功时返回 `{ "ok": true, ... }`，失败时返回带 `code` 与 `message` 的 JSON 并把结果标记为
错误。常见 `code`：`task-not-found`、`title-required`、`subtask-depth-exceeded`、`cycle`、
`confirmation-required`、`run-in-flight`、`execution-open`、`card-frozen`、`invalid-cron`、
`not-due`、`board-unreadable`。遇到这些不要重试同样的参数，按 `message` 修正。

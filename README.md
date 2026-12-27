# 任务看板（super-kanban）

AGH 社区插件：把 AI 会话里的交付整理成四列看板卡片，跟踪目标、子任务、证据、验收结论与交付系列。

## 能力

| 工具 | 作用 |
| --- | --- |
| `kanban_board` | 按四档状态分组查看看板（只读） |
| `kanban_task_create` | 建卡：标题、项目、优先级、目标、验收标准、子任务、来源会话 |
| `kanban_task_update` | 推进：状态、进度、下一步、遗留问题、子任务勾选、归档 |
| `kanban_task_accept` | 验收：passed / failed / pending，写入 `acceptedAt`，记录交付系列 |
| `kanban_task_evidence` | 挂证据：类型、摘要、原文引用、事件序号、来源会话 |
| `kanban_task_review` | 复核：待验收、验收未通过、受阻、停滞、缺少下一步、到期跟进、无证据 |
| `kanban_stats` | 统计：状态 / 优先级 / 项目分布、平均进度、验收通过数 |
| `kanban_export` | 导出带 version 的 JSON 备份 |

卡片模型沿用上游 CONTRACT v2 的语义：`goal`、`origin`、`sessions`、`evidence`（含 `quote` 与 `seq`）、
`ai` 研判、`acceptedAt`、`deliverySeries`、`subtasks`、`artifacts`、`lockedFields`、`followUpDate`、
`archived`、`review` 与 `history`。状态四档与 P0–P3 与上游一致。

## 与上游的差异

- 上游以 HTTP 服务（`/super-kanban/api`）承载看板，并直接扫描宿主会话目录。社区插件改用 AGH 原生面：
  工具承载全部读写，`projections` 记录看板活动，`agnes.clientDescriptors` 提供看板面板入口。
- 会话证据由模型在工具调用里显式给出（`session_id` + `seq` + `quote`），插件不读取宿主会话文件。
- 上游的定时扫描、模型研判与跨设备同步未移植：研判结论可由模型通过 `ai` 语义字段与 `kanban_task_evidence` 表达，
  同步交给用户自己的备份流程（`kanban_export`）。

## 数据位置

状态写入宿主报告的会话工作目录下的 `.agh-super-kanban/state.json`（目录名固定，随工作区走），写入走临时文件 + rename，并按日保留 14 天备份；
插件不读写 `AGH_HOME` 或 `~/.agh`，因此不会碰到宿主自身的配置、凭据或其他会话的数据。
损坏的状态文件改名为 `state.json.broken-<时间戳>` 保留，不静默丢数据。

## 安装

`agh plugins add <package.tgz> --yes`，然后在 `agh package status` 里确认插件为 running/ready。

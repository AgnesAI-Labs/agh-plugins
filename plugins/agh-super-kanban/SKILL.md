---
name: super-kanban
description: 用任务看板管理交付：建卡、推进、挂证据、验收与复核，含八个工具的字段说明。
---

# 任务看板（super-kanban）

看板把工作拆成四列卡片：**待办 backlog / 进行中 in_progress / 受阻 blocked / 已完成 done**，
优先级 **P0–P3**。每张卡片记录目标、验收标准、子任务、证据、遗留问题、下一步、跟进日期与验收结论。

## 什么时候用

- 用户一次交付包含多个可验收结果，需要跟踪进度时。
- 会话里已经出现「先做 A 再做 B」「A 已通过、B 受阻」这类状态时，把结论落到卡片上。
- 交付前复核：还有哪些待验收、验收未通过、受阻或停滞的卡片。

## 日常流程

1. **建卡**：`kanban_task_create`。title 必填；有验收条件的写 `acceptance`，有明确目标的写 `goal`。
   自动从会话提取的卡片传 `origin: "auto"`，并在 `creation_source` 记下 rules / llm / manual。
2. **推进**：`kanban_task_update`。改 `status`、`progress`、补 `next_steps`。
   出现风险用 `issue` 登记（进行中会自动转受阻），风险清除用 `resolved_issue` 关闭。
3. **证据**：`kanban_task_evidence`。把会话里的关键结论、工具输出、交付物按
   `kind + quote + seq + session_id` 固定到卡片上，最多 8 条。
4. **验收**：`kanban_task_accept`。`verdict` 为 `passed` 时卡片转已完成、写入 `acceptedAt`；
   `failed` 且卡片已完成时重新打开。发版或多次交付用 `delivery_key` 记录交付系列版本。
5. **复核**：`kanban_task_review`。交付前至少跑一次，处理待验收、验收未通过、受阻、停滞、
   缺少下一步、到期跟进与「已验收但无证据」的卡片。
6. **统计与备份**：`kanban_stats`、`kanban_export`。

## 约定

- 标题写「可验收的结果」，不写动作过程。
- 验收标准要能被第三方核对；没有验收标准的卡片不允许直接验收通过。
- 进度不要手填假值：有子任务时按完成比例计算，状态 done 固定 100。
- 状态改回 backlog 表示重新排队，历史仍保留。
- 看板数据存在会话工作目录的 `.agh-super-kanban/state.json`，按日备份到 `backups/`，导出文件也在那里。

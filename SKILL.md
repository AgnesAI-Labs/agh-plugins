---
name: archive-manager
description: 管理会话归档库的方法论：盘点、检索、预览、归档/恢复/收藏、诊断修复与永久删除的确认纪律。
---

# 会话归档管理

归档 = 把不活跃会话从默认视图收起（只改 `meta.json` 的 `archived` 标志，日志与目录不动），可随时恢复。
永久删除 = 删除整个会话目录，不可恢复。两者不可混用。

## 存储契约

- 根目录：工具参数 `root` > 环境变量 `AGH_ARCHIVE_MANAGER_ROOT` > `<AGH_HOME>/archive-manager`。
- 每个会话一个目录：`sessions/<sessionId>/meta.json` 与 `sessions/<sessionId>/session.jsonl`。
- `meta.json` 字段：`title`、`workspace`、`cwd`、`archived`、`favorite`、`createdAt`、`updatedAt`、可选 `parentSessionId`。
- 变更回执追加到 `<root>/journal.jsonl`（action/ids/reason），便于审计与复盘。

## 固定流程

1. **盘点**：`archive_manager_stats` 看总量与工作区分布；`archive_manager_list` 按状态/收藏/工作区列出目标。
2. **检索**：`archive_manager_search` 在标题与 user/assistant 正文做子串检索，先确认内容再动手。
3. **预览**：批量归档、恢复、收藏、修复一律先 `dryRun: true` / `apply: false`，核对 id 与数量。
4. **执行**：确认后去掉预览标志；归档/恢复/收藏/移动可逆，出现误操作立即反向调用。
5. **诊断**：`archive_manager_diagnose` 报告坏行、缺失 meta、截断末行、孤立子代理；再用 `archive_manager_repair` 修复。
6. **删除**：只对已确认无价值的目标调用 `archive_manager_delete`，`confirm: true`，并在回复中列出被删 id。

## 保护与筛选纪律

- 空闲清理（`olderThanDays`）默认不碰收藏会话；只有明确要求时才传 `includeFavorites: true`。
- 恢复已完成任务前，先检索正文确认不是仍在进行的会话；`state=active` 可排除归档项。
- 跨工作区批量操作使用 `workspace` 收窄，禁止无筛选地对全库归档或删除。
- 跨工作区迁移会话用 `archive_manager_move`（只改 `workspace`/`cwd` 归属，不搬目录、不动日志）；先 `dryRun: true` 核对 id，误移用同样 id 反向移回。
- 单次批量结果里 `未找到` 的 id 不要重试猜测，先 `archive_manager_list` 核对 id。
- 被收藏的会话被手动归档是允许的——收藏保护只作用于自动空闲清理。

## 输出纪律

- 每次操作回复「动作 + 数量 + id 列表 + 是否可撤销」。
- 永久删除必须说明不可恢复，并给出删除前的盘点依据。
- 修复后说明坏行被移动到 `session.recovered.jsonl`，原始数据未删除。

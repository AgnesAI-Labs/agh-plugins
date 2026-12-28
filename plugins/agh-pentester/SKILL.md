---
name: authorized-pentest-workbench
description: 授权渗透测试工作台的使用纪律：目标与交战准则、资产登记、发现复核与报告产出，以及各 task_* 工具的参数速查。
---

# 授权渗透测试工作台 · 使用纪律

本技能只管流程与记录纪律。所有动作都必须落在书面授权范围内的目标上；范围外目标一律不探测、不验证、不记录。

## 1. 开局：先定界，再动手

1. `task_scope_write`：写 `target`、`objective`，尽量补 `authorization`、`inScope`、`outOfScope`、`constraints`。
   - `outOfScope` 是硬边界：命中即停止，不要「顺手看一眼」。
   - `constraints` 记录禁用动作（例如禁止写入 / 删除、禁止压测、限定时间窗）。
2. `task_goal_write`：把本次要达成的可判定结果写成根目标（`G1`）。替换根目标会清空既有意图与事实锚点，只在开局或明确重开时使用。

## 2. 推进：意图 → 事实 → 发现

- `task_intent_write`：每条要验证的假设写一条意图（`I1`、`I2`…），必须挂在根目标下。
- `task_fact_write`：只写已经验证过的事实，`intentId` 必须是真实存在的意图 id。
  - 事实要能给出来源：命令、请求、响应片段或文件位置，写在 `evidence`。
  - 不要把猜测、道听途说或工具默认输出写成事实。
- `task_board_overview`：随时回看总览，判断是否还在主线上。

## 3. 资产

- `task_asset_write`：批量登记 `root` / `sub` / `host` / `svc` / `site` / `endpoint`。
  - `parent` 用于搭拓扑，必须是同批次或已登记的资产取值。
  - 同一 `type` + `value` 重复登记会合并，不会产生重复条目。
- `task_asset_query`：按类型过滤，或用 `query` 子串搜索取值 / 备注 / 来源。

## 4. 发现与复核

- `task_finding_write`：`title` 与 `severity` 必填，且必须给出 `command`、`location`、`poc` 之一作为可复现证据。
  - 标题保留 SSRF / XSS / SQLi / IDOR / RCE 等专业名词原样，不要意译。
  - 发现初始状态为 `reported`，不会自动进入报告。
- `task_finding_review`：状态机严格单向：
  - `reported` → `reviewed` 或 `rejected`
  - `reviewed` → `confirmed` 或 `false_positive`
  - 必须写 `reason`；复核不改写原始证据。
- `task_finding_query`：按 `id` 或 `status` 查看详情，确认当前状态再决定下一步。

## 5. 凭据

- `task_credential_write`：登记 `kind` / `username` / `secret` / `asset` / `note`，返回脱敏值。
- `task_credential_query`：只返回元数据与脱敏值（前 2 位 + 长度）。
- 明文凭据不要写入报告、黑板事实或对话摘要；只用于范围内验证。

## 6. 报告

- `task_report_write`：至少有一条 `reviewed` 或 `confirmed` 的发现才允许写入，正文原样保存。
- 报告结构建议：范围与授权 → 方法 → 资产概览 → 发现（按严重度排序，每条含证据与修复建议）→ 未决问题。
- `task_report_read`：读回已保存正文与引用发现清单。

## 7. 记录纪律

- 一次只推进一个意图；意图没有结论时写事实说明「未证实」，不要硬凑发现。
- 工具报错时先读错误文本：缺范围、缺意图、缺证据都会给出明确提示，按提示补齐而不是绕过。
- 所有状态按会话隔离，保存在 `AGH_PENTESTER_DATA_DIR`（缺省为系统临时目录下的 `agh-pentester-store`）。落盘失败时结果里会明确提示，此时状态只在当前进程内有效。

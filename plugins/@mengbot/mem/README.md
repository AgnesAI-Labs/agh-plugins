# 记忆核心（Memory Eternal）· AGH 社区插件

把上游本地记忆插件的模型侧能力搬到 AGH：知识是**本机的普通 Markdown 卡片**，可编辑、可
grep、可 git 管理；模型通过工具按需召回，写卡默认停在待审状态，由人批准后才算正式记忆。

## 工具

| 工具 | 作用 | 权限 |
| --- | --- | --- |
| `memory_vault_recall` | 检索知识卡（中文 bigram + BM25，零模型调用） | 只读 |
| `memory_vault_write` | 新建知识卡，状态固定 `pending`；正文相似度 ≥0.62 时不重复建卡 | 写 |
| `memory_vault_review` | `list` 待审卡，`approve` / `reject` 指定卡 | 写（只改 status / updated） |
| `memory_vault_stats` | 库路径、数量与体积、状态与类型分布、最近更新 | 只读 |
| `memory_vault_note` | 会话级草稿：`replace` / `append` / `clear` / `read`，200 行 / 24KB 上限 | 写 |

附带两个技能：`memory-vault-recall`（召回、沉淀与审核红线）和 `memory-vault-open`（直接维护卡片的
方法与目录结构）。

## 存储位置

- 默认：`$AGH_HOME/memory-vault`（`AGH_HOME` 未设置时为 `~/.agh`）。
- 想换盘或放进同步目录：设置 `AGH_MEMORY_VAULT` 为绝对路径。
- 会话草稿单独放在 `$AGH_HOME/memory.working/`，不会进入知识库，也不会被召回。

卡片按主题目录存放（`02-Projects`、`03-Knowledge`、`08-Mistakes`、`09-Core` 等），每张卡是
frontmatter + 正文的 UTF-8 Markdown：

```markdown
---
formatVersion: 1
kind: project
title: 本机索引选 SQLite 而不是 Postgres
tags: [sqlite, storage]
created: 2026-01-02T03:04:05.000Z
updated: 2026-01-02T03:04:05.000Z
status: pending
visibility: private
source: agh-memory_vault_write
---

# 本机索引选 SQLite 而不是 Postgres

理由、适用范围与代价。
```

`status` 为 `pending` / `approved` / `rejected`；`visibility` 只表达共享意图，本包不会把任何
内容发布到外部。

## 审核红线

`memory_vault_write` 写出的卡一律是 `pending`，没有绕过审核的开关。只有人执行
`memory_vault_review action=approve path=...`（或亲手改 `status` 字段）之后，这张卡才算正式记忆。
召回结果会明确标注待审卡，请把它们当作未定稿内容引用。审核只改 `status` 与 `updated`，
不删除正文；`reject` 同样保留文件。

## 与上游的差异

上游插件的 Web 设置面板、知识图谱页面、SQLite/向量索引、自动沉淀钩子、云端同步与多宿主
空间属于宿主客户端或内置服务能力，社区插件无法表达。本包保留「本地 Markdown 是唯一真源」
这一核心，用工具调用替代页面操作：

- 自动沉淀 → 由模型在对话收尾时主动 `memory_vault_write`（技能里写明了何时该写）。
- 图形审核中心 → `memory_vault_review` 与直接编辑文件。
- 统计 / 图谱 → `memory_vault_stats` 与目录本身。
- 语义（向量）召回 → 未包含；检索是纯词法的，不需要任何外部嵌入端点。

目录不可读、不可写或参数非法时，工具返回具体原因和下一步，而不是抛出异常。

## 许可

MIT，见 `LICENSE`。上游项目：`EternalNight996/memory-eternal`。

---
name: mnemon
description: 跨会话持久记忆的使用规范：先 recall 再回答，值得长期保留的结论才 remember，候选关系仅在有真实语义或因果时 link。
---

# Mnemon 持久记忆

## 何时使用

- 用户提到「之前说过」「上次的决策」「你记得吗」，或任务依赖既往偏好、约定、排障结论时：先 `mnemon_recall`。
- 本次会话产生了值得跨会话保留的决策、事实、洞察或偏好：用 `mnemon_remember` 写入。
- 检索结果里出现 `causal_candidates` / `semantic_candidates`，且确有真实因果或语义关系：用 `mnemon_link` 建边。

不要为了「看起来完整」而机械写入：临时状态、可从代码或文档直接读到的事实不需要记忆。

## 写入规范

- `mnemon_remember` 的 `content` 写成独立可读的事实句，最多 8000 字符。
- `category`：`preference`（偏好）· `decision`（决策）· `insight`（洞察）· `fact`（事实）· `context`（上下文）。
- `importance` 取 1-5；影响衰减速度。长期有效的架构决策用 4-5，短期上下文用 1-2。
- `entities` 用逗号分隔实体名，便于实体图关联。
- 绝不写入口令、令牌、私钥或个人敏感信息。
- 记忆被取代时：先写入新事实并确认，再显式执行 `forget`（本插件不提供删除工具，需在终端运行 `mnemon forget <id>`）。

## 检索与建边

- `mnemon_recall`：走向图遍历并可选向量融合；`intent` 可取 `WHY`（原因）、`WHEN`（时间）、`ENTITY`（实体）、`GENERAL`（中性）。不确定时省略，让引擎自动判定。
- `mnemon_search`：纯检索，不做意图图遍历；适合精确关键词查证。
- `mnemon_link`：`type` 取 `causal`、`semantic`、`temporal`、`entity`，`weight` 0-1。关键词重合不代表语义相关，候选必须逐条判断。
- 引用记忆内容时保留其原始语言，并说明来自哪条记忆或哪次检索。

## 失败处理

- 未安装 `mnemon` 可执行文件时，工具自动改用插件内置的本地记忆引擎（`mode: builtin_fallback`），结果照常可用；回复中说明本次由内置引擎产生，安装 CLI 后自动切回。
- 工具超时或非零退出：把原因告诉用户；不要反复重试同一调用。
- 内置引擎与 CLI 使用不同的存储文件（`<dataDir>/agh-memory/<store>.json`），不要把两者的记忆数量直接比较。

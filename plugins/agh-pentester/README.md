# agh-pentester

授权渗透测试工作台：42 个工具 + 5 个技能，覆盖黑板协作、资产与主体、发现复核、凭据、攻击图、端点门禁、OOB canary、HTTP 证据、报告，以及跨任务的全局资产库、变量、知识库与拦截规则网关。

## 工具面（42）

| 分组 | 工具 |
|---|---|
| 黑板（5） | `task_board_overview`、`task_board_read`、`task_goal_write`、`task_intent_mutate`（CAS 状态机）、`task_fact_write`（1–30 条批量） |
| 资产与主体（6） | `task_asset_write`、`task_asset_query`、`task_asset_publish`、`task_screenshot_save`、`task_identity_write`、`task_identity_query` |
| 发现（5） | `task_finding_write`、`task_finding_query`、`task_finding_review`、`task_finding_mark_fixed`、`workspace_finding_list` |
| 凭据（2） | `task_credential_write`、`task_credential_query` |
| 报告（2） | `task_report_write`、`task_report_read` |
| 攻击图 / 端点 / 证据（5） | `task_attack_graph_write`、`task_attack_graph_query`、`task_endpoint_classify`、`make_http_screenshot`、`version` |
| OOB（2） | `oob_canary_create`、`oob_canary_poll` |
| 全局资产（3） | `global_asset_list`、`global_asset_remove`、`global_asset_move` |
| 全局变量（2） | `global_var_query`、`global_var_set` |
| 知识库（3） | `global_knowledge_query`、`global_knowledge_propose`、`global_knowledge_feedback` |
| 拦截规则（5） | `global_rule_list`、`global_rule_upsert`、`global_rule_remove`、`global_rule_scope`、`global_rule_test` |
| 跨任务报告（1） | `global_report_read` |
| 预设可见性（1） | `global_preset_scope`（list / set / clear / activate / deactivate） |

## 技能（5）

`api-recon`（含 reference.md 与 scripts/ 侦察脚本）、`pentester-tools`（工具参数速查）、`custom-tool-pack`（工具包规范与校验脚本）、`corzex-pentest-mcp`、`playwright-mcp`（含 references/）。

## 与上游的差异（如实说明）

- **浏览器面板**：`client/` 随包交付，`agnes.clientDescriptors` 指向 `./client/agnes.client.json`；插槽 `sidebar.panellist`（六页签工作台）与 `conversation.session.header.utilities`（头部入口）由浏览器模块用 `ctx.slots.inject` + `ctx.slots.register` 注册，宿主侧同时注册 `pentester.workbench` 投影与 `status.line` 摘要行。面板数据来自 `pentester.workbench` 投影：汇总本进程内所有会话的目标、资产、发现、凭据、报告标题、规则与知识计数，并给出当前激活的预设；`status.line` 摘要行同源。没有会话数据时显示明确空状态并标注对应查询工具，不伪造计数。
- **预设可见性**：内置五个预设配置（asset-recon / pentest / code-audit / general / review），每个包含工具前缀、技能名与 MCP 服务器三份可见性清单；`global_preset_scope` 支持 list / set / clear / activate / deactivate。激活写入**当前会话**状态，`guardGate` 只在该会话内拒绝未列入预设的工具调用（`global_preset_scope` 与 `version` 除外），预设外会话不受影响。技能与 MCP 清单是可见性契约（供面板与 `global_preset_scope list` 读取），宿主未提供按会话切换技能/MCP 的接口，因此不宣称强制。上游 patch 形式（注入宿主插件 id 的 YAML）不随包提供：本包只暴露 `ext:agh-pentester/main`，无法提供那些宿主插件 id。
- **MCP**：随包携带 HackerOne MCP 服务器（`mcps/hackerone/`），`mcp.example.json` 提供默认停用的 stdio 服务器模板（凭据走 `${H1_API_TOKEN}` / `${H1_API_USERNAME}` 占位），把其中的 `hackerone` 条目加入宿主 MCP 配置即可启用，步骤见 `MCP-SETUP.md`；包根不放 `mcp.json`，因为该文件与 `clientDescriptors` 同时存在会让打包器按 MCP 源处理并拒绝打包。
- **不提供**：宿主任务预设注册（patch 注入）、profile 补丁改写、自定义工具包 Worker/Isolate 隔离、宿主 SQLite 索引与 Typert 线协议；这些依赖宿主进程专有设施。

## 拦截网关

`global_rule_*` 维护 `block` / `approve` / `allow` 规则；每个工具的 handler 之前执行匹配（regex 或 contains，作用于工具名与参数 JSON）：`block` 命中即拒绝；`approve` 命中进入**待人工确认**并拒绝执行（社区插件面没有宿主审批弹窗接口，因此不会自动放行）；`allow` 直接放行。`global_rule_test` 与实际执行使用同一判定。

## 存储与权限

- 根目录：`AGH_PENTESTER_DATA_DIR`，缺省 `~/.local/share/agh-pentester`；不使用系统临时目录。
- 目录 `0700`，状态 JSON、知识库 JSONL 与全局文件均为 `0600`（写入后显式 chmod）。
- 凭据明文只写入任务状态文件，查询工具只返回脱敏值（前 2 位 + 长度）。
- 落盘失败时保留内存态并在结果中说明。

## 合规

仅用于经明确书面授权的渗透测试、安全评估与靶场演练。使用者自行承担越权使用导致的后果。

---
name: api-recon-playbook
description: 资产与 API 侦察流程：静态资源、路由映射、运行时采集与权限树整理，以及产出如何回写工作台资产与发现。
---

# 资产与 API 侦察流程

目标：在不触发破坏性动作的前提下，把「有哪些入口、入口需要什么权限」整理成可复核的资产与事实。

## 1. 静态侦察

1. 抓取页面与脚本，记录每个站点、子域、端点：
   ```sh
   curl -sS -D headers.txt -o page.html https://TARGET/
   ```
2. 从 HTML / JS 中提取路由、接口前缀与参数名：
   - 相对路径、`/api/...` 形式的字符串常量；
   - 打包文件里的 `fetch(`、`axios.`、`baseURL` 等调用点。
3. 每发现一个入口就登记：
   - `task_asset_write` 写 `endpoint`，`parent` 指向所属 `site` 或 `host`；
   - 需要解释的判断写成 `task_intent_write` 的意图，验证后再写事实。

## 2. 路由映射

把入口按「方法 + 路径 + 鉴权要求」整理成表，再挑选验证顺序：

- 先无鉴权入口，再低权限入口，最后高权限入口；
- 同一前缀下的入口归到同一意图，避免意图碎片化；
- 只做只读请求（GET / HEAD / OPTIONS）；写操作需要显式授权，并在 `constraints` 里说明。

## 3. 运行时采集

若需要浏览器侧证据（前端路由、懒加载接口、鉴权头构造）：

- 只采集与授权目标相关的请求；
- 记录请求方法、路径、状态码与关键响应头，作为事实的 `evidence`；
- 不保存 Cookie、Token 原文到事实或报告，凭据走 `task_credential_write`。

## 4. 权限树整理

用资产与事实拼出「身份 → 可访问入口 → 敏感操作」的树：

- 每个身份一条事实，列出可访问与不可访问的入口；
- 越权判断必须有对照证据（同一请求在两个身份下的状态码 / 响应体差异）；
- 结论升级为发现时，按 `task_finding_write` 的证据要求写清 `command` 或 `location`。

## 5. 回写工作台

- 资产：`task_asset_write`（`type` 用 `root` / `sub` / `host` / `svc` / `site` / `endpoint`）。
- 事实：`task_fact_write`，`kind` 用 `port` / `service` / `http` / `identity` / `config` / `vuln` / `info`，`evidence` 必填来源。
- 发现：先 `task_finding_write`（reported），再 `task_finding_review`。
- 收尾：`task_board_overview` 自检主线，`task_report_read` 确认报告可以引用哪些发现。

## 6. 边界

- 不扫描 `outOfScope` 条目，不对第三方域名做任何请求。
- 不做压测、不批量爆破、不写入目标系统，除非 `constraints` 明确允许且属于授权范围。
- 侦察产物只写本工作台的会话存储；不要写入目标系统的任何位置。

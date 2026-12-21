# Argo 阿尔戈（AGH 插件）

把 [Argo](https://github.com/taxueseek/argo) 的多源检索能力接进 AGH：14 个原生工具、
一个只读接入自检工具，以及 `argo-research` 多轨取证技能。

上游包是原宿主的插件：它同时注册原生工具、宿主 `web_search` / `web_fetch` provider
接缝、子代理编排（`wide_research`）和浏览器工作台。AGH 的表面是 `tools` / `skills` /
`hooks` / `services` / `providers` 等，没有可替换检索 provider 的接缝、没有子代理编排、
插件也不自带浏览器面板，因此本包保留可移植的核心：

| 上游能力 | 本包处理 |
| --- | --- |
| 14 个 argo 原生工具（名称 / 说明 / 参数 schema / 参数白名单） | 原样保留，走 `ctx.tools.register` |
| `web_search` / `web_fetch` provider 接缝 | 不可移植：AGH 没有替换宿主检索 provider 的接缝。改用 `argo_search` / `argo_fetch` 工具 |
| `wide_research` 子代理编排 | 改写成 `argo-research` 技能：由当前宿主代理自己执行「规划轨道 → 逐轨检索 → 信源账本 → 汇总」 |
| `argo_research` 长时编排 | 上游原生工具面本就不含它（分钟级编排会撞 60s 进程超时），MCP 全量面才有 |
| 浏览器工作台 `/argo`、设置页、划词浮层 | 不可移植：AGH 插件不能注入浏览器面板与设置弹窗 |
| 密钥写入宿主凭证库 | 不可移植：改为只转发 `keyRefs` 里、且已在宿主环境变量中存在的名字 |

## 安装与前置

- Node.js 18+（默认用 `npx` 拉起 argo 包）
- 指向本机 argo 入口时需 Python 3.9+ 与 PyYAML
- argo 令牌 / 引擎 key 按需放进环境变量；插件只把 `keyRefs` 白名单里已存在的名字
  转发进子进程，不读密钥文件、不落盘、不打日志

默认入口：`npx -y github:taxueseek/argo call <tool> <json>`；入口参数里出现
`mcp_server.py` 时自动改用 `--call`。可用配置覆盖：

```json
{
  "command": "npx",
  "args": ["-y", "github:taxueseek/argo"],
  "tools": ["argo_search", "argo_fetch", "argo_code", "argo_evidence", "argo_clarify", "argo_crawl"],
  "timeoutMs": 60000,
  "maxChars": 24000,
  "keyRefs": ["DEEPSEEK_API_KEY"],
  "argoEnv": ["ARGO_MODE=auto"]
}
```

`tools` 可换成任意已实现的 argo 工具名（共 14 个）；`argoEnv` 一行一个 `KEY=VALUE`。

## 工具

默认启用 6 个规范工具：

- `argo_search`：统一搜索（网络 / 社交 / 招聘 / 本机），多引擎融合，支持时间与域名过滤
- `argo_fetch`：正文抓取与提取（多级降级，遇反爬自动升级）
- `argo_code`：代码 / 仓库 / 库搜索
- `argo_evidence`：对已有结果做证据互证
- `argo_clarify`：术语与实体消歧
- `argo_crawl`：站点爬取

按需开启的长尾工具：`argo_local_search`、`argo_local_read`、`argo_recompute`、
`argo_screenshot`、`argo_preflight`、`argo_answer`、`argo_watch`、`argo_cite`。

自检工具 `argo_doctor`（只读、不联网）报告入口命令与参数、入口是否可执行、启用的
工具、超时与返回上限、已转发的凭证名（只有名字，没有值）。

## 工具元信息

- `argo_doctor`、`argo_local_read` 声明只读：前者不联网，后者只读本机白名单文件。
- 其余工具会启动 `npx` 子进程（可能写包缓存、触发下载）并消耗第三方额度，因此不声明
  `isReadOnly`；`isOpenWorld` 为真，因为它们的结果来自外部系统。
- `argo_recompute` 会执行脚本，声明 `isDestructive` 且非并发安全。

## 失败行为

入口不可执行、进程超时、非零退出、返回空内容都转成 `isError: true` 的可读中文文本，
不抛未捕获异常，不把密钥或命令行原样回显。检索结果属于不可信外部内容。

## 许可

Apache-2.0，随包附 `LICENSE`（与上游一致）。

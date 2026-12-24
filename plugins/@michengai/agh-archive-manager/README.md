# 归档管理器（AGH 插件）

把不活跃的会话存档、恢复、收藏、检索与永久删除，并诊断、修复损坏的会话日志。
本插件是社区转换版：源包是上游宿主的 Web 界面插件（侧栏图标、设置页卡片、工作区右键菜单），
AGH 宿主不提供该 Web 客户端 UI 面，因此这里保留其可移植的领域能力，全部实现为模型可调用的工具，
UI 面板的筛选/预览/批量撤销纪律写进随包技能 `archive-manager`。

## 工具

| 工具 | 作用 | 只读 |
| --- | --- | --- |
| `archive_manager_list` | 按状态、收藏、工作区、关键词列出会话 | 是 |
| `archive_manager_search` | 标题与正文全文子串检索，返回命中片段 | 是 |
| `archive_manager_stats` | 会话总数、归档数、收藏数、体积、工作区分布 | 是 |
| `archive_manager_diagnose` | 损坏 meta、坏 JSON 行、截断日志、孤立子代理诊断 | 是 |
| `archive_manager_archive` | 归档会话（按 id / 工作区 / 空闲天数），可 `dryRun` | 否（可逆） |
| `archive_manager_restore` | 恢复归档会话（id 列表或 `all`） | 否（可逆） |
| `archive_manager_favorite` | 收藏 / 取消收藏 | 否（可逆） |
| `archive_manager_repair` | 重建 meta、坏行移出到 `session.recovered.jsonl` | 否 |
| `archive_manager_delete` | 永久删除会话目录，必须 `confirm: true` | 否（不可逆） |

## 存储

- 根目录：工具参数 `root` > `AGH_ARCHIVE_MANAGER_ROOT` > `<AGH_HOME>/archive-manager`。
- 结构：`sessions/<sessionId>/meta.json`、`sessions/<sessionId>/session.jsonl`、`journal.jsonl`。
- 日志每行一个 JSON 对象，支持 `{"role":"user","content":"…"}` 与 `{"type":"message","message":{…}}`
  两种形状，正文可为字符串或 `[{type:"text",text:"…"}]` 分段数组。
- 归档只改 `meta.json` 的 `archived` 标志，不移动、不删除日志；永久删除才移除整个目录。

## 安装

```sh
agh plugins add <packed-package.tgz>
```

## 许可

Apache-2.0。

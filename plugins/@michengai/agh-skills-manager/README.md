# Skills manager for AGH

统一的技能管理工具：跨 AGH 全局/项目根、自定义来源、工作区与第三方 Agent 目录盘点技能，
并支持分类与备注、社区目录发现安装、GitHub 仓库批量安装与更新审阅、备份回滚，以及导入、
回收、恢复与永久删除。原项目是浏览器设置面板插件，AGH 社区插件没有 Web 插槽表面，因此这里
保留可持久化的领域能力，以 AGH 原生工具形式提供，不再依赖宿主 Web 路由与前端渲染。

## 技能根目录

- 全局：`$AGH_HOME/skills/<name>/SKILL.md`（未设置 `AGH_HOME` 时为 `~/.agh/skills`）
- 项目：`<当前工作目录>/.agh/skills/<name>/SKILL.md`
- 自定义来源：`skills_sources` 注册的任意目录
- 工作区：`skills_workspaces` 注册的 `<path>/.agh/skills`
- 第三方 Agent 目录（只读）：`~/.claude/skills`、`~/.codex/skills`、`~/.copilot/skills`、
  `~/.cursor/skills`、`~/.windsurf/skills`、`~/.qoder/skills`、`~/.trae/skills`、
  `~/.agents/skills`、`~/.gemini/skills`

启用状态、分类、备注、来源与安装记录保存在 `$AGH_HOME/state/skills-manager.json`，回收站位于
`$AGH_HOME/trash/skills-manager/<id>/`，备份位于 `$AGH_HOME/backups/skills-manager/`。
任何工具都不会改写不是自己创建的外部技能文件。

## 工具

| 工具 | 说明 |
| --- | --- |
| `skills_list` | 列出全部根的技能，含描述、启用状态、分类、备注与 Token 估算 |
| `skills_detail` | 读取单个技能的前置元数据、正文、分类、备注与安装来源 |
| `skills_set_enabled` | 按技能、来源根或分类记录启停状态，不改动技能文件 |
| `skills_create` | 在可写根目录新建技能目录与 `SKILL.md` |
| `skills_import` | 从目录、单个 `SKILL.md` 或 ZIP 包导入，不覆盖已存在技能 |
| `skills_trash` / `skills_restore` | 连同来源与分类信息回收，校验根目录后恢复 |
| `skills_purge` | 永久删除回收站条目，需显式 `confirm: true` |
| `skills_discover` | 搜索 ClawHub 与 skills.sh 社区技能目录 |
| `skills_catalog_install` | 安装所选社区技能并记录目录来源 |
| `skills_categories` | 分类的增删改排序、技能分配/移动与整分类启停 |
| `skills_note` | 读取、设置或清除技能备注 |
| `skills_sources` / `skills_workspaces` | 管理自定义来源目录与项目工作区 |
| `skills_repos` | 订阅、刷新（星标数）或取消订阅 GitHub 技能仓库 |
| `skills_repo_install` | 批量安装仓库技能，增量模式跳过已存在技能 |
| `skills_repo_updates` | 对比已安装提交与远端提交，展示增量文件差异 |
| `skills_backup` | 备份技能、列出备份或回滚 |
| `skills_entry` | 读取或设置入口位置与侧边栏显示 |

## 安全边界

- 只写全局根、项目根、自定义来源、工作区根、状态文件、回收站与备份目录；第三方 Agent 目录只读。
- 导入、回收、恢复都不覆盖同名技能，冲突或目录越界时返回可读错误文本。
- 社区目录与仓库工具会访问网络；不可达时返回可读错误文本，不中断会话。
- 工具结果统一返回 `{ content: [{ type: "text", text }] }`，失败时附带 `isError: true`。

## 许可证

Apache-2.0，见 `LICENSE`。

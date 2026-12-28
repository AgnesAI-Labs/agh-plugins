<p align="center">
  <img src="assets/logo.svg" width="96" alt="plugin market logo">
</p>

# 插件市场（社区插件目录）

在对话里逛公开的社区插件目录：搜到合适的插件、看清它做什么，并看清它到底能不能装进 Agnes。右侧栏面板与三个检索工具只读；安装只有在 `market_install` 通过 `agnes` 清单校验后才会执行，并会改动机器环境。

## 它做什么

注册一个右侧栏市场面板（`sidebar.right.pane.tab` 槽位）、四个工具和一份技能：

1. `market_search`：用关键词或分类在公开目录（format-1 `index.json`）里找插件，支持按 stars、下载量或名称排序，返回最新 SemVer 版本、分类、热度、一句话说明、安装目标和仓库。
2. `market_plugin`：打开单个条目，读中英文说明（条目用 `zh-CN`/`en-US` 等 BCP-47 标记时自动归一到 `zh`/`en`）、最新版本、仓库、目录页、热度与安装目标。
3. `market_categories`：列出目录分类和每个分类的条目数，方便按分类浏览。
4. `market_install`：先跑 `agh package inspect` 确认条目带 `agnes` 清单，通过后再 `agh plugins add`，最后用 `agh plugins list` 验证；校验不通过就拒绝安装。这是会改动机器环境的工具（`isDestructive: true`），支持 `dryRun` 只校验不安装。
5. `plugin-market` 技能：从「搜到」到「确认能装、装好、验证」的完整步骤。
6. 右侧栏市场面板：搜索、分类筛选、收藏（本地保存）、查看条目与安装目标；面板只读，安装命令交给上面的工具或用户自己执行。

目录每次现场读取公开 JSON（缓存十分钟），不内置快照——对每天都在增长的目录来说，旧快照给的是错的答案。

## 版本与安装目标怎么取

- 版本按 SemVer 取最高，不看数组顺序，预发布版本低于同号正式版；没有合法版本的条目直接丢弃。
- 热度先读 `metadata.sortKeys.stars` 与 `metadata.sortKeys.downloads`；该目录的公开索引还同时给出同值的 `github_stars` 与 `downloads_30d`，作为回退，所以两种写法都能显示热度。
- 条目名按上游 `NPM_NAME_RE` 校验：`../bad`、`-x` 这类非法名整条跳过，不会被当成安装目标。
- 最新版本是 npm 包时，安装目标是包名；只有 git 源时，安装目标是钉住 commit 的
  `git+https://…#<commit>[&path:/<子目录>]`，不会编一个不存在的包名。

## 能装进 Agnes 吗

目录面向另一个宿主，条目不是 Agnes 包。Agnes 包必须带 `agnes` 清单，所以先校验再安装：

```sh
agh package inspect <安装目标>   # 必须显示 agnes 清单
agh plugins add <安装目标>       # 校验通过、且用户同意后再执行
agh plugins list                 # 装完确认真的一行在、且已启用
```

校验不通过就说明该条目在 Agnes 上跑不了，并给出仓库地址；不要装，也不要改一个包名硬装。

## 界面与变更

右侧栏的「插件市场」面板对应上游的可视化市场：搜索、分类、条目详情与收藏（收藏存在浏览器本地）。面板只读。

`market_install` 只做一件事：先 `agh package inspect` 校验条目带 `agnes` 清单，通过后 `agh plugins add <target> --yes`，再 `agh plugins list` 回读状态。它不更新、不启用/停用、不切换主题，也不做备份/恢复——这些上游动作没有对应的插件 API，仍由用户自己执行宿主命令。条目名必须精确匹配：给的是片段就只返回候选，不会安装。

## 出错时

- 目录站打不开、超时或返回非 JSON：工具会说明是哪一个环节失败、大概原因和下一步（重试 / 检查代理 / 直接去目录站看）。
- 搜索无结果：会给出目录总量与格式版本，并建议换更短的关键词或按分类浏览。
- 条目没有 npm 包：只给出钉住 commit 的 git 安装目标与仓库地址。

## 与上游的关系

本包由上游 1.89.1（MIT）的可视化插件市场转换而来。上游往宿主自带的 Web 服务器挂 HTTP 路由、注入前端界面、写 profile 状态并开关宿主插件；这些都不属于社区插件的表面，因此这里保留可以独立成立的部分——公开目录的检索、条目阅读、右侧栏市场面板，以及「这个条目能不能装」的判断依据——并把安装收进带清单门禁的 `market_install`。目录的 URL、字段名与版本排序保持不变；条目名按上游规则校验，非法名整条跳过；热度多了一条同值回退键的说明，其余语义不变。

明确未移植的上游表面（不假装等价）：

- **AI 搜索/推荐**（`src/accelerate.ts`、`src/agents.ts`）：用宿主自己的模型做一次判断式挑选；本插件只做确定性的关键词与分类检索，不调用模型。
- **评论与诊断面板**（`src/client/CommentsModal.tsx`、`src/client/Diagnostics.tsx`）：依赖上游的 GitHub Discussions 与宿主诊断数据，Agnes 侧没有对应数据源。
- **更新、启用/停用、主题切换、备份/恢复、收藏的云端同步**：改动机器或 profile，本插件只提供安装门禁与本地收藏，其余交给宿主命令与用户决定。

上游作者与贡献者的版权声明见 [LICENSE](LICENSE)。

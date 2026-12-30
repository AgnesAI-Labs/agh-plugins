# 集市工作坊 / Market workshop

一个 Agnes Harness 社区插件：在配置档里增加一个「集市工作坊」页面，浏览精选、皮肤、宠物、社区插件与预设，并把资产装进调用方指定的目录。

This package converts the upstream workshop browser card and its loopback install gateway into AGH plugin surfaces:

| Upstream | Here |
| --- | --- |
| card with five tabs (editor picks, skins, pets, plugins, presets) | declared `homeEntries` page (`client/agnes.client.json` + `client/index.js`), same five tabs |
| loopback HTTP gateway (`/api/market/install-*`) | host tools `market_catalog`, `market_plan`, `market_install` |
| manifest -> plan -> atomic staging -> provenance | `lib/plan.mjs` + `market_install` |
| one-click install through the plugin manager | per-card install action that validates the entry, copies the exact `market_install` / `market_plugin_resolve` call and shows it in the page status line |

## 工具 / Tools

- `market_plan` — 纯本地校验：类型、id、文件路径，返回计划表（文件、安装路径、集市来源）。不联网、不写盘。只接受带文件清单的 skin / pet / preset。
- `market_catalog` — 读取集市清单：`skin`、`pet`、`preset` 三种资产，`plugin`（社区插件）与 `picks`（编辑精选）。返回 id、版本、文件数、spec 与作者。
- `market_plugin_resolve` — 校验社区插件的安装规格（npm 名称加可选版本），返回规范化 spec、包名与版本；安装交给宿主插件管理器。
- `market_install` — 下载一个资产：写入同卷临时目录、逐文件 sha256、原子改名、写 `market.provenance.json`。`root` 必须由调用方给出绝对路径；本包不读取任何主机环境变量或用户主目录。

## 安装位置

```
<root>/skins/<id>/...
<root>/pets/<id>/...
<root>/agent-presets/<id>/...
```

`market.provenance.json` 记录 `version`、`source`、`kind`、`id`、`installedAt` 与每个文件的 sha256。

## 页面能力 / Page behaviour

- 打开页面即并行读取四类清单（皮肤、宠物、插件、预设）、`/manifest/editor-picks.json`、`/api/stats` 与 `/api/npm-downloads`，「刷新目录」重复同一组读取；清单不可达时显示空状态与重试提示。
- 字段沿用上游清单契约：`id`、`name`/`nameEn`/`displayName`、`description`/`descriptionEn`、`rank`、`version`、`preview {light,dark}`、`previews`、`spritesheet`、`category`/`subcategory`、`npm`、`repo`、`tags`。
- 统计沿用上游响应：`/api/stats` 为 `{skin,pet,plugin,preset,installs:{kind:{id:count}}}`，每张卡显示 `赞 <votes>` 与 `安装 <count>`；`/api/npm-downloads` 为 `{downloads:{包名:次数}}`，按清单里的 `npm` 包名取数并显示为 `npm 近 30 天 <n>`。
- 排序与站点一致：先按票数降序，再按清单 `rank`（缺省排后）；分类词表沿用 `categories.ts`。
- 点赞按设备计：以匿名设备指纹提交 `POST /api/like`（`kind`、`asset_id`、`device_fp`），先乐观加一，成功用响应里的 `votes` 覆盖，失败恢复原值并在状态行说明；同一设备不重复计票。
- 卡片标题在清单给出 `repo` 时链接到源码仓库（皮肤与插件另显示「源码仓库」）；每张卡片都有「预览」动作：皮肤打开 `preview.html?skin=<id>&theme=light&chrome=0` 试穿器，其余类型打开工坊站点；清单提供的相对预览图（`preview.light`/`preview.dark`/`previews`/`spritesheet`，如 `a.png`、`idle.gif`）按集市源解析为绝对地址。
- 计数标签随语言切换：中文 `安装 N` / `npm 近 30 天 N` / `赞 N`，英文 `N installs` / `npm N last 30d` / `Like N`；安装数大于 0 时才显示，npm 下载数只在清单给出 `npm` 包名时显示。
- 页面不设置客户端请求超时：发布清单约 190 KiB、慢链路实测 68.5 秒，固定 8 秒截止会把健康站点显示成离线（上游 #1941）；失败由网络层自行报错并显示离线状态。
- 「复制全部安装指令」一次写出当前屏幕内所有条目的安装调用；每张卡片的复制结果直接渲染在卡片上。

## 已知边界 / Known limits

- 页面无法访问宿主文件系统或工具面（作者参考明确：浏览器没有 `ctx.tools.invoke`），因此安装动作是把校验过的完整 `market_install` / `market_plugin_resolve` 调用交给会话执行，按钮如实标为「复制安装指令」，不声称已经写入。
- 社区插件（`plugin` 标签）由 npm 规格安装，属于宿主插件管理器的职责；本包提供目录浏览与 `market_plugin_resolve` 规格校验，安装与启用由操作者在宿主插件管理页完成。
- 资产落盘目录完全由 `market_install` 的 `root` 参数决定，本包不假设主机上的资产扫描路径。
- 两个网络工具的 `timeoutSec` 默认 120 秒、范围 30 – 600，`market_catalog` 默认重试 2 次，与上游安装策略一致（清单实测 68.5 秒）。
- 站点统计与点赞数取自公开接口；接口不可达时卡片只显示能读到的字段。

## 市场预览 / Market preview

页面仅在带 `agh-market-preview=sample` 查询串时渲染固定的公开示例目录（并标记 `data-agh-market-preview="sample"`）；普通安装始终从实时清单开始。

## 许可

`package.json` 声明 `BSD-3-Clause`，随包的 `LICENSE` 为对应文本。上游 `package.json` 的 `license` 字段同为 `BSD-3-Clause`；其仓库根目录的 `LICENSE` 文件正文是 Apache-2.0，转换时以包清单字段为准并同步了许可证文本。

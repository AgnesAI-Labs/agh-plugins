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

## 已知边界 / Known limits

- 社区插件（`plugin` 标签）由 npm 规格安装，属于插件管理器的职责；本包提供目录浏览、`market_plugin_resolve` 规格校验与卡片上的 spec 展示，安装步骤由宿主插件管理器执行。
- 页面模块没有文件写入能力，故每张卡片的安装动作会校验条目并把完整的工具调用复制到状态行，供操作者在会话中执行；本包不声明无法兑现的客户端服务。
- 「刷新目录」按当前标签取清单：资产标签只替换该标签自己的条目，其余标签保留；「精选」清单是 `{ kind, id }` 引用，页面把它们解析到已有条目上，仅当引用的条目尚未出现时补一张卡片，解析不出合法引用时保持现有目录不动。集市不可达时屏幕上的目录保持不变。
- 插件卡片显示目录里的真实 npm spec，不合成版本号；插件没有文件清单，因此不产生计划行，规格由 `market_plugin_resolve` 校验。
- 资产落盘目录完全由 `market_install` 的 `root` 参数决定，本包不假设主机上的资产扫描路径。

## 许可

`package.json` 声明 `BSD-3-Clause`，随包的 `LICENSE` 为对应文本。上游 `package.json` 的 `license` 字段同为 `BSD-3-Clause`；其仓库根目录的 `LICENSE` 文件正文是 Apache-2.0，转换时以包清单字段为准并同步了许可证文本。

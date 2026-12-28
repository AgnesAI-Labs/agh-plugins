# 创意工坊市场（AGH 插件）

把上游创意工坊商店卡片的主机半区移植成 AGH 工具与技能：浏览 [https://dsh-market.com](https://dsh-market.com) 的皮肤、宠物、社区插件与预设目录，并把资产原子安装进 AGH 主页目录。

## 工具

| 工具 | 作用 | 联网 |
| --- | --- | --- |
| `market_sync` | 拉取四个目录、投票与安装计数、编辑推荐、npm 下载量，写入 `<AGH_HOME>/market/catalog.json` | 是 |
| `market_catalog` | 按种类、搜索词、分类过滤并排序浏览快照 | 否 |
| `market_show` | 查看单项详情：票数、安装计数、版本、作者、标签、文件清单或插件 npm 规格 | 否 |
| `market_install` | 把皮肤 / 宠物 / 预设装进主页目录，写 sha256 来源凭据 | 是 |
| `market_install_all` | 批量补齐缺失资产（默认皮肤），可先 dryRun 预览 | 是 |
| `market_installed` | 列出本机已装资产与来源核对状态 | 否 |

排序与站点一致：票数降序，其次清单 `rank`（缺 rank 排最后），再按发布顺序；`kind="picks"` 与面板的「编辑推荐」标签按编辑顺序列出精选条目。

## 工作台面板

`client/agnes.client.json` 声明 `workbench.panel` 面板（`agnes.plugins[0].capabilities.ui = true`），浏览器模块从同一市场源加载四个目录、统计计数、编辑推荐与 npm 下载量，渲染标签页（编辑推荐在最前）、搜索框、带计数的条目与每条的安装提示；安装动作仍由 `market_install` / `market_install_all` 工具执行，因为浏览端不接触文件系统。

## 安装布局

- 皮肤 → `<AGH_HOME>/skins/<id>/`
- 宠物 → `<AGH_HOME>/pets/<id>/`
- 预设 → `<AGH_HOME>/agent-presets/<id>/`
- 目录快照 → `<AGH_HOME>/market/catalog.json`

每个已安装目录都带 `market.provenance.json`：来源、种类、id、安装时间、`assetVersion`（清单提供时）与每个文件的 sha256。

## 与上游卡片的差异

- 上游的浏览器半区（设置页商店卡片、Tab、搜索框、预览、点赞）在 AGH 里没有可承载的宿主文档或 web 槽位，因此转换只保留可执行的主机契约：目录拉取、浏览、安装、来源核对。界面上的点赞、每日匿名心跳与外部浏览器打开都已省略——工具形态下没有对应面。
- 社区插件的「一键安装」在上游走宿主进程内的插件管理器远程面（`installBundle`）。AGH 没有等价的公开插件写入面，所以插件条目只用于浏览与核对 npm 规格 / 仓库地址，安装由宿主包管理器负责。
- 上游的 `enabled`、`installTimeoutSec`、`installRetries` 配置项改为工具参数：`timeoutSec`（5 – 300，默认 20）与 `retries`（0 – 4，默认 2）。
- 上游的来源凭据文件名带组织前缀，这里改名为 `market.provenance.json`；`.gitignore` 里已有的旧文件名不受影响。

## 安全与失败处理

- 下载地址由清单重建，调用方不能提供 URL 或文件列表。
- 相对路径白名单：拒绝 `..`、绝对路径、空段、`//`、重复路径；单资产最多 2000 个文件，单文件最多 200 MiB，清单最多 1 MiB。
- 先写同级隐藏临时目录再原子改名；下载失败会清理临时目录，旧目录保持原样。
- 目标目录已存在时拒绝安装，必须显式 `force`（该工具因此标记为破坏性）。
- 网络挑战页、清单改版、下载或写入失败都返回可读的中文修复说明，工具不抛未捕获异常。

## 许可

上游包清单声明 `BSD-3-Clause`，本插件沿用该 SPDX 标识；仓库里的 LICENSE 文本与包清单声明不一致（见文件内说明）。

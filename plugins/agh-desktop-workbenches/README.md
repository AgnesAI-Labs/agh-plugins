# agh-desktop-workbenches

工作台市场目录、本机工作台状态、提交状态与本地安装包检查，以 AGH 工具与技能提供。

上游包是桌面宿主的集成层：它为本机 Web 客户端发布 HTTP 路由，通过宿主插件管理器安装、启用和卸载工作台，并维护桌面导航与会话框架。AGH 插件以 `tools`、`skills`、`slots` 而不是宿主 HTTP 路由暴露能力，因此本次转换复用上游模块本身，保留完整的数据面行为：

- **市场目录**：沿用上游 v2 索引校验（条目标识 `owner/repo`、URL 与标识一致、分类去重、描述、截图 sha256/尺寸/字节、分发版本一致、旧标识唯一），默认缓存 15 分钟，缓存不可用时回退并说明原因；
- **本机状态**：复用上游带修订号的原子状态存储，写入前校验版本、字段、标识语法、固定/激活约束、会话绑定、最近会话一致性、工作台可见性、备注长度与 1 MiB 上限；
- **状态迁移**：只接受市场目录通过 `workbenchId`/`legacyWorkbenchIds` 授权的旧标识迁移，并保留备注、可见性与会话绑定；
- **提交状态**：按市场仓库 PR 链接读取合并、关闭、要求修改、草稿、开启状态，评审分页取满 100 条；
- **安装目标校验**：市场条目按 npm 版本与完整性、Release 包 SHA-256、源码提交清单三种分发方式解析为唯一安装目标并核验，本地 `.tgz` 也按 AGH 插件合同读取清单与包名；安装动作仍归宿主的包管理器。
- **界面面板**：通过客户端描述符在 `workbench.panel` 注册工作台面板，列出目录、状态、迁移与提交入口。

工作台的安装、启用、卸载、重启与桌面导航界面由桌面外壳提供；AGH 插件 API 没有对应的宿主接口，因此这里以“检查 + 宿主安装”的分工呈现，不伪造安装入口。

## 工具

| 工具 | 说明 |
| --- | --- |
| `workbench_catalog_read` | 读取并校验市场目录；可强制刷新或只读缓存（只读、开放世界） |
| `workbench_state_read` | 读取并汇总本机工作台状态（只读、本地） |
| `workbench_state_write` | 添加/移除/固定/收藏/激活工作台、写备注、绑定或解绑会话；过期修订号被拒绝（写入、本地） |
| `workbench_state_migrate` | 按目录授权迁移旧工作台标识（写入、本地） |
| `workbench_submission_status` | 读取市场提交 PR 的状态（只读、开放世界） |
| `workbench_market_entry_prepare` | 把市场条目解析为已校验的安装目标（只读、开放世界） |
| `workbench_local_package_inspect` | 校验本地 `.tgz` 并给出包标识与规格（只读、本地） |

## 技能

`workbench-authoring`、`workbench-authoring-en`、`workbench-market-acceptance`、`workbench-market-acceptance-en`：按 AGH 插件合同开发工作台，以及上架前的验收条件。

## 安装

```sh
agh plugin add ./agh-desktop-workbenches
```

安装后在扩展设置中信任并启用。工具只读写插件自己的 `AGH_HOME` 子目录，不读取无关文件。

## 数据位置

`$AGH_HOME/agh-desktop-workbenches/`：`state.json`（带修订号的原子状态）与 `workbench-catalog-cache.json`（目录缓存）。

## 许可

按上游包清单声明的 MIT 许可发布，见 [LICENSE](LICENSE)。

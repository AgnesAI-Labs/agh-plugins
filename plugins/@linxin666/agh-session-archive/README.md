# 会话档案（agh-session-archive）

AGH 社区插件。源包是上游宿主 Web 客户端的会话归档管理器；本包保留其领域规则，把它们落到 AGH 的工具面与状态行。

## 提供的能力

| 工具 | 类型 | 作用 |
| --- | --- | --- |
| `session_archive_list` | 只读 | 列出会话清单：id、标题、归档时间与来源、最近活动、大小、受保护原因、父子关系、数据问题；`sort` 支持 activity/lastActivity/archivedAt/createdAt/size/title，`direction` 支持 asc/desc，未知时间与大小始终排在最后 |
| `session_archive_stats` | 只读 | 汇总总数、活跃/归档、归档时间未知数、受保护数、占用空间与策略状态 |
| `session_archive_plan` | 只读 | 族级删除计划：直接选中 + 全部后代，族内受保护成员会导致整族跳过 |
| `session_archive_policy_get` | 只读 | 读取自动归档/自动删除策略与上次巡检结果 |
| `session_archive_archive` | 可逆写入 | 写入归档台账（归档时间的唯一事实源），支持 `dryRun` |
| `session_archive_restore` | 可逆写入 | 从台账移除条目，会话回到活跃状态 |
| `session_archive_policy_set` | 可逆写入 | 校验并钳制策略数值后原子写入 |
| `session_archive_sweep` | 受保护写入 | 按策略跑一轮：预览缺省开启，真删需 `confirm=true` |
| `session_archive_delete` | 不可逆 | 族级物理删除，必须 `confirm=true`，删除后复核目录已消失才移除台账条目 |

状态行 `status.line` 显示归档规模与当前策略。

## 语义

- **归档台账**：`<AGH_HOME>/session-archive/archive-ledger.json`。台账中没有条目的已归档会话视为“归档时间未知”，永不进入自动删除。
- **时间口径**：自动归档读最近活动时间（`lastActivityAt` 或会话目录内最新文件时间）；自动删除读台账 `archivedAt`，并要求该时间早于本轮扫描开始时刻。
- **族级级联**：父会话与其全部后代视为一族。族内任一成员受保护（`running`、`attached`、`current`、`in-flight`）时整族跳过，绝不半删。
- **删除围栏**：只接受清单扫描出的会话目录；realpath 必须位于会话根之内且不等于根本身；含 `.jsonl` 等会话标记文件的目录才会被识别。
- **策略区间**：归档/删除天数 1–3650，检查间隔 15–1440 分钟，越界值被忽略并沿用旧值。

## 配置

| 项 | 缺省 | 说明 |
| --- | --- | --- |
| `root` 参数 / `AGH_SESSION_ARCHIVE_SESSIONS` | `<AGH_HOME>/sessions` | 会话根目录，`<根>/<id>/...` 或 `<根>/<分组>/<id>/...` |
| `stateRoot` 参数 / `AGH_SESSION_ARCHIVE_ROOT` | `<AGH_HOME>/session-archive` | 台账、策略与巡检状态 |
| `enabled` | `true` | 策略总开关 |
| `autoArchiveEnabled` / `autoArchiveDays` | `false` / `7` | 自动归档 |
| `autoDeleteEnabled` / `autoDeleteDays` | `false` / `7` | 自动删除 |
| `recordManualArchive` | `false` | 开启后，每次观察清单都会为“已归档但没有台账归档时间”的会话补记一条 `observed` 条目，保留期从观察时刻起算；补记时间等于本轮开始时刻，因此同一轮不会被自动删除。`unreadable` 与纯 `no-data` 残留不补记 |
| `checkIntervalMin` | `60` | 巡检间隔 |

## 与源包的差异

源包的 Web 路由（`/api/...` 归档接口）、工作区注册表、会话持久化预留与 React 卡片属于上游宿主服务与页面面，AGH 未提供对应能力。本包以工具替代路由调用，以本地台账与会话目录扫描替代宿主注册表；受保护判定改由会话元数据（`running`、`attached`、`in-flight`）与 `currentSessionId` 参数提供。所有工具在目录缺失或台账不可读时返回可读文本，不抛出未捕获错误。

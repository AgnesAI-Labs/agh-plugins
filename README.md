# 会话档案（agh-session-archive）

AGH 社区插件。源包是上游宿主 Web 客户端的会话归档管理器；本包保留其领域规则，把它们落到 AGH 的宿主会话存储与工具面。

## 数据来源与写入通道

- **清单**：只读 AGH 自己的会话存储——`<AGH_HOME>/data/sessions.db`（`sessions` 台账、`writer_claims` 运行标记）与 `<AGH_HOME>/data/tables/_40agnes_2fdaemon.db`（`session_workspaces` 活动时间与工作区、`session_preferences` 的归档/固定状态与标题、`session_title_instances`）。会话 id 形如 `agnes:local:…:session:<uuid>`；AGH 不创建每会话目录，本包也不扫描任何目录。
- **归档 / 取消归档**：写宿主自己的会话视图 `session_preferences.archived`（AGH 会话清单即读该表），写入后重新只读复核该行确实落地；复核失败或库不可写时返回错误（`isError`），不伪造成功。
- **物理删除**：只按会话 id 删除上述两处宿主库中该会话的行（`events`、`registers`、`writer_claims*`、`ledger_*`、`sessions`、`session_*`、`approval_tickets` 等白名单表），删除按“先清理可回填的会话视图（保留快照）、再删会话台账、最后只读复核”的顺序执行；任一步失败即回填快照并整体报失败，数据与台账要么一起消失、要么都还在。**不接受任何路径参数，也不删除文件系统目录**，因此不可能误删无关用户数据。

## 提供的能力

| 工具 | 类型 | 作用 |
| --- | --- | --- |
| `session_archive_list` | 只读 | 会话归档清单：id、标题、归档时间与来源、最近活动、工作区、父子关系、受保护原因；`state` 过滤、`query` 搜索、`sort`（lastActivity/archivedAt/createdAt/title）、`direction`、`limit` |
| `session_archive_stats` | 只读 | 总数、归档/未归档、归档时间未知数、固定数、受保护数与策略状态 |
| `session_archive_plan` | 只读 | 族级删除计划：直接选中 + 全部后代为一族，族内受保护成员导致整族跳过 |
| `session_archive_policy_get` | 只读 | 读取策略与上次巡检结果 |
| `session_archive_archive` | 可逆写入 | 调用宿主归档并记台账，`dryRun=true` 只预览 |
| `session_archive_restore` | 可逆写入 | 调用宿主取消归档并移除台账条目，`dryRun=true` 只预览 |
| `session_archive_policy_set` | 可逆写入 | 校验并钳制策略数值后原子写入 |
| `session_archive_sweep` | 受保护写入 | 按策略跑一轮：缺省预览，`dryRun=false` 且 `confirm=true` 才真删 |
| `session_archive_delete` | 不可逆 | 族级物理删除，必须 `confirm=true` |

状态行 `status.line` 显示归档规模与策略状态。

## 语义

- **归档台账**：`<AGH_HOME>/session-archive/archive-ledger.json`，是归档时间的唯一事实源。台账中没有条目的已归档会话视为“归档时间未知”，永不进入自动删除。
- **自动维护**：`apply()` 在插件挂载时按 `checkIntervalMin`（15–1440 分钟）arm 一个定时器，总开关开启且 `autoArchiveEnabled` 或 `autoDeleteEnabled` 为真时每轮自行调用同一套策略执行器，并把结果写进巡检状态；关闭总开关或两个自动开关都关时定时器空转，不做任何改动。
- **只读不写**：`session_archive_list` / `session_archive_stats` / `session_archive_plan` / `session_archive_policy_get` 不写台账、不改配置；补记 `observed` 条目只发生在本轮巡检写入时。
- **总开关**：`enabled=false` 时归档、取消归档、巡检与物理删除全部拒绝执行，只有只读工具与策略读取仍可用。
- **时间口径**：自动归档读最近活动时间（`session_workspaces.last_active_at`，缺失时用会话创建时间）；自动删除只读台账 `archivedAt`，并要求该时间早于本轮开始时刻。
- **族级级联**：父会话与其全部后代（`sessions.parent_key` 链）视为一族；族内任一成员受保护（`running`＝宿主写锁持有、`current`＝当前会话）时整族跳过，绝不半删。
- **归档幂等**：已归档的会话再归档时跳过（`already-archived`），不会刷新台账时间、不会重启保留期；自动维护写入的台账条目标记为 `auto`，人工归档标记为 `manual`，补记标记为 `observed`。
- **固定会话**：`session_preferences.pinned_at` 非空的会话不参与自动归档。
- **策略区间**：归档/删除天数 1–3650，检查间隔 15–1440 分钟，越界值被拒绝并沿用旧值。

## 配置

| 项 | 缺省 | 说明 |
| --- | --- | --- |
| `AGH_HOME` | `~/.agh` | 宿主目录；会话库固定在其 `data/` 下 |
| `AGH_SESSION_ARCHIVE_ROOT` | `<AGH_HOME>/session-archive` | 台账、策略与巡检状态 |
| `enabled` | `true` | 总开关，关闭时所有写工具拒绝执行 |
| `autoArchiveEnabled` / `autoArchiveDays` | `false` / `7` | 自动归档 |
| `autoDeleteEnabled` / `autoDeleteDays` | `false` / `7` | 自动删除 |
| `recordManualArchive` | `false` | 巡检时为“已归档但台账无时间”的会话补记 `observed` 条目，保留期从观察时刻起算，同一轮不会被删除 |
| `checkIntervalMin` | `60` | 巡检间隔 |

## 与源包的差异

源包的 Web 路由（`/api/...` 归档接口）、工作区注册表、会话持久化预留与 React 卡片属于上游宿主服务与页面面，AGH 未提供同名能力。本包以工具替代路由调用，以 AGH 自己的会话库替代上游工作区注册表，归档/取消归档直接写宿主守护进程自己的会话偏好表 session_preferences（宿主会话清单即读该表，归档同时清空固定标记），写入后回读复核，受保护判定来自宿主写锁与 `currentSessionId` 参数。上游 0.4.45 相对 0.4.43 只改了 `package.json` 的版本号，`src/` 与其余文件逐字节相同，因此本包的清单、归档、族级删除、台账与策略语义与 0.4.43 版本完全一致；0.4.43 相对 0.4.41 的改动（清单扫描超时信号与运行时生命周期信号合并、设置分区图标槽位、样式圆角改用主题变量、宿主引擎下限提升）均属宿主侧细节：本包没有运行时 fiber 与设置分区页面，图标槽位与样式变量不适用。会话库缺失按空库处理（0 个会话）；表结构漂移、库被占用或写入被拒绝时，工具返回可读文本并以 `isError` 报失败，不静默吞掉、也不抛出未捕获错误。清单先对完整过滤集排序再分页，排序键与方向对结果生效。

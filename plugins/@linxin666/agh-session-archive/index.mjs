// AGH 社区插件：会话档案（agh-session-archive）。
//
// 源包是上游宿主 Web 客户端的会话归档管理插件：清单面板、批量归档/取消归档、族级物理删除、
// 归档台账与自动归档/自动清理策略，另有一条同源 HTTP 路由面与一张 React 卡片。
// AGH 没有该宿主的 workspaceRegistry / sessionPersistence / webServer 服务，也没有页面卡片，
// 因此这里保留全部可移植的领域规则，把它们落成模型可调用的工具：
//   - 清单 / 统计 / 删除计划 / 策略读取（只读）
//   - 归档 / 取消归档 / 策略更新（可逆写入）
//   - 自动策略一轮（预览优先，真删需 confirm=true）
//   - 族级物理删除（不可逆，必须 confirm=true，族内有受保护成员则整族拒绝）
// 归档台账是归档时间的唯一事实源；自动删除只看台账时间，时间未知的归档会话永不自动删除。

import fs from 'node:fs'
import path from 'node:path'
import { Type } from './lib/typebox.mjs'
import {
  archiveSessions,
  buildInventory,
  computeStats,
  deleteSessions,
  filterRows,
  ledgerPath,
  planDelete,
  projectObservedArchives,
  readAutoState,
  readConfig,
  readLedger,
  recordObservedArchives,
  restoreSessions,
  runPolicy,
  sessionsRoot,
  stateRoot,
  writeConfig,
} from './lib/store.mjs'

const text = (value) => ({ content: [{ type: 'text', text: String(value) }] })
const failure = (value) => ({ content: [{ type: 'text', text: String(value) }], isError: true })

const ROOT = Type.Optional(Type.String({ description: '会话根目录；缺省取 AGH_SESSION_ARCHIVE_SESSIONS 或 <AGH_HOME>/sessions。' }))
const STATE_ROOT = Type.Optional(Type.String({ description: '插件状态目录（台账与策略）；缺省 <AGH_HOME>/session-archive。' }))
const IDS = Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: '会话 id 列表。' })
const CURRENT = Type.Optional(Type.String({ description: '当前会话 id，视为受保护（current）。' }))
const STATE = Type.Optional(
  Type.Union(
    [Type.Literal('all'), Type.Literal('active'), Type.Literal('archived'), Type.Literal('protected'), Type.Literal('issues')],
    { description: '状态过滤：all / active / archived / protected / issues。' },
  ),
)

function fmtTime(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '未知'
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ')
}

function fmtBytes(bytes) {
  const value = Number.isFinite(bytes) ? bytes : 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MiB`
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GiB`
}

function loadContext(args) {
  const root = stateRoot(args?.stateRoot)
  const sessions = sessionsRoot(args?.root)
  const ledger = readLedger(root)
  const config = readConfig(root)
  let inventory = buildInventory({ root: sessions, ledger, currentSessionId: args?.currentSessionId })
  let observed = []
  // recordManualArchive：每次观察清单时，为缺台账时间的归档会话补记 observed 条目，
  // 保留期从观察时刻起算；本轮补记的条目不会成为同一轮删除候选。
  if (!inventory.missing && config.recordManualArchive === true) {
    observed = recordObservedArchives({ root, ledger, rows: inventory.rows, config })
    if (observed.length > 0) {
      const at = ledger.entries[observed[0]]?.archivedAt ?? Date.now()
      inventory = { ...inventory, rows: projectObservedArchives(inventory.rows, new Set(observed), at) }
    }
  }
  return { root, sessions, ledger, inventory, config, observed }
}

function rowLine(row) {
  const flags = []
  flags.push(row.archived ? `归档 ${fmtTime(row.archivedAt)}` : '未归档')
  if (row.archived && row.archivedAtSource) flags.push(`来源 ${row.archivedAtSource}`)
  if (row.protectedReason) flags.push(`受保护 ${row.protectedReason}`)
  if (row.childCount > 0) flags.push(`子会话 ${row.childCount}`)
  if (row.issues.length > 0) flags.push(`问题 ${row.issues.join(',')}`)
  const title = row.title ? `${row.title} ` : ''
  return `- ${row.id}｜${title}最近活动 ${fmtTime(row.lastActivityAt)}｜${fmtBytes(row.sizeBytes)}｜${flags.join('｜')}`
}

function inventoryHeader(inventory) {
  if (inventory.missing) {
    return `归档清单不可用：会话根不存在：${inventory.root}。可用 root 参数或 AGH_SESSION_ARCHIVE_SESSIONS 指定会话目录。`
  }
  const lines = [`会话根：${inventory.root}`]
  if (inventory.issues.length > 0) lines.push(`跳过：${inventory.issues.join('；')}`)
  return lines.join('\n')
}

function countsLine(rows) {
  const archived = rows.filter((row) => row.archived).length
  return `归档 ${archived} 个，未归档 ${rows.length - archived} 个`
}

const LIST_PARAMS = Type.Object(
  {
    root: ROOT,
    stateRoot: STATE_ROOT,
    currentSessionId: CURRENT,
    state: STATE,
    query: Type.Optional(Type.String({ description: '在 id、标题与工作目录中做大小写不敏感的子串匹配。' })),
    workspace: Type.Optional(Type.String({ description: '按工作区标识过滤。' })),
    sort: Type.Optional(
      Type.Union(
        [
          Type.Literal('activity'),
          Type.Literal('lastActivity'),
          Type.Literal('archivedAt'),
          Type.Literal('createdAt'),
          Type.Literal('size'),
          Type.Literal('title'),
        ],
        { description: '排序字段，缺省 activity（最近活动）。' },
      ),
    ),
    direction: Type.Optional(Type.Union([Type.Literal('asc'), Type.Literal('desc')], { description: '排序方向，缺省 desc。' })),
    limit: Type.Optional(Type.Number({ minimum: 1, maximum: 200, description: '最多返回条数，缺省 50。' })),
  },
  { additionalProperties: false },
)

const SIMPLE_PARAMS = Type.Object({ root: ROOT, stateRoot: STATE_ROOT, currentSessionId: CURRENT }, { additionalProperties: false })

const IDS_PARAMS = Type.Object(
  {
    root: ROOT,
    stateRoot: STATE_ROOT,
    currentSessionId: CURRENT,
    ids: IDS,
    dryRun: Type.Optional(Type.Boolean({ description: 'true 只预览，不写台账。' })),
    force: Type.Optional(Type.Boolean({ description: '归档时允许覆盖受保护判定（只影响归档，不影响删除）。' })),
  },
  { additionalProperties: false },
)

const POLICY_PARAMS = Type.Object(
  {
    stateRoot: STATE_ROOT,
    enabled: Type.Optional(Type.Boolean({ description: '自动策略总开关。' })),
    autoArchiveEnabled: Type.Optional(Type.Boolean({ description: '启用自动归档。' })),
    autoArchiveDays: Type.Optional(Type.Number({ minimum: 1, maximum: 3650, description: '最近活动超过该天数即自动归档。' })),
    autoDeleteEnabled: Type.Optional(Type.Boolean({ description: '启用自动删除。' })),
    autoDeleteDays: Type.Optional(Type.Number({ minimum: 1, maximum: 3650, description: '归档超过该天数即进入删除候选。' })),
    recordManualArchive: Type.Optional(Type.Boolean({ description: '为已归档但无台账条目的会话补记 observed 条目。' })),
    checkIntervalMin: Type.Optional(Type.Number({ minimum: 15, maximum: 1440, description: '策略检查间隔（分钟）。' })),
  },
  { additionalProperties: false },
)

const SWEEP_PARAMS = Type.Object(
  {
    root: ROOT,
    stateRoot: STATE_ROOT,
    currentSessionId: CURRENT,
    dryRun: Type.Optional(Type.Boolean({ description: '缺省 true：只给出候选与预览。' })),
    confirm: Type.Optional(Type.Boolean({ description: '真删必须 true；否则只归档并报告待确认删除。' })),
  },
  { additionalProperties: false },
)

const DELETE_PARAMS = Type.Object(
  {
    root: ROOT,
    stateRoot: STATE_ROOT,
    currentSessionId: CURRENT,
    ids: IDS,
    confirm: Type.Boolean({ description: '物理删除必须 true。' }),
    dryRun: Type.Optional(Type.Boolean({ description: 'true 只返回删除计划。' })),
  },
  { additionalProperties: false },
)

function meta(isReadOnly, isDestructive, isOpenWorld = false) {
  return { isReadOnly, isDestructive, isConcurrencySafe: isReadOnly, isOpenWorld }
}

function buildTools() {
  return [
    {
      name: 'session_archive_list',
      description: '列出会话档案清单（id、标题、归档时间与来源、最近活动、大小、受保护原因、父子关系、数据问题），支持状态过滤、检索与排序。只读。',
      parameters: LIST_PARAMS,
      meta: meta(true, false),
      async execute(args) {
        try {
          const { inventory, observed } = loadContext(args)
          const header = inventoryHeader(inventory)
          if (inventory.missing) return text(header)
          const sort = args?.sort ?? 'activity'
          const direction = args?.direction ?? 'desc'
          const filtered = filterRows(inventory.rows, {
            state: args?.state ?? 'all',
            query: args?.query,
            workspace: args?.workspace,
            sort,
            direction,
            limit: args?.limit ?? 50,
          })
          const lines = [
            header,
            `共 ${filtered.total} 个会话，显示 ${filtered.rows.length} 个（排序 ${sort} ${direction}）；全库 ${countsLine(inventory.rows)}：`,
          ]
          if (observed.length > 0) lines.push(`本次补记观察归档：${observed.join('、')}`)
          for (const row of filtered.rows) lines.push(rowLine(row))
          if (filtered.truncated) lines.push(`（已截断，可用 limit 或查询条件收窄）`)
          return text(lines.join('\n'))
        } catch (err) {
          return failure(`读取会话清单失败：${(err && err.message) || err}`)
        }
      },
    },
    {
      name: 'session_archive_stats',
      description: '汇总会话档案：总数、活跃/归档数、归档时间未知数、受保护数、问题数、占用空间与最早归档时间，并回显当前策略与上次巡检时间。只读。',
      parameters: SIMPLE_PARAMS,
      meta: meta(true, false),
      async execute(args) {
        try {
          const { root, sessions, inventory, config, observed } = loadContext(args)
          const header = inventoryHeader(inventory)
          if (inventory.missing) {
            return text(
              [
                header,
                '归档 0 个，未归档 0 个（无会话可统计）',
                `状态目录：${root}`,
                `策略：${config.enabled ? '开' : '关'}，自动归档 ${config.autoArchiveEnabled ? `${config.autoArchiveDays} 天` : '关'}，自动删除 ${config.autoDeleteEnabled ? `${config.autoDeleteDays} 天` : '关'}，间隔 ${config.checkIntervalMin} 分钟`,
              ].join('\n'),
            )
          }
          const stats = computeStats(inventory.rows)
          const auto = readAutoState(root)
          const lines = [
            header,
            `会话：${stats.total} 个（活跃 ${stats.active}，归档 ${stats.archived}）`,
            `归档时间未知：${stats.archivedWithoutTime} 个（永不自动删除）`,
            `受保护：${stats.protected} 个；数据问题：${stats.issues} 个`,
            `占用：${fmtBytes(stats.bytes)}（其中归档 ${fmtBytes(stats.archivedBytes)}）`,
            `最早归档：${fmtTime(stats.oldestArchiveAt)}`,
            `台账：${ledgerPath(root)}`,
            observed.length > 0 ? `本次观察补记：${observed.length} 个（recordManualArchive 开启）` : '',
            `策略：${config.enabled ? '开' : '关'}，自动归档 ${config.autoArchiveEnabled ? `${config.autoArchiveDays} 天` : '关'}，自动删除 ${config.autoDeleteEnabled ? `${config.autoDeleteDays} 天` : '关'}，间隔 ${config.checkIntervalMin} 分钟`,
            `上次巡检：${auto.lastRunAt ? fmtTime(auto.lastRunAt) : '未运行'}；下次计划：${auto.nextCheckAt ? fmtTime(auto.nextCheckAt) : '未安排'}`,
          ]
          return text(lines.filter(Boolean).join('\n'))
        } catch (err) {
          return failure(`汇总会话档案失败：${(err && err.message) || err}`)
        }
      },
    },
    {
      name: 'session_archive_plan',
      description: '给出族级删除计划：直接选中的 id 加上全部后代为一族，族内任一成员受保护（running/attached/current/in-flight）则整族跳过并说明原因。只读，不删除任何文件。',
      parameters: Type.Object(
        {
          root: ROOT,
          stateRoot: STATE_ROOT,
          currentSessionId: CURRENT,
          ids: IDS,
        },
        { additionalProperties: false },
      ),
      meta: meta(true, false),
      async execute(args) {
        try {
          const { inventory, ledger } = loadContext(args)
          if (inventory.missing) {
            return text(`${inventoryHeader(inventory)}\n删除计划：目标 0 个归档会话（无会话可规划）。`)
          }
          const protections = new Map()
          for (const row of inventory.rows) {
            if (row.protectedReason) protections.set(row.id, row.protectedReason)
          }
          const plan = planDelete(inventory.rows, args?.ids ?? [], protections)
          const lines = [
            `删除计划：目标 ${plan.targets.length} 个会话，预计释放 ${fmtBytes(plan.totalBytes)}（全库 ${countsLine(inventory.rows)}）`,
          ]
          if (plan.direct.length) lines.push(`直接选中：${plan.direct.join('、')}`)
          if (plan.descendants.length) lines.push(`族内后代：${plan.descendants.join('、')}`)
          if (plan.skipped.length) {
            lines.push('跳过：')
            for (const entry of plan.skipped) {
              lines.push(`- ${entry.id}｜${entry.reason}${entry.detail ? `｜${entry.detail}` : ''}`)
            }
          }
          const withoutTime = plan.targets.filter((id) => !ledger.entries[id])
          if (withoutTime.length) lines.push(`提示：${withoutTime.join('、')} 无台账归档时间。`)
          lines.push('确认后调用 session_archive_delete（confirm=true）执行。')
          return text(lines.join('\n'))
        } catch (err) {
          return failure(`生成删除计划失败：${(err && err.message) || err}`)
        }
      },
    },
    {
      name: 'session_archive_policy_get',
      description: '读取自动归档/自动删除策略与上次巡检结果。只读。',
      parameters: SIMPLE_PARAMS,
      meta: meta(true, false),
      async execute(args) {
        try {
          const root = stateRoot(args?.stateRoot)
          const config = readConfig(root)
          const auto = readAutoState(root)
          return text(
            [
              `状态目录：${root}`,
              `策略：${JSON.stringify(config)}`,
              `上次巡检：${auto.lastRunAt ? fmtTime(auto.lastRunAt) : '未运行'}`,
              `上次归档 ${auto.lastArchiveRun ?? 0} 个，删除 ${auto.lastDeleteRun ?? 0} 个；下次计划 ${auto.nextCheckAt ? fmtTime(auto.nextCheckAt) : '未安排'}`,
            ].join('\n'),
          )
        } catch (err) {
          return failure(`读取策略失败：${(err && err.message) || err}`)
        }
      },
    },
    {
      name: 'session_archive_archive',
      description: '把一个或多个会话标记为归档，写入归档台账（归档时间的唯一事实源）。可逆：用 session_archive_restore 撤销。dryRun 可预览。',
      parameters: IDS_PARAMS,
      meta: meta(false, false),
      async execute(args) {
        try {
          const root = stateRoot(args?.stateRoot)
          const sessions = sessionsRoot(args?.root)
          const ledger = readLedger(root)
          const inventory = buildInventory({ root: sessions, ledger, currentSessionId: args?.currentSessionId })
          if (inventory.missing) return failure(inventoryHeader(inventory))
          const result = archiveSessions({
            root,
            ledger,
            rows: inventory.rows,
            ids: args?.ids ?? [],
            dryRun: args?.dryRun === true,
            force: args?.force === true,
          })
          return text(
            [
              `归档${result.dryRun ? '预览' : '完成'}：${result.count} 个会话`,
              result.ids.map((id) => `- ${id}`).join('\n'),
              result.alreadyArchived.length ? `此前已归档：${result.alreadyArchived.join('、')}` : '',
              result.protected.length ? `受保护跳过：${result.protected.join('、')}` : '',
              result.unknown.length ? `未找到：${result.unknown.join('、')}` : '',
            ]
              .filter(Boolean)
              .join('\n'),
          )
        } catch (err) {
          return failure(`归档失败：${(err && err.message) || err}`)
        }
      },
    },
    {
      name: 'session_archive_restore',
      description: '取消归档：从台账移除条目，使会话回到活跃状态。可逆，不删除任何会话数据。',
      parameters: IDS_PARAMS,
      meta: meta(false, false),
      async execute(args) {
        try {
          const root = stateRoot(args?.stateRoot)
          const sessions = sessionsRoot(args?.root)
          const ledger = readLedger(root)
          const inventory = buildInventory({ root: sessions, ledger, currentSessionId: args?.currentSessionId })
          if (inventory.missing) return failure(inventoryHeader(inventory))
          const result = restoreSessions({
            root,
            ledger,
            rows: inventory.rows,
            ids: args?.ids ?? [],
            dryRun: args?.dryRun === true,
          })
          return text(
            [
              `取消归档${result.dryRun ? '预览' : '完成'}：${result.count} 个会话`,
              result.ids.map((id) => `- ${id}`).join('\n'),
              result.notArchived.length ? `本未归档：${result.notArchived.join('、')}` : '',
              result.unknown.length ? `未找到：${result.unknown.join('、')}` : '',
            ]
              .filter(Boolean)
              .join('\n'),
          )
        } catch (err) {
          return failure(`取消归档失败：${(err && err.message) || err}`)
        }
      },
    },
    {
      name: 'session_archive_policy_set',
      description: '更新自动归档/自动删除策略，数值校验后钳制到合法区间并原子写入策略文件。不触碰会话数据。',
      parameters: POLICY_PARAMS,
      meta: meta(false, false),
      async execute(args) {
        try {
          const root = stateRoot(args?.stateRoot)
          const next = writeConfig(root, args ?? {})
          return text(`策略已更新（状态目录 ${root}）：\n${JSON.stringify(next, null, 2)}`)
        } catch (err) {
          return failure(`更新策略失败：${(err && err.message) || err}`)
        }
      },
    },
    {
      name: 'session_archive_sweep',
      description: '按策略执行一轮自动归档与自动清理。dryRun 缺省 true 只给候选；真删还要求 confirm=true，未确认时只归档并报告待确认目标。族内有受保护成员则整族跳过。',
      parameters: SWEEP_PARAMS,
      meta: meta(false, false),
      async execute(args) {
        try {
          const root = stateRoot(args?.stateRoot)
          const sessions = sessionsRoot(args?.root)
          const loaded = loadContext(args)
          let ledger = loaded.ledger
          const config = loaded.config
          const inventory = loaded.inventory
          if (inventory.missing) return failure(inventoryHeader(inventory))
          const report = runPolicy({
            root,
            sessions,
            rows: inventory.rows,
            ledger,
            config,
            dryRun: args?.dryRun !== false,
            confirm: args?.confirm === true,
          })
          const lines = [
            `策略巡检${report.dryRun ? '（预览）' : '（执行）'}：自动归档候选 ${report.archiveCandidates.length} 个，删除候选 ${report.deleteCandidates.length} 个`,
            (report.observed.length > 0 ? report.observed : loaded.observed).length
              ? `补记观察归档：${(report.observed.length > 0 ? report.observed : loaded.observed).join('、')}（本轮不参与删除）`
              : '',
            report.archived.length ? `已归档：${report.archived.join('、')}` : '',
            report.deleted.length ? `已删除：${report.deleted.join('、')}，释放 ${fmtBytes(report.releasedBytes)}` : '',
            report.failed.length ? `删除失败：${report.failed.map((entry) => `${entry.id}（${entry.detail}）`).join('、')}` : '',
            report.skippedFamilies.length
              ? `整族跳过：${report.skippedFamilies.map((entry) => `${entry.id}（${entry.reason}）`).join('、')}`
              : '',
            report.needsConfirm ? '存在删除候选但未确认：补 confirm=true 才会物理删除。' : '',
            `下次计划：${fmtTime(report.nextCheckAt)}`,
          ]
          return text(lines.filter(Boolean).join('\n'))
        } catch (err) {
          return failure(`策略巡检失败：${(err && err.message) || err}`)
        }
      },
    },
    {
      name: 'session_archive_delete',
      description: '物理删除会话：按族展开、整族保护校验、realpath 围栏后删除目录，删除后复核目录消失才移除台账条目。不可逆，必须 confirm=true。',
      parameters: DELETE_PARAMS,
      meta: meta(false, true),
      async execute(args) {
        try {
          const root = stateRoot(args?.stateRoot)
          const sessions = sessionsRoot(args?.root)
          const loaded = loadContext(args)
          const ledger = loaded.ledger
          const inventory = loaded.inventory
          if (inventory.missing) return failure(inventoryHeader(inventory))
          if (args?.confirm !== true) {
            return failure('物理删除不可逆（会连同归档台账条目一起移除），需要 confirm=true 才执行；可先用 session_archive_plan 查看族级删除计划，或用 session_archive_list 浏览归档清单。')
          }
          const protections = new Map()
          for (const row of inventory.rows) if (row.protectedReason) protections.set(row.id, row.protectedReason)
          const plan = planDelete(inventory.rows, args?.ids ?? [], protections)
          const skipped = plan.skipped
          if (plan.targets.length === 0) {
            return text(
              ['没有可删除的目标（全部被跳过）。', ...skipped.map((entry) => `- ${entry.id}｜${entry.reason}${entry.detail ? `｜${entry.detail}` : ''}`)].join('\n'),
            )
          }
          const result = deleteSessions({
            root,
            sessions,
            ledger,
            rows: inventory.rows,
            ids: plan.targets,
            dryRun: args?.dryRun === true,
          })
          const lines = [
            `删除${result.dryRun ? '预览' : '完成'}：${result.deleted.length} 个会话，释放 ${fmtBytes(result.releasedBytes)}`,
            ...result.deleted.map((entry) => `- ${entry.id}（${fmtBytes(entry.bytes)}）`),
            result.failed.length ? `失败（台账保留，可重试）：${result.failed.map((entry) => `${entry.id}：${entry.detail}`).join('、')}` : '',
            skipped.length ? `跳过：${skipped.map((entry) => `${entry.id}（${entry.reason}）`).join('、')}` : '',
            result.unknown.length ? `未找到：${result.unknown.join('、')}` : '',
          ]
          return text(lines.filter(Boolean).join('\n'))
        } catch (err) {
          return failure(`物理删除失败：${(err && err.message) || err}`)
        }
      },
    },
  ]
}

export function apply(ctx) {
  for (const tool of buildTools()) {
    ctx.tools.register(tool)
  }

  // 状态行：只陈述台账规模与策略状态，任何读取失败都降级为可读文本。
  try {
    ctx.slots.register('status.line', () => {
      try {
        const root = stateRoot()
        const config = readConfig(root)
        const ledger = readLedger(root)
        const archived = Object.keys(ledger.entries).length
        const policy = config.enabled
          ? `${config.autoArchiveEnabled ? `自动归档 ${config.autoArchiveDays} 天` : '自动归档关'}/${config.autoDeleteEnabled ? `自动删除 ${config.autoDeleteDays} 天` : '自动删除关'}`
          : '策略关闭'
        return { text: `会话档案：归档 ${archived} 个 · ${policy}`, level: 'info' }
      } catch {
        return { text: '会话档案：台账不可读', level: 'warn' }
      }
    })
  } catch {
    /* 没有状态行槽位的宿主仍保留全部工具。 */
  }
}

export const name = 'agh-session-archive'
export const inject = ['tools', 'slots']
export const main = { name, inject, apply }

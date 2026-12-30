// AGH 社区插件：会话档案（agh-session-archive）。
//
// 源包是上游宿主 Web 客户端的会话归档管理器：集中清单、批量归档/取消归档、族级物理删除、
// 归档台账与可选的自动归档/自动清理策略（宿主侧另有一组同源 HTTP 路由与 React 卡片）。
// AGH 的会话存于宿主自己的会话台账（<AGH_HOME>/data/sessions.db 与守护进程会话视图库），
// 归档/取消归档写守护进程自己的会话偏好表 session_preferences（宿主会话清单即读该表），
// 写入后重新只读复核；本包因此直接读写宿主会话存储：
//   - 清单 / 统计 / 删除计划 / 策略读取（只读，绝不写台账）
//   - 归档 / 取消归档（写宿主偏好表并回读复核，成功后记台账）/ 策略更新（可逆写入）
//   - 自动策略一轮（预览优先，真删需 confirm=true）
//   - 族级物理删除（不可逆，只按会话 id 删除宿主存储中的该会话行，族内有受保护成员则整族拒绝）
// 归档台账是归档时间的唯一事实源；台账无条目的归档会话永不自动删除。

import { Type } from './lib/typebox.mjs'
import {
  archiveSessions,
  deleteSessions,
  filterRows,
  ledgerPath,
  loadInventory,
  planDelete,
  protectedReasons,
  readAutoState,
  readConfig,
  readLedger,
  restoreSessions,
  runPolicy,
  sortRows,
  writeAutoState,
  writeConfig,
} from './lib/host.mjs'

const text = (value) => ({ content: [{ type: 'text', text: String(value) }] })
const failure = (value) => ({ content: [{ type: 'text', text: String(value) }], isError: true })

const IDS = Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: '会话 id 列表（宿主 session_key，例如 agnes:local:…:session:<uuid>）。' })
const CURRENT = Type.Optional(Type.String({ description: '当前会话 id，视为受保护（current）。' }))
const STATE = Type.Optional(
  Type.Union([Type.Literal('all'), Type.Literal('active'), Type.Literal('archived'), Type.Literal('protected')], {
    description: '状态过滤：all / active / archived / protected。',
  }),
)
const SORT = Type.Optional(
  Type.Union([Type.Literal('lastActivity'), Type.Literal('archivedAt'), Type.Literal('createdAt'), Type.Literal('title')], {
    description: '排序键：lastActivity / archivedAt / createdAt / title。',
  }),
)
const DIRECTION = Type.Optional(Type.Union([Type.Literal('asc'), Type.Literal('desc')], { description: '排序方向。' }))
const LIMIT = Type.Optional(Type.Number({ minimum: 1, maximum: 500, description: '清单最多返回条数，缺省 50。' }))
const DRY_RUN = Type.Optional(Type.Boolean({ description: '只预览不落盘，缺省 true。' }))

const COMMON = { isConcurrencySafe: false, isOpenWorld: false }

function fmtTime(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '未知'
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ')
}

function describeRow(row, protections) {
  const parts = [row.id]
  parts.push(row.title ? `标题「${row.title}」` : '标题未知')
  parts.push(row.archived ? `已归档（归档时间 ${fmtTime(row.archivedAt)}，来源 ${row.archivedAtSource ?? 'unknown'}）` : '未归档')
  parts.push(`最近活动 ${fmtTime(row.lastActivityAt)}`)
  if (row.pinned) parts.push('已固定')
  if (protections.has(row.id)) parts.push(`受保护（${protections.get(row.id)}）`)
  if (row.parentId) parts.push(`父会话 ${row.parentId}`)
  if (row.cwd) parts.push(`工作区 ${row.cwd}`)
  return `- ${parts.join('｜')}`
}

function summaryLine(rows) {
  const archived = rows.filter((row) => row.archived).length
  return `全库 归档 ${archived} 个，未归档 ${rows.length - archived} 个`
}

function inventoryText(inv) {
  return `归档清单不可用：${inv.reason}。请先确认 AGH_HOME 指向真实宿主目录。`
}

export function apply(ctx) {
  const reg = (name, def) => ctx.tools.register({ name, ...def })

  try {
    ctx.slots.register('status.line', () => {
      try {
        const config = readConfig()
        const inv = loadInventory({})
        if (!inv.ok) return `会话档案：归档清单不可用（${config.enabled ? '总开关开启' : '总开关关闭'}）`
        const archived = inv.rows.filter((row) => row.archived).length
        return `会话档案：归档 ${archived} 个 / 共 ${inv.rows.length} 个会话，自动归档 ${config.autoArchiveEnabled ? '开' : '关'}，自动清理 ${config.autoDeleteEnabled ? '开' : '关'}`
      } catch {
        return '会话档案：状态不可读'
      }
    })
  } catch {
    // 状态行是可选展示面，注册失败不影响工具面。
  }

  reg(
    'session_archive_list',
    {
      title: '会话归档清单',
      description: '列出 AGH 宿主会话的归档清单（id、标题、归档时间与来源、最近活动、工作区、父子关系、受保护原因），支持状态过滤、搜索、排序与条数上限。只读，不写台账。',
      parameters: Type.Object({
        state: STATE,
        query: Type.Optional(Type.String({ description: '按 id、标题或工作区搜索。' })),
        sort: SORT,
        direction: DIRECTION,
        limit: LIMIT,
        currentSessionId: CURRENT,
      }),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute(args = {}) {
        try {
          const config = readConfig()
          const inv = loadInventory({})
          if (!inv.ok) return failure(inventoryText(inv))
          const protections = protectedReasons(inv.rows, args.currentSessionId)
          const filtered = filterRows(inv.rows, {
            state: args.state ?? 'all',
            query: args.query,
            protect: protections,
          })
          const sorted = sortRows(filtered, { sort: args.sort ?? 'lastActivity', direction: args.direction ?? 'desc' })
          // 先对完整过滤集排序，再分页（与源包视图一致），排序键与方向对结果生效。
          const limit = Number.isFinite(args.limit) ? Math.max(1, Math.min(500, Math.round(args.limit))) : 50
          const page = sorted.slice(0, limit)
          const header = `会话归档清单：共 ${sorted.length} 个会话（${summaryLine(inv.rows)}）${config.enabled ? '' : '；注意：总开关已关闭，策略不会自动执行'}`
          const body = page.length === 0 ? '（当前过滤条件下没有会话）' : page.map((row) => describeRow(row, protections)).join('\n')
          return text(`${header}\n${body}`)
        } catch (err) {
          return failure(`读取会话归档清单失败：${err.message}`)
        }
      },
    },
  )

  reg(
    'session_archive_stats',
    {
      title: '会话归档统计',
      description: '汇总 AGH 会话总数、已归档/未归档数量、归档时间未知数量与策略状态。只读。',
      parameters: Type.Object({ currentSessionId: CURRENT }),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute(args = {}) {
        try {
          const config = readConfig()
          const inv = loadInventory({})
          if (!inv.ok) return failure(`归档统计不可用：${inv.reason}。`)
          const protections = protectedReasons(inv.rows, args.currentSessionId)
          const archived = inv.rows.filter((row) => row.archived)
          const unknown = archived.filter((row) => typeof row.archivedAt !== 'number')
          const pinned = inv.rows.filter((row) => row.pinned)
          const protectedCount = inv.rows.filter((row) => protections.has(row.id)).length
          const state = readAutoState()
          return text(
            [
              `会话归档统计：共 ${inv.rows.length} 个会话，归档 ${archived.length} 个，未归档 ${inv.rows.length - archived.length} 个。`,
              `归档时间未知 ${unknown.length} 个（不在台账中的归档会话永不自动删除），固定 ${pinned.length} 个，受保护 ${protectedCount} 个。`,
              `策略：总开关 ${config.enabled ? '开' : '关'}，自动归档 ${config.autoArchiveEnabled ? `开（${config.autoArchiveDays} 天）` : '关'}，自动清理 ${config.autoDeleteEnabled ? `开（${config.autoDeleteDays} 天）` : '关'}，巡检间隔 ${config.checkIntervalMin} 分钟。`,
              `台账：${ledgerPath()}`,
              `上次巡检：${state.ranAt ? `${fmtTime(Date.parse(state.ranAt))}（归档 ${state.archives ?? 0}，删除 ${state.deletes ?? 0}）` : '尚未运行'}`,
            ].join('\n'),
          )
        } catch (err) {
          return failure(`统计会话档案失败：${err.message}`)
        }
      },
    },
  )

  reg(
    'session_archive_plan',
    {
      title: '会话删除计划',
      description: '预览族级删除计划：直接选中的会话加上它的全部后代为一族；族内任一成员受保护（运行中/当前会话）则整族跳过。只读，不删除。',
      parameters: Type.Object({ ids: IDS, currentSessionId: CURRENT }),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute(args = {}) {
        try {
          const inv = loadInventory({})
          if (!inv.ok) return failure(`删除计划不可用：${inv.reason}。`)
          const protections = protectedReasons(inv.rows, args.currentSessionId)
          const plan = planDelete(inv.rows, args.ids ?? [], protections)
          const lines = [`删除计划：${plan.families.length} 个会话族，共 ${plan.targets.length} 个会话可删除，跳过 ${plan.skipped.length} 项。`]
          for (const family of plan.families) {
            lines.push(`- 会话族（${family.length} 个）：${family.join(', ')}`)
          }
          for (const skip of plan.skipped) lines.push(`- 跳过 ${skip.id}：${skip.reason}`)
          lines.push('注意：执行 session_archive_delete 会连同宿主会话台账、事件与会话视图一起移除，不可恢复。')
          return text(lines.join('\n'))
        } catch (err) {
          return failure(`生成删除计划失败：${err.message}`)
        }
      },
    },
  )

  reg(
    'session_archive_policy_get',
    {
      title: '读取归档策略',
      description: '读取自动归档/自动清理策略与上次巡检结果。只读。',
      parameters: Type.Object({}),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute() {
        try {
          const config = readConfig()
          const state = readAutoState()
          return text(
            [
              `归档策略：总开关 ${config.enabled ? '开' : '关'}；自动归档 ${config.autoArchiveEnabled ? '开' : '关'}（最近活动超过 ${config.autoArchiveDays} 天）；自动清理 ${config.autoDeleteEnabled ? '开' : '关'}（归档超过 ${config.autoDeleteDays} 天）；补记归档时间 ${config.recordManualArchive ? '开' : '关'}；巡检间隔 ${config.checkIntervalMin} 分钟。`,
              `上次巡检：${state.ranAt ? `${fmtTime(Date.parse(state.ranAt))}（归档 ${state.archives ?? 0}，删除 ${state.deletes ?? 0}）` : '尚未运行'}。`,
              `说明：归档时间只来自台账 ${ledgerPath()}，不在台账中的归档会话永不自动删除。`,
            ].join('\n'),
          )
        } catch (err) {
          return failure(`读取归档策略失败：${err.message}`)
        }
      },
    },
  )

  reg(
    'session_archive_archive',
    {
      title: '归档会话',
      description: '把指定会话移出活动清单：写宿主会话偏好表 session_preferences.archived（宿主会话清单即读该表，归档同时解除固定）并回读复核，随后在归档台账中记录归档时间。dryRun=true 时只预览。',
      parameters: Type.Object({ ids: IDS, dryRun: DRY_RUN }),
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
      async execute(args = {}) {
        try {
          const config = readConfig()
          if (!config.enabled) return text('总开关已关闭（enabled=false），未执行任何归档。可在 session_archive_policy_set 中重新开启。')
          const inv = loadInventory({})
          if (!inv.ok) return failure(`无法归档：${inv.reason}`)
          const results = archiveSessions(inv.rows, args.ids ?? [], { dryRun: args.dryRun === true })
          const report = formatResults('归档', results)
          return results.length > 0 && results.every((row) => row.status === 'failed') ? failure(report) : text(report)
        } catch (err) {
          return failure(`归档会话失败：${err.message}`)
        }
      },
    },
  )

  reg(
    'session_archive_restore',
    {
      title: '取消归档',
      description: '把指定会话恢复到活动清单：写宿主会话偏好表 session_preferences.archived=0 并回读复核，随后移除其台账归档时间。dryRun=true 时只预览。',
      parameters: Type.Object({ ids: IDS, dryRun: DRY_RUN }),
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
      async execute(args = {}) {
        try {
          const config = readConfig()
          if (!config.enabled) return text('总开关已关闭（enabled=false），未执行任何取消归档。')
          const inv = loadInventory({})
          if (!inv.ok) return failure(`无法取消归档：${inv.reason}`)
          const results = restoreSessions(inv.rows, args.ids ?? [], { dryRun: args.dryRun === true })
          const report = formatResults('取消归档', results)
          return results.length > 0 && results.every((row) => row.status === 'failed') ? failure(report) : text(report)
        } catch (err) {
          return failure(`取消归档失败：${err.message}`)
        }
      },
    },
  )

  reg(
    'session_archive_policy_set',
    {
      title: '更新归档策略',
      description: '校验并写入自动归档/自动清理策略；天数 1–3650、巡检间隔 15–1440 分钟，越界值被拒绝并沿用旧值。',
      parameters: Type.Object({
        enabled: Type.Optional(Type.Boolean({ description: '总开关。' })),
        autoArchiveEnabled: Type.Optional(Type.Boolean({ description: '自动归档开关。' })),
        autoArchiveDays: Type.Optional(Type.Number({ minimum: 1, maximum: 3650, description: '最近活动超过多少天自动归档。' })),
        autoDeleteEnabled: Type.Optional(Type.Boolean({ description: '自动清理开关。' })),
        autoDeleteDays: Type.Optional(Type.Number({ minimum: 1, maximum: 3650, description: '归档超过多少天自动删除。' })),
        recordManualArchive: Type.Optional(Type.Boolean({ description: '为已归档但无台账时间的会话补记 observed 条目（仅巡检时写入）。' })),
        checkIntervalMin: Type.Optional(Type.Number({ minimum: 15, maximum: 1440, description: '巡检间隔（分钟）。' })),
      }),
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
      async execute(args = {}) {
        try {
          const { config, rejected } = writeConfig(undefined, args)
          const lines = [
            `归档策略已更新：总开关 ${config.enabled ? '开' : '关'}；自动归档 ${config.autoArchiveEnabled ? '开' : '关'}（${config.autoArchiveDays} 天）；自动清理 ${config.autoDeleteEnabled ? '开' : '关'}（${config.autoDeleteDays} 天）；补记 ${config.recordManualArchive ? '开' : '关'}；巡检间隔 ${config.checkIntervalMin} 分钟。`,
          ]
          if (rejected.length > 0) lines.push(`已拒绝：${rejected.join('；')}`)
          return text(lines.join('\n'))
        } catch (err) {
          return failure(`更新归档策略失败：${err.message}`)
        }
      },
    },
  )

  reg(
    'session_archive_sweep',
    {
      title: '按策略巡检一轮',
      description: '按当前策略执行一轮：自动归档超过阈值的非固定会话，可选删除归档超过保留期的会话。缺省只预览；confirm=true 才会真正删除。总开关关闭时整轮不动作。',
      parameters: Type.Object({
        dryRun: Type.Optional(Type.Boolean({ description: '缺省 true：只预览。' })),
        confirm: Type.Optional(Type.Boolean({ description: 'true 时允许真正的物理删除。' })),
        currentSessionId: CURRENT,
      }),
      meta: { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: false },
      async execute(args = {}) {
        try {
          const config = readConfig()
          const inv = loadInventory({})
          if (!inv.ok) return failure(`巡检不可用：${inv.reason}`)
          const dryRun = args.dryRun !== false
          const result = runPolicy(inv.rows, {
            config,
            now: Date.now(),
            dryRun,
            confirm: args.confirm === true && dryRun === false,
            currentSessionId: args.currentSessionId,
          })
          if (result.ran === false) return text(result.reason)
          writeAutoState({
            ranAt: new Date().toISOString(),
            archives: result.archives.filter((row) => row.status === 'archived').length,
            deletes: result.deletes.filter((row) => row.status === 'deleted').length,
            dryRun,
          })
          const lines = [
            `巡检${dryRun ? '（预览）' : ''}：归档 ${result.archives.length} 个（${result.archives.filter((row) => row.status === 'archived').length} 个已归档），删除 ${result.deletes.length} 个（${result.deletes.filter((row) => row.status === 'deleted').length} 个已删除），补记 ${result.observed.length} 个。`,
          ]
          for (const row of result.archives) lines.push(`- 归档 ${row.id}：${row.status}${row.detail ? `（${row.detail}）` : ''}`)
          for (const row of result.deletes) lines.push(`- 删除 ${row.id}：${row.status}`)
          if (result.observed.length > 0) lines.push(`- 补记：${result.observed.join(', ')}`)
          if (dryRun) lines.push('预览模式：未改动任何会话，也未写入台账；确认后传 dryRun=false 与 confirm=true 才会真正删除。')
          return text(lines.join('\n'))
        } catch (err) {
          return failure(`巡检失败：${err.message}`)
        }
      },
    },
  )

  reg(
    'session_archive_delete',
    {
      title: '物理删除会话',
      description: '按会话 id 物理删除宿主存储中的会话（台账、事件、会话视图），父会话会连同全部后代整族删除；族内任一成员受保护则整族跳过。不可恢复，必须 confirm=true。',
      parameters: Type.Object({ ids: IDS, confirm: Type.Boolean({ description: '必须为 true 才会真正删除。' }), currentSessionId: CURRENT }),
      meta: { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: false },
      async execute(args = {}) {
        try {
          const config = readConfig()
          if (!config.enabled) return text('总开关已关闭（enabled=false），未删除任何会话。')
          if (args.confirm !== true) return text('拒绝删除：必须显式传 confirm=true。')
          const inv = loadInventory({})
          if (!inv.ok) return failure(`无法删除：${inv.reason}`)
          const plan = planDelete(inv.rows, args.ids ?? [], protectedReasons(inv.rows, args.currentSessionId))
          if (plan.targets.length === 0) {
            const detail = plan.skipped.map((row) => `${row.id}（${row.reason}）`).join('；')
            return text(`没有可删除的会话：${detail || '未提供有效 id'}。`)
          }
          const outcome = deleteSessions(inv.rows, args.ids ?? [], { currentSessionId: args.currentSessionId })
          const report = formatResults('物理删除', outcome.results)
          return outcome.deleted.length === 0 ? failure(report) : text(report)
        } catch (err) {
          return failure(`物理删除失败：${err.message}`)
        }
      },
    },
  )
  // 自动维护执行器：按 checkIntervalMin 定时跑策略，与源包的 armScheduler 对应。
  // 总开关关闭或两个自动开关都关时不动作；每轮只在真正执行后更新巡检状态。
  const armScheduler = () => {
    let timer
    const tick = () => {
      try {
        const config = readConfig()
        if (!config.enabled) return
        if (!config.autoArchiveEnabled && !config.autoDeleteEnabled) return
        const inv = loadInventory({})
        if (!inv.ok) return
        const result = runPolicy(inv.rows, { config, dryRun: false, confirm: true })
        if (result.ran === false) return
        writeAutoState({
          ranAt: new Date().toISOString(),
          archives: result.archives.filter((row) => row.status === 'archived').length,
          deletes: result.deletes.filter((row) => row.status === 'deleted').length,
          dryRun: false,
        })
      } catch {
        // 定时巡检失败不影响宿主；下一轮继续尝试。
      }
    }
    const periodMin = Math.max(15, Math.min(1440, readConfig().checkIntervalMin || 60))
    timer = setInterval(tick, periodMin * 60_000)
    timer.unref?.()
    return () => clearInterval(timer)
  }
  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => armScheduler(), 'agh-session-archive: scheduler')
    } catch {
      armScheduler()
    }
  } else {
    armScheduler()
  }

}

function formatResults(action, results) {
  if (results.length === 0) return `${action}：没有目标会话。`
  const counts = { archived: 0, restored: 0, deleted: 0, planned: 0, skipped: 0, failed: 0 }
  const lines = []
  for (const row of results) {
    if (counts[row.status] !== undefined) counts[row.status] += 1
    lines.push(`- ${row.id}：${row.status}${row.reason ? `（${row.reason}）` : ''}${row.detail ? ` ${row.detail}` : ''}`)
  }
  return `${action}结果：${Object.entries(counts)
    .filter(([, value]) => value > 0)
    .map(([key, value]) => `${key} ${value}`)
    .join('，')}\n${lines.join('\n')}`

}

export const name = 'agh-session-archive'
export const inject = ['tools', 'slots']
export const main = { name, inject, apply }

// 会话档案的本地实现：清单扫描、归档台账、族级删除计划、自动策略与物理删除。
//
// 上游宿主把会话存在工作区注册表里，再由 Web 路由暴露归档接口；AGH 没有该宿主服务，
// 因此本插件把同样的领域规则落在自己的状态目录（默认 <AGH_HOME>/session-archive）与
// 一个可扫描的会话根目录（默认 <AGH_HOME>/sessions，可用参数或 AGH_SESSION_ARCHIVE_SESSIONS 覆盖）。
//
// 固定语义（与源包一致）：
//   - 归档台账是归档时间的唯一事实源；台账里没有条目的归档会话时间未知，永不自动删除。
//   - 自动归档看最近活动时间；自动删除看台账归档时间，且必须早于本轮扫描开始时刻。
//   - 删除按族（直接选中 + 全部后代）分组；族内任一成员受保护则整族跳过，绝不半删。
//   - 删除只允许来自清单扫描出的目录，realpath 必须位于会话根之内且不等于根本身。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DAY_MS = 86_400_000
export const LEDGER_FILE = 'archive-ledger.json'
export const CONFIG_FILE = 'config.json'
export const AUTO_STATE_FILE = 'auto-state.json'

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  autoArchiveEnabled: false,
  autoArchiveDays: 7,
  autoDeleteEnabled: false,
  autoDeleteDays: 7,
  recordManualArchive: false,
  checkIntervalMin: 60,
})

const LIMITS = {
  autoArchiveDays: [1, 3650],
  autoDeleteDays: [1, 3650],
  checkIntervalMin: [15, 1440],
}

const SESSION_MARKERS = ['session.json', 'meta.json', 'messages.jsonl', 'events.jsonl', 'session.jsonl']
const PROTECTION_RANK = { running: 1, attached: 2, current: 3, 'in-flight': 4 }

export function agHome() {
  const explicit = typeof process.env.AGH_HOME === 'string' ? process.env.AGH_HOME.trim() : ''
  return explicit || path.join(os.homedir(), '.agh')
}

export function stateRoot(override) {
  const trimmed = typeof override === 'string' ? override.trim() : ''
  if (trimmed) return path.resolve(trimmed)
  const env = typeof process.env.AGH_SESSION_ARCHIVE_ROOT === 'string' ? process.env.AGH_SESSION_ARCHIVE_ROOT.trim() : ''
  return env ? path.resolve(env) : path.join(agHome(), 'session-archive')
}

export function sessionsRoot(override) {
  const trimmed = typeof override === 'string' ? override.trim() : ''
  if (trimmed) return path.resolve(trimmed)
  const env = typeof process.env.AGH_SESSION_ARCHIVE_SESSIONS === 'string' ? process.env.AGH_SESSION_ARCHIVE_SESSIONS.trim() : ''
  return env ? path.resolve(env) : path.join(agHome(), 'sessions')
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 1), 'utf8')
    fs.renameSync(temp, file)
  } catch (error) {
    try { fs.unlinkSync(temp) } catch {}
    throw error
  }
}

/* ---------------------------------------------------------------- 台账 */

export function readLedger(root) {
  const raw = readJson(path.join(root, LEDGER_FILE), null)
  const doc = { version: 1, entries: {} }
  if (!raw || typeof raw !== 'object' || raw.version !== 1 || typeof raw.entries !== 'object' || raw.entries === null) return doc
  for (const [id, value] of Object.entries(raw.entries)) {
    if (!value || typeof value !== 'object') continue
    if (typeof value.archivedAt !== 'number' || !Number.isFinite(value.archivedAt)) continue
    const source = value.source === 'auto' || value.source === 'observed' ? value.source : 'manual'
    doc.entries[id] = { archivedAt: value.archivedAt, source }
  }
  return doc
}

export function writeLedger(root, ledger) {
  writeJsonAtomic(path.join(root, LEDGER_FILE), { version: 1, entries: ledger.entries })
}

export function ledgerPath(root) {
  return path.join(root, LEDGER_FILE)
}

/* ---------------------------------------------------------------- 配置 */

function clampDays(value, [min, max]) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const rounded = Math.round(value)
  if (rounded < min || rounded > max) return undefined
  return rounded
}

export function resolveConfig(patch = {}) {
  const next = { ...DEFAULT_CONFIG }
  if (!patch || typeof patch !== 'object') return next
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled
  if (typeof patch.autoArchiveEnabled === 'boolean') next.autoArchiveEnabled = patch.autoArchiveEnabled
  if (typeof patch.autoDeleteEnabled === 'boolean') next.autoDeleteEnabled = patch.autoDeleteEnabled
  if (typeof patch.recordManualArchive === 'boolean') next.recordManualArchive = patch.recordManualArchive
  const archiveDays = clampDays(patch.autoArchiveDays, LIMITS.autoArchiveDays)
  if (archiveDays !== undefined) next.autoArchiveDays = archiveDays
  const deleteDays = clampDays(patch.autoDeleteDays, LIMITS.autoDeleteDays)
  if (deleteDays !== undefined) next.autoDeleteDays = deleteDays
  const interval = clampDays(patch.checkIntervalMin, LIMITS.checkIntervalMin)
  if (interval !== undefined) next.checkIntervalMin = interval
  return next
}

export function readConfig(root) {
  const raw = readJson(path.join(root, CONFIG_FILE), null)
  return resolveConfig(raw && typeof raw === 'object' ? raw : {})
}

export function writeConfig(root, patch) {
  const current = readConfig(root)
  const merged = { ...current }
  if (patch && typeof patch === 'object') {
    for (const key of Object.keys(DEFAULT_CONFIG)) {
      if (patch[key] !== undefined) merged[key] = patch[key]
    }
  }
  const next = resolveConfig(merged)
  writeJsonAtomic(path.join(root, CONFIG_FILE), next)
  return next
}

export function readAutoState(root) {
  const raw = readJson(path.join(root, AUTO_STATE_FILE), null)
  return raw && typeof raw === 'object' ? raw : { version: 1 }
}

export function writeAutoState(root, state) {
  writeJsonAtomic(path.join(root, AUTO_STATE_FILE), { version: 1, ...state })
}

/* ---------------------------------------------------------------- 清单 */

function safeStat(target) {
  try {
    return fs.lstatSync(target)
  } catch {
    return null
  }
}

function walkFiles(dir, depth, acc) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return acc
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      if (depth < 3) walkFiles(full, depth + 1, acc)
      continue
    }
    if (!entry.isFile()) continue
    const stat = safeStat(full)
    if (!stat) continue
    acc.push({ full, name: entry.name, size: stat.size, mtime: stat.mtimeMs })
  }
  return acc
}

function readSessionMeta(dir) {
  for (const name of ['session.json', 'meta.json']) {
    const value = readJson(path.join(dir, name), null)
    if (value && typeof value === 'object') return value
  }
  return null
}

function isSessionDir(dir) {
  for (const marker of SESSION_MARKERS) {
    const stat = safeStat(path.join(dir, marker))
    if (stat && stat.isFile()) return true
  }
  return false
}

function listSessionDirs(root) {
  let entries
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return { dirs: [], missing: true, error: null }
  }
  const dirs = []
  for (const entry of entries) {
    const full = path.join(root, entry.name)
    if (entry.isSymbolicLink()) continue
    if (!entry.isDirectory()) continue
    if (isSessionDir(full)) {
      dirs.push(full)
      continue
    }
    let nested = []
    try {
      nested = fs.readdirSync(full, { withFileTypes: true })
    } catch {
      continue
    }
    for (const child of nested) {
      if (!child.isDirectory() || child.isSymbolicLink()) continue
      const nestedFull = path.join(full, child.name)
      if (isSessionDir(nestedFull)) dirs.push(nestedFull)
    }
  }
  return { dirs, missing: false, error: null }
}

/**
 * 扫描会话根，产出与源包同形的行：id、标题、工作区、归档状态与来源、最近活动、
 * 大小、运行中标记、父子关系与数据问题清单。
 */
export function buildInventory({ root, ledger, currentSessionId, limitFiles = 4000 }) {
  const scanned = listSessionDirs(root)
  if (scanned.missing) return { root, missing: true, rows: [], issues: [`会话根不存在：${root}`] }

  const byId = new Map()
  const invalidDirs = []
  let fileBudget = limitFiles

  for (const dir of scanned.dirs) {
    const id = path.basename(dir)
    if (byId.has(id)) {
      invalidDirs.push(`${id}（多目录同名，已忽略后者）`)
      continue
    }
    let real
    try {
      real = fs.realpathSync(dir)
    } catch {
      invalidDirs.push(`${id}（路径不可解析）`)
      continue
    }
    const meta = readSessionMeta(dir)
    const files = fileBudget > 0 ? walkFiles(dir, 0, []) : []
    fileBudget -= files.length
    let sizeBytes = 0
    let newest = 0
    for (const file of files) {
      sizeBytes += file.size
      if (file.mtime > newest) newest = file.mtime
    }
    const lastActivityAt =
      typeof meta?.lastActivityAt === 'number' && Number.isFinite(meta.lastActivityAt)
        ? meta.lastActivityAt
        : newest > 0
          ? newest
          : undefined
    const archivedEntry = ledger.entries[id]
    const metaArchived = meta?.archived === true
    const archived = archivedEntry !== undefined || metaArchived
    const archivedAt = archivedEntry?.archivedAt
    const parentId = typeof meta?.parentId === 'string' && meta.parentId ? meta.parentId : undefined
    const row = {
      id,
      dir: real,
      title: typeof meta?.title === 'string' && meta.title.trim() ? meta.title.trim() : undefined,
      createdAt: typeof meta?.createdAt === 'number' && Number.isFinite(meta.createdAt) ? meta.createdAt : undefined,
      cwd: typeof meta?.cwd === 'string' ? meta.cwd : undefined,
      workspaceIds: Array.isArray(meta?.workspaceIds) ? meta.workspaceIds.filter((value) => typeof value === 'string') : [],
      archived,
      archivedAt,
      archivedAtSource: archivedEntry?.source,
      lastActivityAt,
      lastActivityReliable: lastActivityAt !== undefined,
      sizeBytes,
      running: meta?.running === true,
      hostProtectedReason: meta?.attached === true ? 'attached' : meta?.['in-flight'] === true ? 'in-flight' : undefined,
      parentId,
      childIds: [],
      childCount: 0,
      issues: [],
    }
    if (row.title === undefined) row.issues.push('no-title')
    if (row.archived && row.archivedAt === undefined) row.issues.push('no-archive-time')
    if (row.sizeBytes === 0) row.issues.push('no-data')
    byId.set(id, row)
  }

  const rows = [...byId.values()]
  for (const row of rows) {
    if (row.parentId === row.id) row.parentId = undefined
  }
  for (const row of rows) {
    if (!row.parentId) continue
    const parent = byId.get(row.parentId)
    if (!parent) continue
    parent.childIds.push(row.id)
    parent.childCount = parent.childIds.length
  }
  const protections = protectedReasons(rows, currentSessionId)
  for (const row of rows) {
    row.protectedReason = protections.get(row.id)
  }
  return { root, missing: false, rows: sortRows(rows), issues: invalidDirs }
}

const SORT_KEYS = ['lastActivity', 'activity', 'archivedAt', 'createdAt', 'title', 'size']

/**
 * 排序与源包 selection.sortRows 一致：未知时间/大小始终排在最后（与方向无关），
 * 相等时按 id 升序稳定收尾；title 缺省按空串比较。
 */
export function sortRows(rows, { sort = 'lastActivity', direction = 'desc' } = {}) {
  const requested = SORT_KEYS.includes(sort) ? sort : 'lastActivity'
  const key = requested === 'activity' ? 'lastActivity' : requested
  const sign = direction === 'asc' ? 1 : -1
  const timeOf = (row) => {
    if (key === 'archivedAt') return row.archivedAt
    if (key === 'createdAt') return row.createdAt
    return row.lastActivityAt
  }
  return [...rows].sort((a, b) => {
    if (key === 'title') {
      const left = a.title ?? ''
      const right = b.title ?? ''
      if (left !== right) return sign * left.localeCompare(right)
      return a.id.localeCompare(b.id)
    }
    if (key === 'size') {
      const left = a.sizeBytes
      const right = b.sizeBytes
      if (left === undefined && right === undefined) return a.id.localeCompare(b.id)
      if (left === undefined) return 1
      if (right === undefined) return -1
      if (left !== right) return sign * (left - right)
      return a.id.localeCompare(b.id)
    }
    const left = timeOf(a)
    const right = timeOf(b)
    if (left === undefined && right === undefined) return a.id.localeCompare(b.id)
    if (left === undefined) return 1
    if (right === undefined) return -1
    if (left !== right) return sign * (left - right)
    return a.id.localeCompare(b.id)
  })
}

export function protectedReasons(rows, currentSessionId) {
  const map = new Map()
  const mark = (id, reason) => {
    const held = map.get(id)
    if (held !== undefined && (PROTECTION_RANK[held] ?? 0) >= (PROTECTION_RANK[reason] ?? 0)) return
    map.set(id, reason)
  }
  for (const row of rows) {
    if (row.running) mark(row.id, 'running')
    if (row.hostProtectedReason) mark(row.id, row.hostProtectedReason)
  }
  if (typeof currentSessionId === 'string' && currentSessionId) mark(currentSessionId, 'current')
  return map
}

export function filterRows(rows, { state = 'all', query, workspace, sort = 'lastActivity', direction = 'desc', limit = 50 } = {}) {
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
  let filtered = rows
  if (state === 'archived') filtered = filtered.filter((row) => row.archived)
  else if (state === 'active') filtered = filtered.filter((row) => !row.archived)
  else if (state === 'protected') filtered = filtered.filter((row) => row.protectedReason !== undefined)
  else if (state === 'issues') filtered = filtered.filter((row) => row.issues.length > 0)
  if (typeof workspace === 'string' && workspace) {
    filtered = filtered.filter((row) => row.workspaceIds.includes(workspace))
  }
  if (needle) {
    filtered = filtered.filter((row) =>
      [row.id, row.title, row.cwd].filter(Boolean).some((value) => String(value).toLowerCase().includes(needle)),
    )
  }
  const ordered = sortRows(filtered, { sort, direction })
  const cap = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.round(limit))) : 50
  return { total: ordered.length, rows: ordered.slice(0, cap), truncated: ordered.length > cap, sort, direction }
}

/* ---------------------------------------------------------------- 观察补记 */

/**
 * 只对“已归档但没有台账归档时间”的会话补记 observed 条目；unreadable 与 no-data
 * 的残留没有可信观察价值，排除在外（与源包 observedArchiveIds 一致）。
 */
export function observedArchiveIds(rows) {
  const ids = []
  for (const row of rows) {
    if (row.archived !== true) continue
    if (row.archivedAt !== undefined) continue
    if (row.issues.includes('unreadable') || row.issues.includes('no-data')) continue
    ids.push(row.id)
  }
  return ids
}

export function projectObservedArchives(rows, backfilled, now) {
  return rows.map((row) =>
    backfilled.has(row.id)
      ? {
          ...row,
          archivedAt: now,
          archivedAtSource: 'observed',
          issues: row.issues.filter((issue) => issue !== 'no-archive-time'),
        }
      : row,
  )
}

/**
 * recordManualArchive 开关的落地点：观察时刻为缺台账时间的归档会话补记一条
 * observed 条目，保留期从此起算。返回补记的 id（开关关闭时为空）。
 */
export function recordObservedArchives({ root, ledger, rows, config, now = Date.now(), dryRun = false }) {
  if (!config || config.recordManualArchive !== true) return []
  const ids = observedArchiveIds(rows)
  if (ids.length === 0 || dryRun) return ids
  for (const id of ids) ledger.entries[id] = { archivedAt: now, source: 'observed' }
  writeLedger(root, ledger)
  return ids
}

/* ---------------------------------------------------------------- 族与计划 */

export function descendantsOf(rows, id) {
  const childIds = new Map(rows.map((row) => [row.id, row.childIds]))
  const seen = new Set()
  const queue = [...(childIds.get(id) ?? [])]
  while (queue.length > 0) {
    const current = queue.pop()
    if (seen.has(current)) continue
    seen.add(current)
    for (const child of childIds.get(current) ?? []) {
      if (!seen.has(child)) queue.push(child)
    }
  }
  return [...seen]
}

/**
 * 权威删除计划：直接 id 不存在记 not-found；自身受保护保留自身原因；
 * 族内任一成员受保护则整族 family-protected；其余目标取安全族的并集。
 */
export function planDelete(rows, directIds, protections) {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const targets = new Set()
  const skipped = []
  const skippedIds = new Set()
  const directSet = new Set(directIds)
  const seenDirect = new Set()
  const pushSkipped = (entry) => {
    if (skippedIds.has(entry.id)) return
    skippedIds.add(entry.id)
    skipped.push(entry)
  }
  for (const id of directIds) {
    if (seenDirect.has(id)) continue
    seenDirect.add(id)
    const row = byId.get(id)
    if (!row) {
      pushSkipped({ id, status: 'skipped', reason: 'not-found' })
      continue
    }
    const ownReason = protections.get(id)
    if (ownReason !== undefined) {
      pushSkipped({ id, status: 'skipped', reason: ownReason })
      continue
    }
    const family = [id, ...descendantsOf(rows, id)]
    const blocker = family.find((member) => protections.has(member))
    if (blocker !== undefined) {
      for (const member of family) {
        if (targets.has(member) || skippedIds.has(member)) continue
        if (directSet.has(member) && protections.has(member)) continue
        pushSkipped({ id: member, status: 'skipped', reason: 'family-protected', detail: `${blocker}:${protections.get(blocker)}` })
      }
      continue
    }
    for (const member of family) targets.add(member)
  }
  let totalBytes = 0
  for (const id of targets) {
    const size = byId.get(id)?.sizeBytes
    if (typeof size === 'number') totalBytes += size
  }
  return {
    direct: [...seenDirect],
    descendants: [...targets].filter((id) => !seenDirect.has(id)),
    skipped,
    targets: [...targets],
    totalBytes,
  }
}

/* ---------------------------------------------------------------- 自动规则 */

export function autoArchiveCandidates(rows, { days, now, protections }) {
  const threshold = days * DAY_MS
  const candidates = []
  for (const row of rows) {
    if (row.archived) continue
    if (!row.lastActivityReliable || row.lastActivityAt === undefined) continue
    if (protections.has(row.id)) continue
    if (now - row.lastActivityAt <= threshold) continue
    candidates.push({ id: row.id, lastActivityAt: row.lastActivityAt })
  }
  return candidates.sort((a, b) => a.lastActivityAt - b.lastActivityAt)
}

export function autoDeleteSeedCandidates(rows, { retainDays, now, runStartedAt, protections }) {
  const threshold = retainDays * DAY_MS
  const candidates = []
  for (const row of rows) {
    if (!row.archived || row.archivedAt === undefined) continue
    if (protections.has(row.id)) continue
    if (row.archivedAt >= runStartedAt) continue
    if (now - row.archivedAt <= threshold) continue
    candidates.push({ id: row.id, archivedAt: row.archivedAt })
  }
  return candidates.sort((a, b) => a.archivedAt - b.archivedAt)
}

/* ---------------------------------------------------------------- 归档 / 恢复 */

export function archiveSessions({ root, ledger, rows, ids, source = 'manual', dryRun = false, force = false, now = Date.now() }) {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const result = { count: 0, ids: [], unknown: [], alreadyArchived: [], protected: [], dryRun }
  for (const id of ids) {
    const row = byId.get(id)
    if (!row) {
      result.unknown.push(id)
      continue
    }
    if (row.protectedReason && !force) {
      result.protected.push(`${id}（${row.protectedReason}）`)
      continue
    }
    if (ledger.entries[id]) {
      result.alreadyArchived.push(id)
      continue
    }
    result.ids.push(id)
    if (!dryRun) ledger.entries[id] = { archivedAt: now, source }
  }
  result.count = result.ids.length
  if (!dryRun) writeLedger(root, ledger)
  return result
}

export function restoreSessions({ root, ledger, rows, ids, dryRun = false }) {
  const known = new Set(rows.map((row) => row.id))
  const result = { count: 0, ids: [], unknown: [], notArchived: [], dryRun }
  for (const id of ids) {
    if (!known.has(id)) {
      result.unknown.push(id)
      continue
    }
    if (!ledger.entries[id]) {
      result.notArchived.push(id)
      continue
    }
    result.ids.push(id)
    if (!dryRun) delete ledger.entries[id]
  }
  result.count = result.ids.length
  if (!dryRun) writeLedger(root, ledger)
  return result
}

/* ---------------------------------------------------------------- 物理删除 */

function insideRoot(root, target) {
  let realRoot
  let realTarget
  try {
    realRoot = fs.realpathSync(root)
    realTarget = fs.realpathSync(target)
  } catch {
    return false
  }
  if (realTarget === realRoot) return false
  return realTarget.startsWith(realRoot + path.sep)
}

/**
 * 物理删除：仅接受清单中出现的会话目录；逐个 realpath 校验后删除，
 * 删除后复核目录已不存在才移除台账条目，否则保留台账（归档时间）供重试。
 */
export function deleteSessions({ root, sessions, ledger, rows, ids, dryRun = false }) {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const result = { deleted: [], failed: [], unknown: [], dryRun, releasedBytes: 0 }
  for (const id of ids) {
    const row = byId.get(id)
    if (!row) {
      result.unknown.push(id)
      continue
    }
    if (dryRun) {
      result.deleted.push({ id, bytes: row.sizeBytes ?? 0 })
      continue
    }
    if (!insideRoot(sessions, row.dir)) {
      result.failed.push({ id, reason: 'error', detail: 'session directory escaped the sessions root' })
      continue
    }
    try {
      fs.rmSync(row.dir, { recursive: true, force: false })
    } catch (error) {
      result.failed.push({ id, reason: 'error', detail: (error && error.message) || String(error) })
      continue
    }
    if (fs.existsSync(row.dir)) {
      result.failed.push({ id, reason: 'error', detail: 'session directory still present after delete' })
      continue
    }
    delete ledger.entries[id]
    result.deleted.push({ id, bytes: row.sizeBytes ?? 0 })
    result.releasedBytes += row.sizeBytes ?? 0
  }
  if (!dryRun && (result.deleted.length > 0 || result.failed.length > 0)) writeLedger(root, ledger)
  return result
}

/* ---------------------------------------------------------------- 统计与策略扫描 */

export function computeStats(rows, now = Date.now()) {
  const archived = rows.filter((row) => row.archived)
  const active = rows.filter((row) => !row.archived)
  const sizes = rows.reduce((sum, row) => sum + (row.sizeBytes ?? 0), 0)
  const archivedBytes = archived.reduce((sum, row) => sum + (row.sizeBytes ?? 0), 0)
  const knownArchiveTimes = archived.filter((row) => row.archivedAt !== undefined)
  const oldestArchive = knownArchiveTimes.length
    ? Math.min(...knownArchiveTimes.map((row) => row.archivedAt))
    : undefined
  return {
    total: rows.length,
    active: active.length,
    archived: archived.length,
    archivedWithoutTime: archived.length - knownArchiveTimes.length,
    protected: rows.filter((row) => row.protectedReason !== undefined).length,
    issues: rows.filter((row) => row.issues.length > 0).length,
    bytes: sizes,
    archivedBytes,
    oldestArchiveAt: oldestArchive,
    generatedAt: now,
  }
}

/**
 * 自动策略一轮：自动归档看最近活动，自动删除看台账归档时间。
 * dryRun 缺省为 true；真正删除还要求 confirm=true，否则只给出候选与预览。
 */
export function runPolicy({ root, sessions, rows, ledger, config, now = Date.now(), runStartedAt = now, dryRun = true, confirm = false }) {
  // recordManualArchive：先为缺台账时间的归档会话补记观察时刻，保留期从此起算；
  // 补记时间等于本轮开始时刻，因此它不会在同一轮里成为删除候选（与源包一致）。
  const observed = recordObservedArchives({
    root,
    ledger,
    rows,
    config,
    now: runStartedAt,
    dryRun,
  })
  const workingRows = observed.length > 0 ? projectObservedArchives(rows, new Set(observed), runStartedAt) : rows
  const protections = new Map(workingRows.filter((row) => row.protectedReason).map((row) => [row.id, row.protectedReason]))
  const archiveCandidates = config.autoArchiveEnabled
    ? autoArchiveCandidates(workingRows, { days: config.autoArchiveDays, now, protections })
    : []
  const deleteSeeds = config.autoDeleteEnabled && config.enabled
    ? autoDeleteSeedCandidates(workingRows, { retainDays: config.autoDeleteDays, now, runStartedAt, protections })
    : []
  const plan = deleteSeeds.length > 0 ? planDelete(workingRows, deleteSeeds.map((seed) => seed.id), protections) : { targets: [], skipped: [], descendants: [], totalBytes: 0 }

  const report = {
    dryRun,
    observed,
    archived: [],
    deleted: [],
    failed: [],
    skippedFamilies: plan.skipped,
    archiveCandidates: archiveCandidates.map((entry) => entry.id),
    deleteCandidates: plan.targets,
    releasedBytes: 0,
    nextCheckAt: now + config.checkIntervalMin * 60_000,
  }
  if (dryRun) return report

  if (archiveCandidates.length > 0) {
    const archived = archiveSessions({ root, ledger, rows, ids: archiveCandidates.map((entry) => entry.id), source: 'auto', now })
    report.archived = archived.ids
  }
  if (plan.targets.length > 0) {
    if (!confirm) {
      report.needsConfirm = true
    } else {
      const deleted = deleteSessions({ root, sessions, ledger, rows, ids: plan.targets })
      report.deleted = deleted.deleted.map((entry) => entry.id)
      report.failed = deleted.failed
      report.releasedBytes = deleted.releasedBytes
      ledger = readLedger(root)
    }
  }
  writeAutoState(root, { lastRunAt: now, lastArchiveRun: report.archived.length, lastDeleteRun: report.deleted.length, nextCheckAt: report.nextCheckAt })
  return report
}

// 宿主会话存储适配层。
//
// AGH 的会话不是每会话一个目录，而是两处宿主存储：
//   <AGH_HOME>/data/sessions.db                        会话台账（sessions / events / registers / writer_claims …）
//   <AGH_HOME>/data/tables/_40agnes_2fdaemon.db        守护进程侧会话视图（session_workspaces / session_preferences / session_title_instances）
// 清单只读这两处（只读连接，不写），归档与取消归档走宿主协议方法 session.archive，物理删除只按会话 id
// 删除上述两处存储中的该会话行，绝不接受调用方给出的路径，也不删除任何文件系统目录。
// 归档时间仍只记在插件自己的台账里（<AGH_HOME>/session-archive/archive-ledger.json），
// 台账没有条目的归档会话按“归档时间未知”处理，永不自动删除。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const DAY = 24 * 60 * 60 * 1000
const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  autoArchiveEnabled: false,
  autoArchiveDays: 7,
  autoDeleteEnabled: false,
  autoDeleteDays: 7,
  recordManualArchive: false,
  checkIntervalMin: 60,
})

export function agHome() {
  const explicit = process.env.AGH_HOME
  if (typeof explicit === 'string' && explicit.trim() !== '') return path.resolve(explicit.trim())
  return path.join(os.homedir(), '.agh')
}

export function sessionsDbPath() {
  return path.join(agHome(), 'data', 'sessions.db')
}

export function daemonDbPath() {
  return path.join(agHome(), 'data', 'tables', '_40agnes_2fdaemon.db')
}

export function stateRoot(override) {
  if (typeof override === 'string' && override.trim() !== '') return path.resolve(override.trim())
  const env = process.env.AGH_SESSION_ARCHIVE_ROOT
  if (typeof env === 'string' && env.trim() !== '') return path.resolve(env.trim())
  return path.join(agHome(), 'session-archive')
}

export function ledgerPath(root) {
  return path.join(stateRoot(root), 'archive-ledger.json')
}

export function configPath(root) {
  return path.join(stateRoot(root), 'config.json')
}

export function autoStatePath(root) {
  return path.join(stateRoot(root), 'auto-state.json')
}

function readJson(file, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
}

export function readConfig(root) {
  const raw = readJson(configPath(root), {})
  const next = { ...DEFAULT_CONFIG }
  if (typeof raw.enabled === 'boolean') next.enabled = raw.enabled
  if (typeof raw.autoArchiveEnabled === 'boolean') next.autoArchiveEnabled = raw.autoArchiveEnabled
  if (typeof raw.autoDeleteEnabled === 'boolean') next.autoDeleteEnabled = raw.autoDeleteEnabled
  if (typeof raw.recordManualArchive === 'boolean') next.recordManualArchive = raw.recordManualArchive
  for (const key of ['autoArchiveDays', 'autoDeleteDays']) {
    const value = raw[key]
    if (Number.isFinite(value) && value >= 1 && value <= 3650) next[key] = Math.round(value)
  }
  if (Number.isFinite(raw.checkIntervalMin) && raw.checkIntervalMin >= 15 && raw.checkIntervalMin <= 1440) {
    next.checkIntervalMin = Math.round(raw.checkIntervalMin)
  }
  return next
}

export function writeConfig(root, patch = {}) {
  const current = readConfig(root)
  const next = { ...current }
  const rejected = []
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled
  if (typeof patch.autoArchiveEnabled === 'boolean') next.autoArchiveEnabled = patch.autoArchiveEnabled
  if (typeof patch.autoDeleteEnabled === 'boolean') next.autoDeleteEnabled = patch.autoDeleteEnabled
  if (typeof patch.recordManualArchive === 'boolean') next.recordManualArchive = patch.recordManualArchive
  for (const key of ['autoArchiveDays', 'autoDeleteDays']) {
    const value = patch[key]
    if (value === undefined) continue
    if (Number.isFinite(value) && value >= 1 && value <= 3650) next[key] = Math.round(value)
    else rejected.push(`${key}=${value} 超出 1–3650 天`)
  }
  if (patch.checkIntervalMin !== undefined) {
    const value = patch.checkIntervalMin
    if (Number.isFinite(value) && value >= 15 && value <= 1440) next.checkIntervalMin = Math.round(value)
    else rejected.push(`checkIntervalMin=${value} 超出 15–1440 分钟`)
  }
  writeJson(configPath(root), next)
  return { config: next, rejected }
}

export function readLedger(root) {
  const raw = readJson(ledgerPath(root), {})
  const entries = raw && typeof raw.entries === 'object' && raw.entries !== null ? raw.entries : {}
  const clean = {}
  for (const [id, entry] of Object.entries(entries)) {
    if (!entry || typeof entry !== 'object') continue
    if (typeof entry.archivedAt !== 'string') continue
    clean[id] = {
      archivedAt: entry.archivedAt,
      source: entry.source === 'observed' ? 'observed' : entry.source === 'auto' ? 'auto' : 'manual',
    }
  }
  return clean
}

export function writeLedger(root, entries) {
  writeJson(ledgerPath(root), { version: 1, updatedAt: new Date().toISOString(), entries })
}

export function readAutoState(root) {
  return readJson(autoStatePath(root), {})
}

export function writeAutoState(root, value) {
  writeJson(autoStatePath(root), value)
}

function openRead(file) {
  if (!fs.existsSync(file)) return null
  try {
    return new DatabaseSync(file, { readOnly: true })
  } catch {
    return null
  }
}

function parseTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

// 只读清单：宿主两处存储的并集，按会话 id 归一。
const REQUIRED_SESSION_COLUMNS = Object.freeze({
  sessions: ['session_key', 'parent_key', 'created_at'],
  writer_claims: ['session_key'],
})

// 宿主表结构核对：缺表或缺列属于宿主存储漂移，必须显式报错，不能被当成空清单静默吞掉。
function checkSchema(db, file) {
  const present = presentTables(db)
  for (const [table, needed] of Object.entries(REQUIRED_SESSION_COLUMNS)) {
    if (!present.has(table)) return `宿主会话库 ${file} 缺少表 ${table}`
    const columns = tableColumns(db, table)
    const missing = needed.filter((column) => !columns.includes(column))
    if (missing.length > 0) return `宿主会话库 ${file} 的 ${table} 缺少列 ${missing.join(', ')}`
  }
  return undefined
}

export function loadInventory({ root } = {}) {
  const sdbFile = sessionsDbPath()
  if (!fs.existsSync(sdbFile)) {
    // 全新 AGH_HOME 还没有会话库：这是空库，不是错误。
    return { ok: true, rows: [], ledger: readLedger(root), home: agHome(), empty: true }
  }
  const sdb = openRead(sdbFile)
  if (sdb === null) return { ok: false, reason: `AGH 会话库无法打开（可能被占用或损坏）：${sdbFile}` }
  const drift = checkSchema(sdb, sdbFile)
  if (drift !== undefined) {
    try {
      sdb.close()
    } catch {}
    return { ok: false, reason: `宿主会话库结构不匹配：${drift}` }
  }
  const ddb = openRead(daemonDbPath())
  const rows = new Map()
  try {
    const sessions = sdb.prepare('SELECT session_key, parent_key, created_at FROM sessions').all()
    for (const row of sessions) {
      rows.set(String(row.session_key), {
        id: String(row.session_key),
        parentId: typeof row.parent_key === 'string' ? row.parent_key : undefined,
        createdAt: parseTime(row.created_at),
        title: undefined,
        cwd: undefined,
        lastActivityAt: undefined,
        archived: false,
        pinned: false,
        running: false,
      })
    }
    for (const claim of sdb.prepare('SELECT session_key FROM writer_claims').all()) {
      const row = rows.get(String(claim.session_key))
      if (row) row.running = true
    }
  } catch (err) {
    return { ok: false, reason: `读取 AGH 会话库失败：${err.message}` }
  } finally {
    try {
      sdb.close()
    } catch {}
  }

  if (ddb !== null) {
    try {
      for (const row of ddb.prepare('SELECT session_key, cwd, title, last_active_at FROM session_workspaces').all()) {
        const target = rows.get(String(row.session_key))
        if (!target) continue
        if (typeof row.cwd === 'string') target.cwd = row.cwd
        if (typeof row.title === 'string' && row.title.trim() !== '') target.title = row.title
        const active = parseTime(row.last_active_at)
        if (active !== undefined) target.lastActivityAt = active
      }
      for (const row of ddb.prepare('SELECT session_key, title, archived, pinned_at FROM session_preferences').all()) {
        const target = rows.get(String(row.session_key))
        if (!target) continue
        if (Number(row.archived) === 1) target.archived = true
        if (row.pinned_at !== null && row.pinned_at !== undefined) target.pinned = true
        if (typeof row.title === 'string' && row.title.trim() !== '') target.title = row.title
      }
      for (const row of ddb.prepare('SELECT session_key, title FROM session_title_instances').all()) {
        const target = rows.get(String(row.session_key))
        if (target && typeof row.title === 'string' && row.title.trim() !== '') target.title = row.title
      }
    } catch {
      // 守护进程库缺失或版本不同不影响会话台账清单。
    } finally {
      try {
        ddb.close()
      } catch {}
    }
  }

  const ledger = readLedger(root)
  const list = [...rows.values()]
  for (const row of list) {
    const entry = ledger[row.id]
    if (entry) {
      row.archivedAt = parseTime(entry.archivedAt)
      row.archivedAtSource = entry.source
      if (!row.archived) row.archived = true
    } else {
      row.archivedAtSource = row.archived ? 'unknown' : undefined
    }
    if (row.createdAt === undefined && row.lastActivityAt !== undefined) row.createdAt = row.lastActivityAt
    if (row.lastActivityAt === undefined) row.lastActivityAt = row.createdAt
  }
  list.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
  return { ok: true, rows: list, ledger, home: agHome() }
}

export function protectedReasons(rows, currentSessionId) {
  const map = new Map()
  for (const row of rows) {
    if (row.running) map.set(row.id, 'running')
  }
  if (typeof currentSessionId === 'string' && currentSessionId.trim() !== '') {
    map.set(currentSessionId.trim(), 'current')
  }
  return map
}

export function descendantsOf(rows, id) {
  const children = new Map()
  for (const row of rows) {
    if (typeof row.parentId !== 'string') continue
    const list = children.get(row.parentId) ?? []
    list.push(row.id)
    children.set(row.parentId, list)
  }
  const seen = new Set()
  const stack = [id]
  while (stack.length > 0) {
    const next = stack.pop()
    if (typeof next !== 'string' || seen.has(next)) continue
    seen.add(next)
    for (const child of children.get(next) ?? []) stack.push(child)
  }
  return seen
}

export function planDelete(rows, ids, protections) {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const skipped = []
  const families = []
  const claimed = new Set()
  for (const id of ids) {
    if (!byId.has(id)) {
      skipped.push({ id, reason: 'not-found' })
      continue
    }
    // 族 = 直接选中 + 全部后代（不受此前族是否已认领影响），保护判定针对整族。
    const family = [...descendantsOf(rows, id)].filter((member) => byId.has(member))
    const blockedBy = family.find((member) => protections.has(member))
    if (blockedBy !== undefined) {
      skipped.push({ id, reason: `family-protected: ${blockedBy} (${protections.get(blockedBy)})` })
      continue
    }
    const fresh = family.filter((member) => !claimed.has(member))
    if (fresh.length === 0) continue
    for (const member of fresh) claimed.add(member)
    families.push(fresh.sort())
  }
  return { families, skipped, targets: families.flat() }
}

// 归档 / 取消归档：写宿主自己的会话视图表 session_preferences.archived（AGH 守护进程的会话清单即读此表），
// 写入后重新只读复核该行确实落地，复核失败按错误返回，绝不静默成功。
export function setArchivedState(id, archived) {
  const file = daemonDbPath()
  if (!fs.existsSync(file)) return { ok: false, text: `AGH 会话视图库不存在：${file}` }
  let db
  try {
    db = new DatabaseSync(file)
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('BEGIN IMMEDIATE')
    // 与宿主自己的 archive() 同一条语句语义：归档同时清空 pinned_at（归档会话永不同时处于固定组）。
    db.prepare(
      'INSERT INTO session_preferences (session_key, archived) VALUES (?, ?) ON CONFLICT(session_key) DO UPDATE SET archived = excluded.archived, pinned_at = CASE WHEN excluded.archived = 1 THEN NULL ELSE pinned_at END',
    ).run(id, archived ? 1 : 0)
    db.exec('COMMIT')
  } catch (err) {
    try {
      db?.exec('ROLLBACK')
    } catch {}
    return { ok: false, text: `写入宿主会话视图失败：${err.message}` }
  } finally {
    try {
      db?.close()
    } catch {}
  }
  const check = openRead(file)
  try {
    const row = check?.prepare('SELECT archived FROM session_preferences WHERE session_key = ?').get(id)
    if (!row || Number(row.archived) !== (archived ? 1 : 0)) {
      return { ok: false, text: '宿主会话视图写入后复核未生效' }
    }
  } catch (err) {
    return { ok: false, text: `复核宿主会话视图失败：${err.message}` }
  } finally {
    try {
      check?.close()
    } catch {}
  }
  return { ok: true }
}

function withWriteDb(file, fn) {
  if (!fs.existsSync(file)) return { ok: false, text: `存储不存在：${file}` }
  let db
  try {
    db = new DatabaseSync(file)
    db.exec('PRAGMA busy_timeout = 5000')
    return fn(db)
  } catch (err) {
    return { ok: false, text: `写入 ${path.basename(file)} 失败：${err.message}` }
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

const SESSION_DB_TABLES = [
  ['events', 'session_key'],
  ['registers', 'session_key'],
  ['writer_claims', 'session_key'],
  ['writer_claim_owners', 'session_key'],
  ['writer_claim_tokens', 'session_key'],
  ['ledger_verified_head_v1', 'session_key'],
  ['ledger_integrity_failure_v1', 'session_key'],
  ['sessions', 'session_key'],
]

const DAEMON_DB_TABLES = [
  ['session_preferences', 'session_key'],
  ['session_workspaces', 'session_key'],
  ['session_title_instances', 'session_key'],
  ['approval_tickets', 'session_key'],
]

function tableColumns(db, table) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name))
  } catch {
    return []
  }
}

function presentTables(db) {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(row.name)))
}

// 会话自有的表 = 任一含 `session_key` 列的表（宿主不同版本的表集合会增减，例如 child_events、
// child_attendance 等），静态白名单只作为 PRAGMA 无法读取时的兜底，避免残留会话行。
function sessionKeyTables(db, fallback) {
  try {
    const out = []
    for (const name of presentTables(db)) {
      if (name.startsWith('sqlite_')) continue
      if (tableColumns(db, name).includes('session_key')) out.push([name, 'session_key'])
    }
    if (out.length > 0) return out
  } catch {}
  return fallback
}

function snapshotRows(db, tables, ids) {
  const snap = []
  const present = presentTables(db)
  for (const [table, column] of tables) {
    if (!present.has(table)) continue
    const columns = tableColumns(db, table)
    if (columns.length === 0) continue
    const stmt = db.prepare(`SELECT * FROM ${table} WHERE ${column} = ?`)
    for (const id of ids) {
      for (const row of stmt.all(id)) snap.push({ table, columns, row })
    }
  }
  return snap
}

function restoreRows(file, snap, onlyIds) {
  const rows = onlyIds === undefined ? snap : snap.filter((entry) => onlyIds.has(String(entry.row.session_key)))
  if (rows.length === 0) return { ok: true }
  return withWriteDb(file, (db) => {
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const { table, columns, row } of rows) {
        const placeholders = columns.map(() => '?').join(', ')
        db.prepare(`INSERT OR REPLACE INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`).run(
          ...columns.map((column) => (row[column] === undefined ? null : row[column])),
        )
      }
      db.exec('COMMIT')
      return { ok: true }
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      return { ok: false, text: `回填宿主会话视图失败：${err.message}` }
    }
  })
}

// 物理删除：只按会话 id 删除宿主存储中的该会话行（两处库、按表白名单），不触碰文件系统，
// 也不接受任何路径参数。顺序：先清理可回填的守护进程会话视图并保留快照，再删会话台账；
// 台账阶段或删后复核失败时回填快照并整体报 failed，保证数据与台账要么一起消失、要么都还在。
export function deleteSessions(rows, ids, { currentSessionId } = {}) {
  const protections = protectedReasons(rows, currentSessionId)
  const plan = planDelete(rows, ids, protections)
  const results = []
  for (const skipped of plan.skipped) results.push({ id: skipped.id, status: 'skipped', reason: skipped.reason })
  if (plan.targets.length === 0) return { results, deleted: [] }

  const failAll = (detail) => {
    for (const id of plan.targets) results.push({ id, status: 'failed', reason: 'error', detail })
    return { results, deleted: [] }
  }

  // 第一阶段：宿主守护进程会话视图（可完整回填）。
  const ddbFile = daemonDbPath()
  let snapshot = []
  if (fs.existsSync(ddbFile)) {
    const first = withWriteDb(ddbFile, (db) => {
      db.exec('BEGIN IMMEDIATE')
      try {
        const ddbTables = sessionKeyTables(db, DAEMON_DB_TABLES)
        snapshot = snapshotRows(db, ddbTables, plan.targets)
        for (const [table, column] of ddbTables) {
          const stmt = db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`)
          for (const id of plan.targets) stmt.run(id)
        }
        db.exec('COMMIT')
        return { ok: true }
      } catch (err) {
        try {
          db.exec('ROLLBACK')
        } catch {}
        return { ok: false, text: `清理宿主会话视图失败，未删除任何会话：${err.message}` }
      }
    })
    if (!first.ok) return failAll(first.text)
  }

  // 第二阶段：会话台账 + 事件等。删除与复核在同一个事务里完成，复核不过就回滚该库并回填第一阶段，
  // 因此不存在“已提交却报可重试失败”的窗口，数据与台账要么一起消失、要么都还在。
  const second = withWriteDb(sessionsDbPath(), (db) => {
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const [table, column] of sessionKeyTables(db, SESSION_DB_TABLES)) {
        const stmt = db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`)
        for (const id of plan.targets) stmt.run(id)
      }
      const probe = db.prepare('SELECT session_key FROM sessions WHERE session_key = ?')
      const residual = plan.targets.filter((id) => probe.get(id) !== undefined)
      if (residual.length > 0) {
        db.exec('ROLLBACK')
        return { ok: false, text: `删除会话台账后仍能读到会话行（${residual.join(', ')}），已回滚` }
      }
      db.exec('COMMIT')
      return { ok: true }
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      return { ok: false, text: `删除会话台账失败，已回滚：${err.message}` }
    }
  })
  if (!second.ok) {
    const back = restoreRows(ddbFile, snapshot)
    return failAll(back.ok ? second.text : `${second.text}；${back.text}`)
  }

  // 提交后复核：正常情况下会话行已不存在。若并发写入重建了会话行，只回填这些目标在第一阶段
  // 删除的视图行并按目标报 failed（台账保留），已确认消失的目标照常记 deleted 并清台账。
  const check = openRead(sessionsDbPath())
  const still = new Set()
  if (check !== null) {
    try {
      const stmt = check.prepare('SELECT session_key FROM sessions WHERE session_key = ?')
      for (const id of plan.targets) if (stmt.get(id)) still.add(id)
    } catch {
    } finally {
      try {
        check.close()
      } catch {}
    }
  }

  const ledger = readLedger()
  const next = { ...ledger }
  const deleted = []
  if (still.size > 0) {
    const back = restoreRows(ddbFile, snapshot, still)
    for (const id of plan.targets) {
      if (!still.has(id)) continue
      results.push({
        id,
        status: 'failed',
        reason: 'error',
        detail: `并发写入重建了该会话行，会话视图已回填；事件等已在提交的删除中移除，请重试删除${back.ok ? '' : `；${back.text}`}`,
      })
    }
  }
  for (const id of plan.targets) {
    if (still.has(id)) continue
    delete next[id]
    deleted.push(id)
    results.push({ id, status: 'deleted' })
  }
  writeLedger(undefined, next)
  return { results, deleted }
}

export function archiveSessions(list, ids, { dryRun = false, source = 'manual', root, now = Date.now() } = {}) {
  const ledger = readLedger(root)
  const next = { ...ledger }
  const results = []
  for (const id of ids) {
    const row = list.find((item) => item.id === id)
    if (!row) {
      results.push({ id, status: 'skipped', reason: 'not-found' })
      continue
    }
    if (row.archived) {
      results.push({ id, status: 'skipped', reason: 'already-archived' })
      continue
    }
    if (dryRun) {
      results.push({ id, status: 'planned' })
      continue
    }
    const host = setArchivedState(id, true)
    if (!host.ok) {
      results.push({ id, status: 'failed', reason: 'host-write-failed', detail: host.text })
      continue
    }
    next[id] = { archivedAt: new Date(now).toISOString(), source }
    results.push({ id, status: 'archived' })
  }
  if (!dryRun) writeLedger(root, next)
  return results
}

export function restoreSessions(list, ids, { dryRun = false, root } = {}) {
  const ledger = readLedger(root)
  const next = { ...ledger }
  const results = []
  for (const id of ids) {
    const row = list.find((item) => item.id === id)
    if (!row) {
      results.push({ id, status: 'skipped', reason: 'not-found' })
      continue
    }
    if (!row.archived) {
      results.push({ id, status: 'skipped', reason: 'not-archived' })
      continue
    }
    if (dryRun) {
      results.push({ id, status: 'planned' })
      continue
    }
    const host = setArchivedState(id, false)
    if (!host.ok) {
      results.push({ id, status: 'failed', reason: 'host-write-failed', detail: host.text })
      continue
    }
    delete next[id]
    results.push({ id, status: 'restored' })
  }
  if (!dryRun) writeLedger(root, next)
  return results
}

// 自动策略一轮：总开关 enabled=false 时整轮不动作（自动归档与自动删除都受它管）。
export function runPolicy(list, { config, root, now = Date.now(), dryRun = true, confirm = false, currentSessionId } = {}) {
  if (!config.enabled) {
    return { ran: false, reason: '总开关已关闭（enabled=false），本轮不做任何归档或删除。', archives: [], deletes: [], observed: [] }
  }
  const protections = protectedReasons(list, currentSessionId)
  const archives = []
  if (config.autoArchiveEnabled) {
    const cutoff = now - config.autoArchiveDays * DAY
    for (const row of list) {
      if (row.archived || row.pinned || protections.has(row.id)) continue
      const active = row.lastActivityAt
      if (typeof active !== 'number' || active > cutoff) continue
      archives.push(row.id)
    }
  }
  // 补记：只为“已归档但台账无时间”的会话写入 observed 条目；只在本轮（写工具）内发生，只读工具绝不写台账。
  const observed = []
  const ledger = readLedger(root)
  if (config.recordManualArchive) {
    for (const row of list) {
      if (!row.archived || ledger[row.id]) continue
      observed.push(row.id)
    }
  }
  const archiveIds = dryRun ? [] : archives.slice(0, 50)
  const archiveResults = archiveIds.length > 0
    ? archiveSessions(list, archiveIds, { root, source: 'auto', now })
    : archives.map((id) => ({ id, status: 'planned' }))
  if (!dryRun && observed.length > 0) {
    const next = { ...readLedger(root) }
    for (const id of observed) next[id] = { archivedAt: new Date(now).toISOString(), source: 'observed' }
    writeLedger(root, next)
  }
  const afterLedger = readLedger(root)
  const deleteSeeds = []
  if (config.autoDeleteEnabled) {
    const retain = config.autoDeleteDays * DAY
    for (const row of list) {
      if (!row.archived) continue
      const entry = afterLedger[row.id]
      if (!entry) continue
      const at = parseTime(entry.archivedAt)
      // 归档时间必须早于本轮开始，补记的 observed 条目因此不会在同一轮被删除。
      if (at === undefined || at >= now - 0 || now - at < retain) continue
      if (protections.has(row.id)) continue
      deleteSeeds.push(row.id)
    }
  }
  let deleteResults = []
  if (deleteSeeds.length > 0) {
    if (dryRun || confirm !== true) {
      const plan = planDelete(list, deleteSeeds, protections)
      deleteResults = plan.targets.map((id) => ({ id, status: 'planned' }))
    } else {
      const outcome = deleteSessions(list, deleteSeeds, { currentSessionId })
      deleteResults = outcome.results
    }
  }
  return { ran: true, archives: archiveResults, deletes: deleteResults, observed }
}

export function sortRows(rows, { sort = 'lastActivity', direction = 'desc' } = {}) {
  const dir = direction === 'asc' ? 1 : -1
  const key = (row) => {
    switch (sort) {
      case 'title':
        return (row.title ?? '').toLowerCase()
      case 'archivedAt':
        return row.archivedAt ?? -1
      case 'createdAt':
        return row.createdAt ?? -1
      case 'status':
        return row.archived ? 1 : 0
      case 'activity':
      case 'lastActivity':
      default:
        return row.lastActivityAt ?? -1
    }
  }
  return [...rows].sort((a, b) => {
    const ka = key(a)
    const kb = key(b)
    if (ka === kb) return a.id < b.id ? -dir : a.id > b.id ? dir : 0
    return ka < kb ? -dir : dir
  })
}

export function filterRows(rows, { state = 'all', query, protect = new Map() } = {}) {
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
  return rows.filter((row) => {
    if (state === 'active' && row.archived) return false
    if (state === 'archived' && !row.archived) return false
    if (state === 'protected' && !protect.has(row.id)) return false
    if (needle !== '') {
      const haystack = `${row.id} ${row.title ?? ''} ${row.cwd ?? ''}`.toLowerCase()
      if (!haystack.includes(needle)) return false
    }
    return true
  })
}

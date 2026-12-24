// 归档管理器的本地会话存储层。
//
// 存储契约（宿主无关、纯文件，便于迁移与审计）：
//   <root>/sessions/<sessionId>/meta.json     会话元数据（标题/工作区/归档/收藏/时间）
//   <root>/sessions/<sessionId>/session.jsonl 会话日志，每行一个 JSON 对象
//   <root>/journal.jsonl                       变更回执（archive/restore/favorite/move/delete/repair）
//
// 日志行兼容两种常见形状：
//   {"role":"user","content":"..."}                      直接消息行
//   {"type":"message","message":{"role":"assistant",...}} 包装消息行
// content 可为字符串，也可为 [{type:"text",text:"..."}] 分段数组。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const STORE_VERSION = 1;
const DEFAULT_TITLE_CHARS = 60;
const SCAN_MAX_BYTES = 32 * 1024 * 1024;

export function aghHome() {
  return process.env.AGH_HOME || path.join(os.homedir(), ".agh");
}

/** 存储根：显式 root 参数 > AGH_ARCHIVE_MANAGER_ROOT > <AGH_HOME>/archive-manager。 */
export function resolveRoot(explicit) {
  const value = typeof explicit === "string" && explicit.trim() ? explicit.trim() : process.env.AGH_ARCHIVE_MANAGER_ROOT;
  if (typeof value === "string" && value.trim()) return path.resolve(value.trim().replace(/^~(?=$|[\\/])/, os.homedir()));
  return path.join(aghHome(), "archive-manager");
}

export function storePaths(root) {
  return {
    root,
    sessions: path.join(root, "sessions"),
    meta: path.join(root, "meta.json"),
    journal: path.join(root, "journal.jsonl"),
  };
}

function ensureStore(root) {
  const p = storePaths(root);
  fs.mkdirSync(p.sessions, { recursive: true });
  if (!fs.existsSync(p.meta)) {
    writeJsonAtomic(p.meta, { schemaVersion: STORE_VERSION, createdAt: Date.now() });
  }
  return p;
}

function writeJsonAtomic(target, value) {
  const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, target);
}

function appendJournal(root, entry) {
  try {
    fs.appendFileSync(storePaths(root).journal, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, "utf8");
  } catch {
    /* 回执失败不影响主操作 */
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function safeReadJson(file) {
  try {
    return { ok: true, value: readJson(file) };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && typeof part === "object" && part.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n");
  }
  if (content && typeof content === "object" && typeof content.text === "string") return content.text;
  return "";
}

/** 从一行日志里取出 { role, text }；非消息行返回 null。 */
export function lineMessage(value) {
  if (!value || typeof value !== "object") return null;
  const wrapped = value.message && typeof value.message === "object" ? value.message : value;
  const role = typeof wrapped.role === "string" ? wrapped.role.toLowerCase() : typeof value.role === "string" ? value.role.toLowerCase() : "";
  const text = contentToText(wrapped.content ?? wrapped.text);
  if (!role || !text.trim()) return null;
  return { role, text };
}

function isSearchableRole(role) {
  return role === "user" || role === "assistant";
}

/** 逐行读取日志：返回解析结果、坏行行号与字节数。 */
export function readLog(file) {
  const stat = fs.statSync(file);
  const result = { bytes: stat.size, lines: 0, malformed: [], messages: [] };
  if (stat.size > SCAN_MAX_BYTES) {
    result.truncatedScan = true;
  }
  const raw = fs.readFileSync(file, "utf8");
  const rows = raw.split(/\r?\n/);
  for (let i = 0; i < rows.length; i += 1) {
    const line = rows[i].trim();
    if (!line) continue;
    result.lines += 1;
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      if (result.malformed.length < 200) result.malformed.push({ line: i + 1, preview: line.slice(0, 120) });
      continue;
    }
    const msg = lineMessage(value);
    if (msg) result.messages.push({ line: i + 1, role: msg.role, text: msg.text });
  }
  if (!raw.endsWith("\n") && raw.length > 0) result.truncatedTail = true;
  return result;
}

function normalizeMeta(raw, id, dirStat) {
  const now = Date.now();
  const source = raw && typeof raw === "object" ? raw : {};
  const createdAt = Number.isFinite(source.createdAt) ? source.createdAt : Math.round(dirStat.birthtimeMs || dirStat.ctimeMs || now);
  return {
    schemaVersion: STORE_VERSION,
    id,
    title: typeof source.title === "string" && source.title.trim() ? source.title.trim().slice(0, 200) : "",
    workspace: typeof source.workspace === "string" ? source.workspace.slice(0, 300) : "",
    cwd: typeof source.cwd === "string" ? source.cwd.slice(0, 4096) : "",
    archived: source.archived === true,
    favorite: source.favorite === true,
    createdAt,
    updatedAt: Number.isFinite(source.updatedAt) ? source.updatedAt : createdAt,
    parentSessionId: typeof source.parentSessionId === "string" ? source.parentSessionId.slice(0, 300) : undefined,
    damaged: Array.isArray(source.damaged) ? source.damaged.filter((x) => typeof x === "string").slice(0, 50) : [],
  };
}

function firstUserTitle(messages) {
  const first = messages.find((m) => m.role === "user" && m.text.trim());
  if (!first) return "";
  const flat = first.text.replace(/\s+/g, " ").trim();
  return flat.length > DEFAULT_TITLE_CHARS ? `${flat.slice(0, DEFAULT_TITLE_CHARS)}…` : flat;
}

/** 读取一个会话目录；只读，不修复。 */
export function loadSession(sessionsDir, entry) {
  const dir = path.join(sessionsDir, entry);
  let dirStat;
  try {
    dirStat = fs.statSync(dir);
  } catch {
    return null;
  }
  if (!dirStat.isDirectory()) return null;
  const metaPath = path.join(dir, "meta.json");
  const logPath = path.join(dir, "session.jsonl");
  const metaRead = fs.existsSync(metaPath) ? safeReadJson(metaPath) : { ok: false, error: "missing meta.json" };
  const meta = normalizeMeta(metaRead.ok ? metaRead.value : {}, entry, dirStat);
  const logExists = fs.existsSync(logPath);
  let log = null;
  if (logExists) {
    try {
      log = readLog(logPath);
    } catch (error) {
      log = { bytes: 0, lines: 0, malformed: [], messages: [], readError: String(error?.message || error) };
    }
  }
  if (!meta.title) meta.title = firstUserTitle(log?.messages || []) || entry;
  const derivedUpdated = Math.max(
    meta.updatedAt,
    logExists ? Math.round(fs.statSync(logPath).mtimeMs) : 0,
    Math.round(dirStat.mtimeMs),
  );
  meta.updatedAt = Math.max(meta.updatedAt, derivedUpdated);
  return { dir, id: entry, meta, log, metaError: metaRead.ok ? null : metaRead.error, logExists };
}

export function listAll(root) {
  const p = ensureStore(root);
  const items = [];
  for (const entry of fs.readdirSync(p.sessions).sort()) {
    if (entry.startsWith(".")) continue;
    const session = loadSession(p.sessions, entry);
    if (session) items.push(session);
  }
  return items;
}

export function filterSessions(items, { state, workspace, favorite, query } = {}) {
  const wanted = state || "all";
  const needle = typeof query === "string" ? query.trim().toLowerCase() : "";
  return items.filter((item) => {
    if (wanted === "archived" && !item.meta.archived) return false;
    if ((wanted === "active" || wanted === "unarchived") && item.meta.archived) return false;
    if (wanted === "favorite" && !item.meta.favorite) return false;
    if (favorite === true && !item.meta.favorite) return false;
    if (favorite === false && item.meta.favorite) return false;
    if (workspace && item.meta.workspace !== workspace) return false;
    if (needle) {
      const haystack = `${item.meta.title}\n${item.meta.workspace}\n${item.meta.cwd}`.toLowerCase();
      const inMessages = (item.log?.messages || []).some((m) => m.text.toLowerCase().includes(needle));
      if (!haystack.includes(needle) && !inMessages) return false;
    }
    return true;
  });
}

export function ageDays(timestamp) {
  if (!Number.isFinite(timestamp)) return null;
  return Math.max(0, Math.round(((Date.now() - timestamp) / 86_400_000) * 10) / 10);
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function saveMeta(session, patch) {
  const next = { ...session.meta, ...patch, updatedAt: Date.now() };
  delete next.damaged;
  writeJsonAtomic(path.join(session.dir, "meta.json"), next);
  session.meta = { ...session.meta, ...patch };
  return next;
}

/** 选择待归档/恢复/删除的会话：显式 id + 工作区 + 空闲天数 + 保护规则。 */
export function selectTargets(items, { sessions, workspace, olderThanDays, includeFavorites } = {}) {
  const explicit = new Set(Array.isArray(sessions) ? sessions.map(String) : []);
  let selected = items;
  if (explicit.size > 0) selected = selected.filter((item) => explicit.has(item.id));
  if (workspace) selected = selected.filter((item) => item.meta.workspace === workspace);
  if (Number.isFinite(olderThanDays)) {
    selected = selected.filter((item) => {
      const age = ageDays(item.meta.updatedAt);
      return age !== null && age >= olderThanDays;
    });
  }
  if (includeFavorites !== true) selected = selected.filter((item) => !item.meta.favorite);
  const unknown = explicit.size > 0 ? [...explicit].filter((id) => !items.some((item) => item.id === id)) : [];
  return { selected, unknown };
}

export function archive(root, { ids, workspace, olderThanDays, includeFavorites, dryRun, reason }) {
  const items = listAll(root);
  const candidates = filterSessions(items, { state: "active" });
  const { selected, unknown } = selectTargets(candidates, { sessions: ids, workspace, olderThanDays, includeFavorites });
  const alreadyArchived = (ids || []).length
    ? filterSessions(items, { state: "archived" }).filter((i) => ids.map(String).includes(i.id)).map((i) => i.id)
    : [];
  if (dryRun === true) {
    return { dryRun: true, count: selected.length, ids: selected.map((i) => i.id), unknown, alreadyArchived };
  }
  const done = [];
  for (const item of selected) {
    saveMeta(item, { archived: true });
    done.push(item.id);
  }
  if (done.length) appendJournal(root, { action: "archive", ids: done, reason: reason || "" });
  return { dryRun: false, count: done.length, ids: done, unknown, alreadyArchived };
}

export function restore(root, { ids, all, dryRun, reason }) {
  const archivedItems = filterSessions(listAll(root), { state: "archived" });
  const explicit = Array.isArray(ids) ? ids.map(String) : [];
  const selected = all === true ? archivedItems : archivedItems.filter((item) => explicit.includes(item.id));
  const unknown = all === true ? [] : explicit.filter((id) => !listAll(root).some((item) => item.id === id));
  if (dryRun === true) return { dryRun: true, count: selected.length, ids: selected.map((i) => i.id), unknown };
  const done = [];
  for (const item of selected) {
    saveMeta(item, { archived: false });
    done.push(item.id);
  }
  if (done.length) appendJournal(root, { action: "restore", ids: done, reason: reason || "" });
  return { dryRun: false, count: done.length, ids: done, unknown };
}

export function setFavorite(root, { ids, favorite, dryRun, reason }) {
  const items = listAll(root);
  const explicit = new Set((ids || []).map(String));
  const selected = items.filter((item) => explicit.has(item.id));
  const unknown = [...explicit].filter((id) => !items.some((item) => item.id === id));
  if (dryRun === true) return { dryRun: true, count: selected.length, ids: selected.map((i) => i.id), unknown };
  const done = [];
  for (const item of selected) {
    saveMeta(item, { favorite: favorite !== false });
    done.push(item.id);
  }
  if (done.length) appendJournal(root, { action: favorite !== false ? "favorite" : "unfavorite", ids: done, reason: reason || "" });
  return { dryRun: false, count: done.length, ids: done, unknown };
}

/** 跨工作区移动：只改归属（workspace 及可选 cwd），不动目录、日志、归档/收藏标志。 */
export function move(root, { ids, toWorkspace, toCwd, dryRun, reason }) {
  const target = typeof toWorkspace === "string" ? toWorkspace.trim() : "";
  if (!target) throw new Error("toWorkspace 不能为空");
  const cwd = typeof toCwd === "string" && toCwd.trim() ? toCwd.trim() : null;
  const items = listAll(root);
  const explicit = [...new Set((Array.isArray(ids) ? ids : []).map(String))];
  if (explicit.length === 0) throw new Error("sessions 不能为空");
  const selected = items.filter((item) => explicit.includes(item.id));
  const unknown = explicit.filter((id) => !items.some((item) => item.id === id));
  const alreadyThere = selected.filter((item) => item.meta.workspace === target && (!cwd || item.meta.cwd === cwd)).map((item) => item.id);
  const movable = selected.filter((item) => !alreadyThere.includes(item.id));
  if (dryRun === true) {
    return { dryRun: true, count: movable.length, ids: movable.map((item) => item.id), unknown, alreadyArchived: alreadyThere };
  }
  const done = [];
  for (const item of movable) {
    saveMeta(item, cwd ? { workspace: target, cwd } : { workspace: target });
    done.push(item.id);
  }
  if (done.length) appendJournal(root, { action: "move", ids: done, toWorkspace: target, toCwd: cwd || undefined, reason: reason || "" });
  return { dryRun: false, count: done.length, ids: done, unknown, alreadyArchived: alreadyThere };
}

export function remove(root, { ids, confirm }) {
  if (confirm !== true) return { refused: "拒绝执行：永久删除必须显式传入 confirm=true。" };
  const items = listAll(root);
  const explicit = new Set((ids || []).map(String));
  const selected = items.filter((item) => explicit.has(item.id));
  const unknown = [...explicit].filter((id) => !items.some((item) => item.id === id));
  const done = [];
  for (const item of selected) {
    fs.rmSync(item.dir, { recursive: true, force: true });
    done.push(item.id);
  }
  if (done.length) appendJournal(root, { action: "delete", ids: done });
  return { refused: null, count: done.length, ids: done, unknown };
}

export function fullTextSearch(root, { query, state, workspace, favorite, limit, previewChars }) {
  const needle = String(query || "").trim();
  if (!needle) throw new Error("query 不能为空");
  const hay = needle.toLowerCase();
  const items = filterSessions(listAll(root), { state, workspace, favorite });
  const hits = [];
  for (const item of items) {
    const messages = item.log?.messages || [];
    const matched = [];
    for (const message of messages) {
      if (!isSearchableRole(message.role)) continue;
      const at = message.text.toLowerCase().indexOf(hay);
      if (at < 0) continue;
      const width = Math.min(previewChars || 160, 400);
      const start = Math.max(0, at - Math.floor(width / 3));
      const snippet = message.text.slice(start, start + width).replace(/\s+/g, " ");
      matched.push({ line: message.line, role: message.role, snippet: `${start > 0 ? "…" : ""}${snippet}${start + width < message.text.length ? "…" : ""}` });
      if (matched.length >= 3) break;
    }
    const titleHit = item.meta.title.toLowerCase().includes(hay);
    if (matched.length === 0 && !titleHit) continue;
    hits.push({ id: item.id, title: item.meta.title, archived: item.meta.archived, favorite: item.meta.favorite, workspace: item.meta.workspace, updatedAt: item.meta.updatedAt, matched });
    if (hits.length >= (limit || 20)) break;
  }
  return hits;
}

/** 诊断：坏日志行、缺失 meta、孤立子代理、异常时间戳、空日志。只读。 */
export function diagnose(root) {
  const items = listAll(root);
  const ids = new Set(items.map((item) => item.id));
  const issues = [];
  for (const item of items) {
    const damaged = [];
    if (item.metaError) damaged.push(`meta.json 不可读（${item.metaError}）`);
    if (!item.logExists) damaged.push("缺少 session.jsonl");
    else if (item.log?.readError) damaged.push(`日志读取失败（${item.log.readError}）`);
    if (item.log?.truncatedTail) damaged.push("日志末行缺少换行（疑似截断）");
    if (item.log?.malformed?.length) damaged.push(`坏日志行 ${item.log.malformed.length} 行（首行 ${item.log.malformed[0].line}）`);
    if (item.log && item.log.lines === 0) damaged.push("日志为空");
    if (!Number.isFinite(item.meta.updatedAt) || item.meta.updatedAt <= 0) damaged.push("更新时间缺失");
    if (item.meta.updatedAt > Date.now() + 86_400_000) damaged.push("更新时间在未来（时钟异常）");
    if (item.meta.parentSessionId && !ids.has(item.meta.parentSessionId)) damaged.push(`父会话不存在（孤立子代理 ${item.meta.parentSessionId}）`);
    if (damaged.length) {
      issues.push({ id: item.id, title: item.meta.title, archived: item.meta.archived, damaged, malformed: item.log?.malformed?.slice(0, 5) || [] });
    }
  }
  const totalBytes = items.reduce((sum, item) => sum + (item.log?.bytes || 0), 0);
  return {
    root,
    sessions: items.length,
    archived: items.filter((i) => i.meta.archived).length,
    favorites: items.filter((i) => i.meta.favorite).length,
    totalBytes,
    healthy: items.length - issues.length,
    issues,
  };
}

/** 修复：重建/补全 meta.json，坏行另存为 session.recovered.jsonl，保留原始日志不删数据。 */
export function repair(root, { ids, dryRun, dropOrphanMeta, reason }) {
  const items = listAll(root);
  const explicit = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
  const targets = explicit ? items.filter((item) => explicit.has(item.id)) : items;
  const plan = [];
  for (const item of targets) {
    const steps = [];
    const metaPath = path.join(item.dir, "meta.json");
    const needsMeta = Boolean(item.metaError) || !fs.existsSync(metaPath);
    if (needsMeta) steps.push("重建 meta.json（标题取首条用户消息，时间取日志 mtime）");
    if (item.log?.malformed?.length) steps.push(`把 ${item.log.malformed.length} 条坏行移出到 session.recovered.jsonl`);
    if (item.meta.parentSessionId && !items.some((s) => s.id === item.meta.parentSessionId)) {
      steps.push(dropOrphanMeta === true ? "清除失效的 parentSessionId" : "保留失效 parentSessionId（仅提示）");
    }
    if (steps.length) plan.push({ id: item.id, steps });
  }
  if (dryRun !== false) return { dryRun: true, count: plan.length, plan };
  const done = [];
  for (const item of targets) {
    const steps = plan.find((p) => p.id === item.id)?.steps || [];
    if (!steps.length) continue;
    if (!fs.existsSync(path.join(item.dir, "meta.json")) || item.metaError) {
      writeJsonAtomic(path.join(item.dir, "meta.json"), {
        schemaVersion: STORE_VERSION,
        id: item.id,
        title: item.meta.title,
        workspace: item.meta.workspace,
        cwd: item.meta.cwd,
        archived: item.meta.archived,
        favorite: item.meta.favorite,
        createdAt: item.meta.createdAt,
        updatedAt: item.meta.updatedAt,
      });
    }
    if (item.log?.malformed?.length && item.logExists) {
      const logPath = path.join(item.dir, "session.jsonl");
      const lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/);
      const bad = [];
      const good = [];
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          JSON.parse(line);
          good.push(line);
        } catch {
          bad.push(line);
        }
      }
      if (bad.length) {
        fs.appendFileSync(path.join(item.dir, "session.recovered.jsonl"), `${bad.join("\n")}\n`, "utf8");
        fs.writeFileSync(logPath, `${good.join("\n")}${good.length ? "\n" : ""}`, "utf8");
      }
    }
    if (dropOrphanMeta === true && item.meta.parentSessionId && !items.some((s) => s.id === item.meta.parentSessionId)) {
      saveMeta(item, { parentSessionId: undefined });
    }
    done.push(item.id);
  }
  if (done.length) appendJournal(root, { action: "repair", ids: done, reason: reason || "" });
  return { dryRun: false, count: done.length, ids: done };
}

export function stats(root) {
  const items = listAll(root);
  const byWorkspace = new Map();
  for (const item of items) {
    const key = item.meta.workspace || "(未标注工作区)";
    const entry = byWorkspace.get(key) || { workspace: key, total: 0, archived: 0, favorites: 0 };
    entry.total += 1;
    if (item.meta.archived) entry.archived += 1;
    if (item.meta.favorite) entry.favorites += 1;
    byWorkspace.set(key, entry);
  }
  return {
    root,
    sessions: items.length,
    archived: items.filter((i) => i.meta.archived).length,
    favorites: items.filter((i) => i.meta.favorite).length,
    bytes: items.reduce((sum, item) => sum + (item.log?.bytes || 0), 0),
    workspaces: [...byWorkspace.values()].sort((a, b) => b.total - a.total).slice(0, 30),
  };
}

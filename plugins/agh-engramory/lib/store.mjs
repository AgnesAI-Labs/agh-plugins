// Store layout, measurement and cap arithmetic for the Engramory plugin.
//
// The decision table mirrors the upstream guard: a write is refused only when the
// resulting index ENDS over a cap AND grew past the current file. A shrinking
// rewrite always passes, so an over-cap index can be compacted in steps.

import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path'

export const STORE_DIR = '.engramory-memory'
export const DEFAULT_INDEX_NAME = 'MEMORY.md'
export const DEFAULT_MAX_LINES = 200
export const DEFAULT_MAX_BYTES = 25600

const MIN_READ_LIMIT = 1024 * 1024
const MAX_READ_LIMIT = 16 * 1024 * 1024
const SKIP_DIRS = new Set(['.git', 'node_modules'])
const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference', 'moment', 'upcoming', 'self']

/** `write` replaces a file wholesale; `edit` mutates it in place. */
export const WRITE_TOOLS = new Set(['write', 'edit'])

export function positive(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

export function countLines(text) {
  if (!text) return 0
  return text.split('\n').length - 1 + (text.endsWith('\n') ? 0 : 1)
}

export function humanBytes(n) {
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(2)} MB`
  return `${(n / 1024 ** 3).toFixed(2)} GB`
}

/** Resolved settings: caps, index identity and the store root. */
export function settingsOf(config = {}) {
  const indexName = typeof config.indexName === 'string' && config.indexName.trim()
    ? basename(config.indexName.trim())
    : DEFAULT_INDEX_NAME
  const pinned = typeof config.indexPath === 'string' && config.indexPath.trim()
    ? config.indexPath.trim()
    : undefined
  const maxLines = positive(config.maxLines, DEFAULT_MAX_LINES)
  const maxBytes = positive(config.maxBytes, DEFAULT_MAX_BYTES)
  return {
    indexName,
    pinned,
    matchName: (pinned ? basename(pinned) : indexName).toLowerCase(),
    maxLines,
    maxBytes,
    closed: config.companion === true && config.audience === 'social',
    companion: config.companion === true && config.audience !== 'social',
    compactionReminder: config.compactionReminder !== false,
    warnLines: Math.max(1, Math.floor(maxLines * 0.9)),
    warnBytes: Math.max(1, Math.floor(maxBytes * 0.9)),
    storeRootConfig: typeof config.storeRoot === 'string' && config.storeRoot.trim() ? config.storeRoot.trim() : undefined,
    injectIndex: config.injectIndex !== false,
    readLimit: Math.min(MAX_READ_LIMIT, Math.max(MIN_READ_LIMIT, 4 * maxBytes)),
  }
}

export function storeRootOf(settings, workspaceRoot) {
  const root = settings.storeRootConfig
  if (root !== undefined) return isAbsolute(root) ? resolve(root) : resolve(workspaceRoot, root)
  return join(workspaceRoot, STORE_DIR)
}

export function indexPathOf(settings, workspaceRoot) {
  if (settings.pinned === undefined) return join(storeRootOf(settings, workspaceRoot), settings.indexName)
  return isAbsolute(settings.pinned) ? resolve(settings.pinned) : resolve(workspaceRoot, settings.pinned)
}

/**
 * Measures a file without trusting it: symlinks are not followed, and at most
 * `settings.readLimit` bytes are read. A larger file is reported as unmeasured in
 * text but still measured in bytes from the filesystem.
 */
export function measureFile(path, settings) {
  let stat
  try {
    const link = lstatSync(path)
    if (link.isSymbolicLink()) return { exists: false, reason: 'index path is a symbolic link; not measured', bytes: 0, lines: 0, text: undefined }
    stat = statSync(path)
  } catch {
    return { exists: false, reason: 'index not found', bytes: 0, lines: 0, text: undefined }
  }
  if (!stat.isFile()) return { exists: false, reason: 'index path is not a regular file', bytes: 0, lines: 0, text: undefined }
  const bytes = stat.size
  if (bytes > settings.readLimit) {
    return { exists: true, bytes, lines: undefined, text: undefined, unmeasured: true }
  }
  let text
  try {
    const fd = openSync(path, 'r')
    try {
      const buffer = Buffer.alloc(Number(fstatSync(fd).size))
      const read = readSync(fd, buffer, 0, buffer.length, 0)
      text = buffer.subarray(0, read).toString('utf8')
    } finally {
      closeSync(fd)
    }
  } catch {
    return { exists: true, bytes, lines: undefined, text: undefined, unmeasured: true }
  }
  return { exists: true, bytes, lines: countLines(text), text }
}

export function verdictOf(measured, settings) {
  const exceeded = []
  const lines = measured.lines ?? 0
  const bytes = measured.bytes ?? 0
  if (measured.lines !== undefined && lines > settings.maxLines) exceeded.push(`${lines} 行 > ${settings.maxLines} 行`)
  if (bytes > settings.maxBytes) exceeded.push(`${humanBytes(bytes)} > ${humanBytes(settings.maxBytes)}`)
  if (exceeded.length > 0) return { state: 'over', exceeded }
  const near = []
  if (measured.lines !== undefined && lines >= settings.warnLines) near.push(`${lines} 行接近 ${settings.maxLines} 行`)
  if (bytes >= settings.warnBytes) near.push(`${humanBytes(bytes)} 接近 ${humanBytes(settings.maxBytes)}`)
  return { state: near.length > 0 ? 'warn' : 'ok', exceeded: near }
}

/** Applies an `edit` call's replacements to `text`; undefined when a span does not match exactly. */
export function applyEdits(text, edits) {
  if (!Array.isArray(edits)) return undefined
  let current = text
  for (const item of edits) {
    if (!item || typeof item !== 'object') return undefined
    const oldText = typeof item.oldText === 'string' ? item.oldText : typeof item.old_string === 'string' ? item.old_string : undefined
    const newText = typeof item.newText === 'string' ? item.newText : typeof item.new_string === 'string' ? item.new_string : undefined
    if (oldText === undefined || newText === undefined) return undefined
    const at = current.indexOf(oldText)
    if (at < 0 || current.indexOf(oldText, at + 1) >= 0) return undefined
    current = `${current.slice(0, at)}${newText}${current.slice(at + oldText.length)}`
  }
  return current
}

/** Byte and line delta an `edit` asks for, used when the exact result cannot be simulated. */
export function editDelta(edits) {
  let bytes = 0
  let lines = 0
  if (!Array.isArray(edits)) return { bytes: 0, lines: 0 }
  for (const item of edits) {
    const oldText = typeof item.oldText === 'string' ? item.oldText : typeof item.old_string === 'string' ? item.old_string : ''
    const newText = typeof item.newText === 'string' ? item.newText : typeof item.new_string === 'string' ? item.new_string : ''
    bytes += Buffer.byteLength(newText) - Buffer.byteLength(oldText)
    lines += countLines(newText) - countLines(oldText)
  }
  return { bytes, lines }
}

function readPinned(pinned) {
  try {
    return realpathSync(pinned)
  } catch {
    return resolve(pinned)
  }
}

/** Whether a tool call's target is this plugin's index. */
export function targetIsIndex(target, settings) {
  if (typeof target !== 'string' || target === '') return false
  const resolved = resolve(target)
  if (settings.matchName !== basename(resolved).toLowerCase()) return false
  if (settings.pinned === undefined) return true
  return readPinned(settings.pinned) === readPinned(resolved) || resolve(settings.pinned) === resolved
}

/**
 * `undefined` means the call may proceed. A refusal names both dimensions so the
 * reader knows whether to cut lines or bytes.
 */
export function judgeIndexWrite({ toolName, args, current, settings }) {
  const existing = current.text ?? ''
  let next
  if (toolName === 'write') {
    if (typeof args.content !== 'string') return undefined
    next = args.content
  } else if (toolName === 'edit') {
    next = applyEdits(existing, args.edits)
  } else {
    return undefined
  }
  const currentLines = current.lines ?? countLines(existing)
  const currentBytes = current.exists ? current.bytes : 0
  let nextLines
  let nextBytes
  if (next !== undefined) {
    nextLines = countLines(next)
    nextBytes = Buffer.byteLength(next)
  } else {
    const delta = editDelta(args.edits)
    nextLines = currentLines + delta.lines
    nextBytes = currentBytes + delta.bytes
  }
  const overLines = nextLines > settings.maxLines
  const overBytes = nextBytes > settings.maxBytes
  if (!overLines && !overBytes) return undefined
  const grows = nextLines > currentLines || nextBytes > currentBytes
  if (!grows) return undefined
  const parts = []
  if (overLines) parts.push(`${nextLines} 行 > ${settings.maxLines} 行`)
  if (overBytes) parts.push(`${humanBytes(nextBytes)} > ${humanBytes(settings.maxBytes)}`)
  return {
    allow: false,
    reason: `engramory 拒绝这次写入：写入后索引会超过上限（${parts.join('，')}）。`
      + '先把记忆拆到单独文件、把索引条目压缩成一行指针；缩减索引的改写永远放行，可以分几步压回上限。',
  }
}

/** One-line summary of store location and index usage. */
export function statusReport({ storeRoot, index, settings }) {
  const verdict = verdictOf(index, settings)
  const counts = index.exists
    ? `${index.lines === undefined ? '行数不可测（文件过大）' : `${index.lines} 行`} / 上限 ${settings.maxLines} 行；${humanBytes(index.bytes)} / 上限 ${humanBytes(settings.maxBytes)}`
    : `上限 ${settings.maxLines} 行、${humanBytes(settings.maxBytes)}`
  const advice = verdict.state === 'over'
    ? '状态：OVER —— 需要压缩索引（拆分记忆文件，索引只留一行指针），缩减改写会被放行。'
    : verdict.state === 'warn'
      ? '状态：WARN —— 接近上限，后续只加必要的指针。'
      : '状态：OK —— 在上限内。'
  return [
    `存储根：${storeRoot}`,
    `索引文件：${index.measuredPath}`,
    counts,
    advice,
  ].join('\n')
}

/** Markdown files under the store, newest first, bounded. */
export async function listMemoryFiles(storeRoot, limit = 400) {
  const out = []
  const walk = async (dir, depth) => {
    if (depth > 3 || out.length >= limit) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= limit) return
      if (entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        await walk(full, depth + 1)
      } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.md') {
        out.push(full)
      }
    }
  }
  await walk(storeRoot, 0)
  return out
}

/** Case-insensitive literal search over the store's markdown files. */
export async function searchStore({ storeRoot, query, limit = 20 }) {
  const needle = query.toLowerCase()
  const files = await listMemoryFiles(storeRoot)
  const hits = []
  for (const file of files) {
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch {
      continue
    }
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].toLowerCase().includes(needle)) {
        hits.push({ file: relative(storeRoot, file) || basename(file), line: i + 1, text: lines[i].trim().slice(0, 300) })
        if (hits.length >= limit) return hits
      }
    }
  }
  return hits
}

/** Notes whose index links no longer resolve, plus memories the index never lists. */
export function linkReport({ storeRoot, indexText }) {
  const linked = new Set()
  const broken = []
  const linkRe = /\[[^\]]*\]\(([^)\s]+)\)/g
  let match
  while ((match = linkRe.exec(indexText ?? '')) !== null) {
    const href = match[1]
    if (/^[a-z]+:/i.test(href) || href.startsWith('#')) continue
    const target = resolve(storeRoot, href.replace(/^\.\//, ''))
    linked.add(basename(target))
    let ok = false
    try {
      ok = statSync(target).isFile()
    } catch {
      ok = false
    }
    if (!ok) broken.push(href)
  }
  return { linked, broken }
}

export function slugOf(title) {
  const slug = String(title ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return slug === '' ? `memory-${Date.now().toString(36)}` : slug
}

export function memoryBody({ title, type, scope, text, date }) {
  const head = type !== undefined && MEMORY_TYPES.includes(type) ? type : 'reference'
  return [
    `# ${title}`,
    '',
    `- 类型：${head}`,
    `- 范围：${scope ?? 'project'}`,
    `- 更新：${date}`,
    '',
    String(text ?? '').trim(),
    '',
  ].join('\n')
}

/** Adds one pointer line under the type's section, keeping the index a list of pointers. */
export function addIndexPointer(indexText, { type, slug, title, summary }) {
  const line = `- [${title}](${slug}.md) — ${String(summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)}`
  const section = `## ${type}`
  const text = indexText ?? ''
  const at = text.indexOf(`${section}\n`)
  if (at < 0) {
    const base = text.endsWith('\n') || text === '' ? text : `${text}\n`
    return `${base}${base === '' ? '# Memory Index\n\n' : ''}${section}\n\n${line}\n`
  }
  const start = at + section.length + 1
  let end = text.indexOf('\n## ', start)
  if (end < 0) end = text.length
  const body = text.slice(start, end)
  const insertAt = body.endsWith('\n') || body === '' ? body.length : body.length + 1
  const addition = body.trim() === '' ? `\n${line}\n` : `${line}\n`
  return `${text.slice(0, start)}${body.slice(0, insertAt)}${addition}${body.slice(insertAt)}${text.slice(end)}`
}

export function templateIndex(settings) {
  return [
    '# Memory Index',
    '',
    '指针列表，不是记忆本身：每条一行，记忆正文放在单独的 markdown 文件里。',
    `上限：${settings.maxLines} 行 / ${humanBytes(settings.maxBytes)}。`,
    '',
    '## user',
    '',
    '## feedback',
    '',
    '## project',
    '',
    '## reference',
    '',
  ].join('\n')
}

export function safeRead(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

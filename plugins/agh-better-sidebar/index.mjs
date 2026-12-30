// AGH community plugin: better sidebar workbench.
//
// The upstream package is a browser-side workbench for the chat client: a file explorer with
// git colours, read-only file previews, a source-control panel, a read-only commit graph, a
// text/image viewer and a session task topology. Its host half only existed to serve those
// panes over the client's private routes. AGH exposes no such client runtime, so this plugin
// keeps the portable, host-side capabilities of the sidebar and answers them as tools:
//
//   sidebar_files        one bounded directory level tree (explorer listing, default excludes)
//   sidebar_read         text file preview with line numbers and binary detection
//   sidebar_search       literal text search over the workspace (bounded walk)
//   sidebar_git_status   branch + working tree status from `git status --porcelain=v2`
//   sidebar_git_log      commit graph rows from `git log` with parents and refs
//   sidebar_image_info   raster header dimensions for the pixel viewer's formats
//
// Every tool is read-only, local, non-destructive and returns text; failures are reported as
// readable tool errors. No file, directory or git command is ever written.

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const Kind = Symbol.for('TypeBox.Kind')
const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), 'skills')

const SKIP_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'bower_components', '.next', '.nuxt', '.output',
  '.svelte-kit', 'dist', 'build', 'out', 'coverage', 'target', '.venv', 'venv', '__pycache__',
  '.cache', '.turbo', '.parcel-cache', '.pnpm-store', '.idea', '.vscode',
])

const TREE_DEFAULT_MAX = 500
const TREE_MAX = 2000
const READ_MAX_BYTES = 262144
const SEARCH_MAX_FILES = 4000
const SEARCH_MAX_RESULTS = 200
const SEARCH_MAX_FILE_BYTES = 1048576
const WALK_ENTRY_CAP = 20000
const SEARCH_DEPTH_LIMIT = 12
const GIT_TIMEOUT_MS = 15000

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico'])

function schema(properties, required = []) {
  return {
    [Kind]: 'Object',
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length === 0 ? {} : { required }),
  }
}

const string = { [Kind]: 'String', type: 'string' }
const integer = { [Kind]: 'Integer', type: 'integer' }
const boolean = { [Kind]: 'Boolean', type: 'boolean' }
const stringList = { [Kind]: 'Array', type: 'array', items: { [Kind]: 'String', type: 'string' } }
const rootProperty = { ...string, description: 'Workspace root override; defaults to the session working directory.' }

function text(value) {
  return { content: [{ type: 'text', text: value }] }
}

function failure(value) {
  return { content: [{ type: 'text', text: value }], isError: true }
}

function fail(message) {
  return failure(message)
}

/** Resolve the workspace root once; every relative path is checked against it. */
function workspaceRoot(requested, config) {
  const raw = typeof requested === 'string' && requested.trim() !== ''
    ? requested.trim()
    : typeof config?.workspaceRoot === 'string' && config.workspaceRoot.trim() !== ''
      ? config.workspaceRoot.trim()
      : process.cwd()
  const absolute = resolve(raw)
  if (!existsSync(absolute)) return { error: `Workspace does not exist: ${absolute}` }
  try {
    if (!statSync(absolute).isDirectory()) return { error: `Workspace is not a directory: ${absolute}` }
  } catch (err) {
    return { error: `Workspace cannot be read: ${String(err?.message ?? err)}` }
  }
  return { root: absolute }
}

/** Join a caller-supplied relative path onto the root without escaping it. */
function insidePath(root, target) {
  const value = typeof target === 'string' && target.trim() !== '' ? target.trim() : '.'
  const absolute = resolve(root, value)
  if (absolute !== root && !absolute.startsWith(root.endsWith(sep) ? root : root + sep)) {
    return { error: `Path escapes the workspace: ${value}` }
  }
  if (!existsSync(absolute)) return { error: `Path does not exist: ${value}` }
  return { path: absolute }
}

function relativeTo(root, absolute) {
  const rel = relative(root, absolute)
  return rel === '' ? '.' : rel.split(sep).join('/')
}

function humanBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`
}

function isBinary(buffer) {
  const probe = buffer.subarray(0, Math.min(buffer.length, 8192))
  return probe.includes(0)
}

// Compile the explorer's exclude list: names, glob stars, dir/name paths and trailing name shapes.
function compileExcludes(raw) {
  const patterns = []
  if (!Array.isArray(raw)) return patterns
  for (const entry of raw.slice(0, 64)) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
    if (!trimmed || trimmed.length > 256) continue
    if (trimmed.includes('*') || trimmed.includes('?')) {
      const escaped = trimmed.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
      try {
        patterns.push({ kind: 'glob', regex: new RegExp(`^${escaped}$`) })
      } catch {}
      continue
    }
    patterns.push({ kind: trimmed.includes('/') ? 'path' : 'name', value: trimmed })
  }
  return patterns
}

function isExcluded(patterns, relPath, name) {
  for (const pattern of patterns) {
    if (pattern.kind === 'name' && name === pattern.value) return true
    if (pattern.kind === 'path' && (relPath === pattern.value || relPath.startsWith(`${pattern.value}/`))) return true
    if (pattern.kind === 'glob' && (pattern.regex.test(name) || pattern.regex.test(relPath))) return true
  }
  return false
}

function walk(root, options, onEntry) {
  const { maxDepth, patterns, onSkip } = options
  let visited = 0
  let stopped = false
  const stack = [{ dir: root, depth: 0 }]
  while (stack.length > 0 && !stopped) {
    const { dir, depth } = stack.pop()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (err) {
      if (onSkip) onSkip(dir, err)
      continue
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    for (const entry of entries) {
      const absolute = join(dir, entry.name)
      const relPath = relativeTo(root, absolute)
      if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue
      if (isExcluded(patterns, relPath, entry.name)) continue
      visited += 1
      if (visited > WALK_ENTRY_CAP) {
        stopped = true
        break
      }
      const accepted = onEntry({ absolute, relPath, name: entry.name, isDirectory: entry.isDirectory(), depth })
      if (accepted === false) {
        stopped = true
        break
      }
      if (entry.isDirectory() && depth + 1 <= maxDepth) stack.push({ dir: absolute, depth: depth + 1 })
    }
  }
  return { visited, stopped }
}

function treeLines(root, start, depth, maxEntries, patterns) {
  const lines = []
  let count = 0
  let truncated = false

  function visit(dir, level) {
    if (count >= maxEntries) {
      truncated = true
      return
    }
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (err) {
      lines.push(`${'  '.repeat(level)}! ${basename(dir)} (unreadable: ${String(err?.message ?? err)})`)
      return
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    for (const entry of entries) {
      if (count >= maxEntries) {
        truncated = true
        return
      }
      const absolute = join(dir, entry.name)
      const relPath = relativeTo(root, absolute)
      if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue
      if (isExcluded(patterns, relPath, entry.name)) continue
      count += 1
      const marker = entry.isDirectory() ? '/' : ''
      let size = ''
      if (!entry.isDirectory()) {
        try {
          size = ` (${humanBytes(statSync(absolute).size)})`
        } catch {}
      }
      lines.push(`${'  '.repeat(level)}- ${entry.name}${marker}${size}`)
      if (entry.isDirectory() && level + 1 < depth) visit(absolute, level + 1)
    }
  }

  visit(start, 0)
  return { lines, count, truncated }
}

function runGit(root, args) {
  try {
    const stdout = execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, stdout }
  } catch (err) {
    const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : ''
    const message = stderr || String(err?.message ?? err)
    if (err?.code === 'ENOENT') {
      return { ok: false, error: 'git is not installed or not on PATH; the source-control panes need a local git binary.' }
    }
    return { ok: false, error: `git ${args[0]} failed: ${message}` }
  }
}

function gitStatusText(root) {
  const result = runGit(root, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'])
  if (!result.ok) return result
  const tokens = result.stdout.split('\0')
  const branch = { oid: null, head: null, ahead: 0, behind: 0 }
  const rows = []
  let conflicts = 0
  let untracked = 0
  let staged = 0
  let unstaged = 0
  for (const token of tokens) {
    if (!token) continue
    if (token.startsWith('# branch.oid ')) branch.oid = token.slice(13).trim()
    else if (token.startsWith('# branch.head ')) branch.head = token.slice(14).trim()
    else if (token.startsWith('# branch.ab ')) {
      const match = /\+(\d+)\s+-(\d+)/.exec(token)
      if (match) {
        branch.ahead = Number(match[1])
        branch.behind = Number(match[2])
      }
    } else if (token.startsWith('1 ')) {
      const fields = token.split(' ')
      const xy = fields[1] || '..'
      const path = fields.slice(8).join(' ')
      if (xy[0] !== '.') staged += 1
      if (xy[1] !== '.') unstaged += 1
      rows.push(`${xy} ${path}`)
    } else if (token.startsWith('2 ')) {
      const fields = token.split(' ')
      const xy = fields[1] || '..'
      const path = fields.slice(9).join(' ')
      if (xy[0] !== '.') staged += 1
      if (xy[1] !== '.') unstaged += 1
      rows.push(`${xy} ${path}`)
    } else if (token.startsWith('u ')) {
      const fields = token.split(' ')
      conflicts += 1
      rows.push(`UU ${fields.slice(10).join(' ')}`)
    } else if (token.startsWith('? ')) {
      untracked += 1
      rows.push(`?? ${token.slice(2)}`)
    }
  }
  const head = branch.head ?? 'unknown'
  const lines = [
    `Branch: ${head}${branch.oid && branch.oid !== '(initial)' ? ` (${branch.oid.slice(0, 12)})` : ''}`,
    branch.ahead || branch.behind ? `Ahead ${branch.ahead}, behind ${branch.behind}` : 'Up to date with its upstream (no divergence reported).',
    `Changed: ${staged} staged, ${unstaged} unstaged, ${untracked} untracked, ${conflicts} conflicted`,
  ]
  if (rows.length === 0) {
    lines.push('Working tree clean.')
  } else {
    lines.push('', ...rows.slice(0, 300))
    if (rows.length > 300) lines.push(`... and ${rows.length - 300} more change(s)`)
  }
  return { ok: true, text: lines.join('\n') }
}

function gitLogText(root, limit, all) {
  const args = ['log', `--max-count=${limit}`, '--pretty=format:%h%x1f%s%x1f%an%x1f%ai%x1f%H%x1f%D%x1f%P']
  if (all) args.push('--all')
  const result = runGit(root, args)
  if (!result.ok) return result
  const records = result.stdout.split('\n').filter((line) => line.trim() !== '')
  if (records.length === 0) return { ok: true, text: 'No commits reachable from this repository yet.' }
  const rows = records.map((record) => {
    const [short, subject, author, date, full, refs, parents] = record.split('\x1f')
    const parentCount = parents ? parents.trim().split(' ').filter(Boolean).length : 0
    const refSuffix = refs && refs.trim() !== '' ? ` {${refs.trim()}}` : ''
    const merge = parentCount > 1 ? ` [merge ${parentCount} parents]` : ''
    return `${short}${refSuffix} ${subject} — ${author}, ${date}${merge}`
  })
  const lines = [`Commits: ${rows.length}${all ? ' (all refs)' : ''}`, '', ...rows]
  if (rows.length === limit) lines.push('', `(limit ${limit} reached; ask for more rows with limit)`)
  return { ok: true, text: lines.join('\n') }
}

function jpegSize(buffer) {
  let offset = 2
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1
      continue
    }
    const marker = buffer[offset + 1]
    if (marker === 0xd8 || marker === 0xd9) {
      offset += 2
      continue
    }
    if (marker >= 0xd0 && marker <= 0xd7) {
      offset += 2
      continue
    }
    const length = buffer.readUInt16BE(offset + 2)
    if (length < 2) return null
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) }
    }
    offset += 2 + length
  }
  return null
}

function webpSize(buffer) {
  const chunk = buffer.toString('ascii', 12, 16)
  if (chunk === 'VP8X') {
    if (buffer.length < 30) return null
    return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) }
  }
  if (chunk === 'VP8 ' && buffer.length >= 30) {
    return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff }
  }
  if (chunk === 'VP8L' && buffer.length >= 25) {
    const bits = buffer.readUInt32LE(21)
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
  }
  return null
}

function imageSize(buffer, extension) {
  if (extension === '.png' && buffer.length >= 24 && buffer.toString('ascii', 1, 4) === 'PNG') {
    return { format: 'PNG', width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
  }
  if ((extension === '.gif') && buffer.length >= 10 && buffer.toString('ascii', 0, 3) === 'GIF') {
    return { format: 'GIF', width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) }
  }
  if (extension === '.bmp' && buffer.length >= 26 && buffer.toString('ascii', 0, 2) === 'BM') {
    return { format: 'BMP', width: Math.abs(buffer.readInt32LE(18)), height: Math.abs(buffer.readInt32LE(22)) }
  }
  if ((extension === '.jpg' || extension === '.jpeg') && buffer[0] === 0xff && buffer[1] === 0xd8) {
    const size = jpegSize(buffer)
    if (size) return { format: 'JPEG', ...size }
    return null
  }
  if (extension === '.webp' && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    const size = webpSize(buffer)
    if (size) return { format: 'WebP', ...size }
    return null
  }
  if (extension === '.ico' && buffer.length >= 22 && buffer.readUInt16LE(0) === 0 && buffer.readUInt16LE(2) === 1) {
    const count = buffer.readUInt16LE(4)
    if (count > 0) {
      const width = buffer[6] === 0 ? 256 : buffer[6]
      const height = buffer[7] === 0 ? 256 : buffer[7]
      return { format: 'ICO', width, height, frames: count }
    }
  }
  return null
}

function readTextFile(root, requested, startLine, maxLines, maxBytes) {
  const resolved = insidePath(root, requested)
  if (resolved.error) return resolved
  let info
  try {
    info = statSync(resolved.path)
  } catch (err) {
    return { error: `Cannot stat ${requested}: ${String(err?.message ?? err)}` }
  }
  if (info.isDirectory()) return { error: `Is a directory: ${requested} (use sidebar_files to list it)` }
  const limit = Math.min(Math.max(1, maxBytes || READ_MAX_BYTES), READ_MAX_BYTES)
  let buffer
  try {
    const raw = readFileSync(resolved.path)
    buffer = raw.length > limit ? raw.subarray(0, limit) : raw
  } catch (err) {
    return { error: `Cannot read ${requested}: ${String(err?.message ?? err)}` }
  }
  if (isBinary(buffer)) {
    return {
      text: `Binary file: ${relativeTo(root, resolved.path)}\nSize: ${humanBytes(info.size)}\nType: ${imageSize(buffer, extname(resolved.path).toLowerCase())?.format ?? 'binary'}`,
    }
  }
  const content = buffer.toString('utf8')
  const allLines = content.split(/\r?\n/)
  const start = Math.max(1, startLine || 1)
  const count = Math.min(Math.max(1, maxLines || 200), 2000)
  const slice = allLines.slice(start - 1, start - 1 + count)
  const width = String(start + slice.length - 1).length
  const body = slice.map((line, index) => `${String(start + index).padStart(width, ' ')} | ${line}`).join('\n')
  const header = [
    `File: ${relativeTo(root, resolved.path)}`,
    `Size: ${humanBytes(info.size)} · Lines: ${allLines.length} · Showing ${slice.length} from line ${start}`,
  ]
  if (buffer.length < info.size) header.push(`(truncated at ${humanBytes(limit)} of ${humanBytes(info.size)})`)
  return { text: `${header.join('\n')}\n\n${body}` }
}

function searchText(root, query, scope, maxResults, caseSensitive, extensions) {
  const started = Date.now()
  const patterns = []
  const extensionSet = new Set(
    (Array.isArray(extensions) ? extensions : [])
      .filter((value) => typeof value === 'string' && value.trim() !== '')
      .map((value) => (value.startsWith('.') ? value : `.${value}`).toLowerCase()),
  )
  const needle = caseSensitive ? query : query.toLowerCase()
  const results = []
  let scanned = 0
  let skipped = 0
  let truncated = false
  const depthLimit = SEARCH_DEPTH_LIMIT
  const walkResult = walk(scope, { maxDepth: depthLimit, patterns }, (entry) => {
    if (results.length >= maxResults) {
      truncated = true
      return false
    }
    if (entry.isDirectory) return true
    if (extensionSet.size > 0 && !extensionSet.has(extname(entry.name).toLowerCase())) return true
    let info
    try {
      info = statSync(entry.absolute)
    } catch {
      return true
    }
    if (info.size > SEARCH_MAX_FILE_BYTES) {
      skipped += 1
      return true
    }
    scanned += 1
    if (scanned > SEARCH_MAX_FILES) {
      truncated = true
      return false
    }
    let buffer
    try {
      buffer = readFileSync(entry.absolute)
    } catch {
      skipped += 1
      return true
    }
    if (buffer.includes(0)) {
      skipped += 1
      return true
    }
    const lines = buffer.toString('utf8').split(/\r?\n/)
    for (let index = 0; index < lines.length; index += 1) {
      const haystack = caseSensitive ? lines[index] : lines[index].toLowerCase()
      const column = haystack.indexOf(needle)
      if (column < 0) continue
      results.push(`${relativeTo(root, entry.absolute)}:${index + 1}:${column + 1}: ${lines[index].trim().slice(0, 200)}`)
      if (results.length >= maxResults) {
        truncated = true
        return false
      }
    }
    return true
  })
  const walkCapped = walkResult.stopped
  const lines = [
    `Query: ${query}${caseSensitive ? ' (case sensitive)' : ' (case insensitive)'} · Scope: ${relativeTo(root, scope)}`,
    `Matches: ${results.length}${truncated || walkCapped ? '+' : ''} · Files read: ${scanned} · Files skipped: ${skipped} · Visited: ${walkResult.visited}`,
    `Walk: depth ≤ ${depthLimit}${walkCapped ? ` · stopped at the ${WALK_ENTRY_CAP}-entry cap` : ''}`,
  ]
  if (results.length === 0) lines.push('', 'No matching text found in this scope.')
  else {
    lines.push('', ...results)
    if (truncated) lines.push('', '(result or file cap reached; narrow the scope or extensions)')
  }
  if (walkCapped) lines.push('', `(walk stopped at ${WALK_ENTRY_CAP} visited entries; results may be incomplete, narrow the scope)`)
  lines.push('', `(${Date.now() - started} ms)`)
  return { text: lines.join('\n') }
}

export const main = {
  name: 'agh-better-sidebar',
  apply(ctx, config = {}) {
    ctx.tools.register({
      name: 'sidebar_files',
      description: 'List one directory of the workspace as an indented tree, with sizes, default noise-directory excludes and optional glob excludes. Read-only.',
      parameters: schema({
        root: rootProperty,
        path: { ...string, description: 'Directory relative to the workspace root; defaults to the root.' },
        depth: { ...integer, minimum: 1, maximum: 5, default: 2, description: 'How many levels to descend (1-5).' },
        maxEntries: { ...integer, minimum: 1, maximum: TREE_MAX, default: TREE_DEFAULT_MAX, description: 'Entry cap (1-2000).' },
        exclude: { ...stringList, description: 'Extra names, globs or dir/name paths to hide, e.g. ["*.map", "tmp"].' },
      }),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      async execute(args) {
        const rootResult = workspaceRoot(args?.root, config)
        if (rootResult.error) return fail(rootResult.error)
        const root = rootResult.root
        const target = insidePath(root, args?.path)
        if (target.error) return fail(target.error)
        let info
        try {
          info = statSync(target.path)
        } catch (err) {
          return fail(`Cannot stat ${args?.path}: ${String(err?.message ?? err)}`)
        }
        if (!info.isDirectory()) return fail(`Not a directory: ${args?.path}`)
        const depth = Math.min(Math.max(1, args?.depth ?? 2), 5)
        const maxEntries = Math.min(Math.max(1, args?.maxEntries ?? TREE_DEFAULT_MAX), TREE_MAX)
        const patterns = compileExcludes(args?.exclude)
        const { lines, count, truncated } = treeLines(root, target.path, depth, maxEntries, patterns)
        const header = [
          `Workspace: ${root}`,
          `Directory: ${relativeTo(root, target.path)} · depth ${depth} · ${count} entr${count === 1 ? 'y' : 'ies'}${truncated ? ` (capped at ${maxEntries})` : ''}`,
          '',
        ]
        return text(header.concat(lines.length > 0 ? lines : ['(empty directory)']).join('\n'))
      },
    })

    ctx.tools.register({
      name: 'sidebar_read',
      description: 'Preview a text file from the workspace with line numbers, or describe a binary file. Read-only and bounded.',
      parameters: schema({
        root: rootProperty,
        path: { ...string, description: 'File relative to the workspace root.' },
        startLine: { ...integer, minimum: 1, default: 1, description: 'First line to show (1-based).' },
        maxLines: { ...integer, minimum: 1, maximum: 2000, default: 200, description: 'Line cap (1-2000).' },
        maxBytes: { ...integer, minimum: 1, maximum: READ_MAX_BYTES, default: READ_MAX_BYTES, description: `Byte cap (<= ${READ_MAX_BYTES}).` },
      }, ['path']),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      async execute(args) {
        const rootResult = workspaceRoot(args?.root, config)
        if (rootResult.error) return fail(rootResult.error)
        const result = readTextFile(rootResult.root, args?.path, args?.startLine, args?.maxLines, args?.maxBytes)
        if (result.error) return fail(result.error)
        return text(result.text)
      },
    })

    ctx.tools.register({
      name: 'sidebar_search',
      description: 'Search the workspace for literal text (case-insensitive by default), skipping noise directories and binary files. Read-only and bounded.',
      parameters: schema({
        root: rootProperty,
        query: { ...string, minLength: 1, description: 'Literal text to find.' },
        path: { ...string, description: 'Directory relative to the workspace root; defaults to the root.' },
        maxResults: { ...integer, minimum: 1, maximum: SEARCH_MAX_RESULTS, default: 100, description: 'Match cap (1-200).' },
        caseSensitive: { ...boolean, default: false, description: 'Match case exactly.' },
        extensions: { ...stringList, description: 'Only these extensions, e.g. ["ts", ".md"].' },
      }, ['query']),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      async execute(args) {
        const query = typeof args?.query === 'string' ? args.query : ''
        if (query.trim() === '') return fail('query must be a non-empty string')
        const rootResult = workspaceRoot(args?.root, config)
        if (rootResult.error) return fail(rootResult.error)
        const root = rootResult.root
        const scope = insidePath(root, args?.path)
        if (scope.error) return fail(scope.error)
        let info
        try {
          info = statSync(scope.path)
        } catch (err) {
          return fail(`Cannot stat ${args?.path}: ${String(err?.message ?? err)}`)
        }
        if (!info.isDirectory()) return fail(`Search scope is not a directory: ${args?.path}`)
        const maxResults = Math.min(Math.max(1, args?.maxResults ?? 100), SEARCH_MAX_RESULTS)
        const result = searchText(root, query, scope.path, maxResults, args?.caseSensitive === true, args?.extensions)
        return text(result.text)
      },
    })

    ctx.tools.register({
      name: 'sidebar_git_status',
      description: 'Read the current branch and working-tree status of the workspace repository (porcelain v2, untracked files included). Read-only.',
      parameters: schema({
        root: rootProperty,
        path: { ...string, description: 'Repository or subdirectory relative to the workspace root; defaults to the root.' },
      }),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      async execute(args) {
        const rootResult = workspaceRoot(args?.root, config)
        if (rootResult.error) return fail(rootResult.error)
        const target = insidePath(rootResult.root, args?.path)
        if (target.error) return fail(target.error)
        let info
        try {
          info = statSync(target.path)
        } catch (err) {
          return fail(`Cannot stat ${args?.path}: ${String(err?.message ?? err)}`)
        }
        const directory = info.isDirectory() ? target.path : dirname(target.path)
        const result = gitStatusText(directory)
        if (!result.ok) return fail(result.error)
        return text(result.text)
      },
    })

    ctx.tools.register({
      name: 'sidebar_git_log',
      description: 'Read commit graph rows (short hash, subject, author, date, refs, merge parents) from the workspace repository. Read-only; never fetches or checks out.',
      parameters: schema({
        root: rootProperty,
        path: { ...string, description: 'Repository or subdirectory relative to the workspace root; defaults to the root.' },
        limit: { ...integer, minimum: 1, maximum: 100, default: 20, description: 'Commit cap (1-100).' },
        all: { ...boolean, default: false, description: 'Include every ref, like the commit graph lane view.' },
      }),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      async execute(args) {
        const rootResult = workspaceRoot(args?.root, config)
        if (rootResult.error) return fail(rootResult.error)
        const target = insidePath(rootResult.root, args?.path)
        if (target.error) return fail(target.error)
        let info
        try {
          info = statSync(target.path)
        } catch (err) {
          return fail(`Cannot stat ${args?.path}: ${String(err?.message ?? err)}`)
        }
        const directory = info.isDirectory() ? target.path : dirname(target.path)
        const limit = Math.min(Math.max(1, args?.limit ?? 20), 100)
        const result = gitLogText(directory, limit, args?.all === true)
        if (!result.ok) return fail(result.error)
        return text(result.text)
      },
    })

    ctx.tools.register({
      name: 'sidebar_image_info',
      description: 'Read the format, pixel dimensions and size of a raster image (PNG, JPEG, GIF, WebP, BMP, ICO) without decoding it. Read-only.',
      parameters: schema({
        root: rootProperty,
        path: { ...string, description: 'Image path relative to the workspace root.' },
      }, ['path']),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      async execute(args) {
        const rootResult = workspaceRoot(args?.root, config)
        if (rootResult.error) return fail(rootResult.error)
        const root = rootResult.root
        const resolved = insidePath(root, args?.path)
        if (resolved.error) return fail(resolved.error)
        const extension = extname(resolved.path).toLowerCase()
        if (!IMAGE_EXTENSIONS.has(extension)) {
          return fail(`Not a supported raster image (${extension || 'no extension'}); expected png, jpg, jpeg, gif, webp, bmp or ico. SVG stays with the host preview.`)
        }
        let info
        let buffer
        try {
          info = statSync(resolved.path)
          const raw = readFileSync(resolved.path)
          buffer = raw.subarray(0, Math.min(raw.length, 65536))
        } catch (err) {
          return fail(`Cannot read ${args?.path}: ${String(err?.message ?? err)}`)
        }
        let size = null
        try {
          size = imageSize(buffer, extension)
        } catch (err) {
          return fail(`Could not read image dimensions from ${args?.path}: ${String(err?.message ?? err)}`)
        }
        if (!size) return fail(`Could not read image dimensions from ${args?.path}; the header is malformed or the format variant is unsupported.`)
        return text([
          `Image: ${relativeTo(root, resolved.path)}`,
          `Format: ${size.format}${size.frames ? ` · ${size.frames} frame(s)` : ''}`,
          `Dimensions: ${size.width} × ${size.height} px`,
          `Size: ${humanBytes(info.size)}`,
          `Megapixels: ${((size.width * size.height) / 1e6).toFixed(2)}`,
        ].join('\n'))
      },
    })

    try {
      const body = readFileSync(join(SKILL_DIR, 'better-sidebar-workbench', 'SKILL.md'), 'utf8')
      ctx.skills.register({
        name: 'better-sidebar-workbench',
        description: 'Use the sidebar workbench tools: file tree, previews, text search, git status and commit rows, image dimensions.',
        body,
      })
    } catch (err) {
      ctx.logger?.warn?.(`better-sidebar-workbench skill was not registered: ${String(err?.message ?? err)}`)
    }
  },
}

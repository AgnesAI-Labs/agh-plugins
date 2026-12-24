import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

// agh-world-core — the durable, host-independent core of the upstream digital-life runtime.
//
// The upstream package is a full "world" runtime: it hooks agent presets, session
// persistence, LLM turn scheduling and a browser console. This port keeps the part that is
// pure file state — the memory archive, notes, cognitive wiki, layered persona, world prompt
// and the plan-next daily routine — and re-exposes the console as AGH surfaces:
//   * a `world.console` projection carrying the snapshot of every console tab,
//   * a `status.line` slot renderer showing the active world at a glance.
// Everything lives as plain Markdown / JSONL under the plugin data root
// (`~/.local/share/agh-world-core/worlds/<worldId>` by default, override with `worldsDir`),
// so every write stays inspectable and reversible. The plugin never reads AGH_HOME.

const Kind = Symbol.for('TypeBox.Kind')
const str = (options = {}) => ({ [Kind]: 'String', type: 'string', ...options })
const num = (options = {}) => ({ [Kind]: 'Number', type: 'number', ...options })
const obj = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})
const arr = (items, options = {}) => ({ [Kind]: 'Array', type: 'array', items, ...options })

function text(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] }
}

function failure(message) {
  return { content: [{ type: 'text', text: message }], isError: true }
}

// The plugin never reads AGH_HOME: its data root is an explicit plugin option, so the
// host decides where the world lives and the plugin stays inside that one directory.
function dataRoot(config) {
  const configured = config?.worldsDir ?? config?.dataDir
  if (configured) return path.resolve(String(configured))
  return path.join(homedir(), '.local', 'share', 'agh-world-core', 'worlds')
}

function worldRoot(config) {
  const worldId = sanitizeId(config?.worldId) || 'default'
  return path.join(dataRoot(config), worldId)
}

function sanitizeId(value) {
  const id = String(value ?? '').trim()
  return /^[A-Za-z0-9._-]{1,64}$/.test(id) ? id : ''
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true })
  return dir
}

function atomicWrite(file, content) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, content)
  renameSync(tmp, file)
}

function readText(file, fallback = '') {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return fallback
  }
}

function nowIso() {
  return new Date().toISOString()
}

function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`
}

function dayKey(date = new Date(), timeZone = '') {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || undefined,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date)
  } catch {
    return date.toISOString().slice(0, 10)
  }
}

// Layout inside the plugin data root: <worldsDir>/<worldId>.
function layout(root) {
  return {
    root,
    archive: path.join(root, 'memory', 'archive.jsonl'),
    notes: path.join(root, 'notes.md'),
    wiki: path.join(root, 'wiki'),
    persona: path.join(root, 'persona.md'),
    self: path.join(root, '我.md'),
    worldPrompt: path.join(root, 'world-prompt.md'),
    plans: path.join(root, 'plan'),
    diary: path.join(root, 'diary'),
    album: path.join(root, 'album'),
    albumIndex: path.join(root, 'album', 'photos.jsonl'),
    alarms: path.join(root, 'alarms.json'),
    triggers: path.join(root, 'memory-triggers.jsonl'),
  }
}

function readRecords(file) {
  return readJsonLines(file).filter((record) => typeof record.text === 'string')
}

function readJsonLines(file) {
  const raw = readText(file)
  const out = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const record = JSON.parse(trimmed)
      if (record && typeof record === 'object') out.push(record)
    } catch {
      // A partially written line is skipped instead of poisoning the whole file.
    }
  }
  return out
}

function appendRecord(file, record) {
  ensureDir(path.dirname(file))
  const existing = readText(file)
  const prefix = existing === '' || existing.endsWith('\n') ? '' : '\n'
  // Rewrite through a temp file plus rename: an interrupted append must never truncate
  // the records that were already durable.
  atomicWrite(file, `${existing}${prefix}${JSON.stringify(record)}\n`)
  return record
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readText(file)) ?? fallback
  } catch {
    return fallback
  }
}

function writeJson(file, value) {
  atomicWrite(file, `${JSON.stringify(value, null, 2)}\n`)
  return value
}

function sniffMediaType(data) {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 6 && data.toString('ascii', 0, 3) === 'GIF') return 'image/gif'
  if (data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return ''
}

const EXT_BY_TYPE = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' }

function clockMinutes(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value ?? '').trim())
  return match ? Number(match[1]) * 60 + Number(match[2]) : -1
}

/** A local HH:MM today counted from the current local wall clock. */
function localTodayAt(hhmm, now, timeZone) {
  const stamp = dayKey(now, timeZone)
  const [year, month, day] = stamp.split('-').map(Number)
  const [hour, minute] = hhmm.split(':').map(Number)
  if (!timeZone) return new Date(year, month - 1, day, hour, minute, 0, 0)
  const offset = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'longOffset' }).formatToParts(now).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT'
  const zone = offset === 'GMT' ? 'Z' : offset.replace('GMT', '')
  const at = new Date(`${stamp}T${hhmm}:00${zone}`)
  return Number.isFinite(at.getTime()) ? at : undefined
}

function readDiaryDates(files) {
  try {
    return readdirSync(files.diary)
      .map((name) => /^(\d{4}-\d{2}-\d{2})\.md$/.exec(name)?.[1])
      .filter(Boolean)
      .sort()
  } catch {
    return []
  }
}

// The seven console tabs of the upstream World Console, rebuilt from the same files the
// tools write. This is the single source of truth behind both the `world.console`
// projection and the workbench panel, so the UI can never drift from the tools.
const CONSOLE_TABS = ['memory', 'notes', 'wiki', 'persona', 'plan', 'album', 'diary']

function consoleSnapshot(files, timeZone = '') {
  const records = readRecords(files.archive)
  const notes = readNotes(files.notes)
  const photos = readJsonLines(files.albumIndex)
  const today = dayKey(new Date(), timeZone)
  const plan = readText(path.join(files.plans, `${today}.md`)).trim()
  const alarms = readJson(files.alarms, {})
  const last = records.length > 0 ? records[records.length - 1] : null
  return {
    worldDir: files.root,
    tabs: [...CONSOLE_TABS],
    memory: { records: records.length, lastAt: typeof last?.at === 'string' ? last.at : null },
    notes: { count: notes.length },
    wiki: { pages: listWiki(files.wiki).map((file) => file.replace(/\.md$/, '')) },
    persona: {
      personaChars: readText(files.persona).length,
      selfChars: readText(files.self).length,
    },
    plan: { day: today, text: plan, scheduled: Array.isArray(alarms.planDay?.items) ? alarms.planDay.items.length : 0 },
    album: { photos: photos.length },
    diary: { days: readDiaryDates(files).length },
    alarm: alarms.temporary ? { at: String(alarms.temporary.at ?? ''), note: String(alarms.temporary.note ?? '') } : null,
  }
}

const CONSOLE_STATE_SCHEMA = {
  type: 'object',
  required: ['worldDir', 'tabs', 'memory', 'notes', 'wiki', 'persona', 'plan', 'album', 'diary', 'alarm'],
  properties: {
    worldDir: { type: 'string' },
    tabs: { type: 'array', items: { type: 'string' } },
    memory: {
      type: 'object',
      required: ['records', 'lastAt'],
      properties: { records: { type: 'number' }, lastAt: { type: ['string', 'null'] } },
      additionalProperties: false,
    },
    notes: {
      type: 'object',
      required: ['count'],
      properties: { count: { type: 'number' } },
      additionalProperties: false,
    },
    wiki: {
      type: 'object',
      required: ['pages'],
      properties: { pages: { type: 'array', items: { type: 'string' } } },
      additionalProperties: false,
    },
    persona: {
      type: 'object',
      required: ['personaChars', 'selfChars'],
      properties: { personaChars: { type: 'number' }, selfChars: { type: 'number' } },
      additionalProperties: false,
    },
    plan: {
      type: 'object',
      required: ['day', 'text', 'scheduled'],
      properties: { day: { type: 'string' }, text: { type: 'string' }, scheduled: { type: 'number' } },
      additionalProperties: false,
    },
    album: {
      type: 'object',
      required: ['photos'],
      properties: { photos: { type: 'number' } },
      additionalProperties: false,
    },
    diary: {
      type: 'object',
      required: ['days'],
      properties: { days: { type: 'number' } },
      additionalProperties: false,
    },
    alarm: {
      type: ['object', 'null'],
      required: ['at', 'note'],
      properties: { at: { type: 'string' }, note: { type: 'string' } },
      additionalProperties: false,
    },
  },
  additionalProperties: false,
}

const SEP = '\n§\n'

function readNotes(file) {
  return readText(file)
    .split(/\n§\n/)
    .map((chunk) => chunk.trim())
    .filter(Boolean)
}

function appendNote(file, body) {
  const notes = readNotes(file)
  notes.push(body)
  atomicWrite(file, `${notes.join(SEP)}\n`)
  return notes.length
}

function listWiki(wikiDir) {
  try {
    return readdirSync(wikiDir)
      .filter((name) => name.endsWith('.md'))
      .sort()
  } catch {
    return []
  }
}

function wikiFile(wikiDir, title) {
  const clean = String(title ?? '')
    .replace(/\.md$/i, '')
    .replace(/[/\\]/g, '_')
    .trim()
  if (!clean) return ''
  return path.join(wikiDir, `${clean}.md`)
}

function defaultWorldPrompt() {
  return [
    '我住在一个自己的世界里，眼前是最近的对话，身后是留在家里的记忆。',
    '',
    '{{persona}}',
    '',
    '## 我的时间',
    '现在是 {{now}}（{{timeZone}}），今天是我在这个世界里的 {{day}}。',
    '',
    '## 我的记忆',
    '翻记忆是日常的一部分：用 world_memory_find 找线索，用 world_memory_read 看原话。',
    '想不起来不代表没发生过；翻不到就说不记得，别凭印象编。',
    '',
    '## 我的笔记',
    '给以后的自己留话用 world_note_add，写进 {{notesFile}}。',
  ].join('\n')
}

function renderPrompt(template, vars) {
  return template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (match, key) => {
    const value = vars[key]
    return value === undefined ? match : String(value)
  })
}

function snippet(body, query, radius = 90) {
  const index = body.toLowerCase().indexOf(query.toLowerCase())
  if (index < 0) return body.slice(0, radius * 2).replace(/\s+/g, ' ')
  const start = Math.max(0, index - radius)
  const end = Math.min(body.length, index + query.length + radius)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < body.length ? '…' : ''
  return `${prefix}${body.slice(start, end).replace(/\s+/g, ' ')}${suffix}`
}

const MEMORY_META = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
}

const WRITE_META = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: false,
}

export const name = 'agh-world-core'

export const inject = ['tools', 'skills', 'projections', 'slots']

export const main = {
  name,
  apiRange: '^5.0.0',
  inject,
  apply(ctx, config = {}) {
    const timeZone = String(config.timeZone || '')
    const partner = String(config.companionName || config.partnerName || '对方')

    const world = () => {
      const root = worldRoot(config)
      const files = layout(root)
      ensureDir(root)
      return files
    }

    const renderWorldPrompt = (files) => {
      const userPrompt = readText(files.worldPrompt)
      const template = userPrompt.trim() ? userPrompt : defaultWorldPrompt()
      const persona = readText(files.persona).trim()
      return {
        template,
        rendered: renderPrompt(template, {
          partner,
          now: new Date().toLocaleString('zh-CN', timeZone ? { timeZone } : undefined),
          timeZone: timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
          day: dayKey(new Date(), timeZone),
          persona: persona || '（还没有写下人设）',
          notesFile: files.notes,
          worldDir: files.root,
        }),
      }
    }

    // ---- console surfaces ----------------------------------------------------
    // The upstream World Console is a browser client over the same world files. AGH
    // exposes that as a projection (durable, replayable snapshot) plus a workbench slot,
    // so the seven tabs are a first-class surface instead of a host-internal privilege.
    try {
      ctx.projections.register({
        name: 'world.console',
        stateVersion: 1,
        stateSchema: CONSOLE_STATE_SCHEMA,
        inputEventTypes: ['world.*'],
        maxStateBytes: 65536,
        init: () => consoleSnapshot(world(), timeZone),
        apply: (_state, _event) => consoleSnapshot(world(), timeZone),
      })
    } catch {
      // A host without the projections surface keeps the tools and the skill.
    }

    try {
      ctx.slots.register('status.line', () => {
        try {
          const snapshot = consoleSnapshot(world(), timeZone)
          return {
            text: `world: ${path.basename(snapshot.worldDir)} · ${snapshot.memory.records} memories · ${snapshot.notes.count} notes · ${snapshot.album.photos} photos`,
            level: 'info',
          }
        } catch {
          return { text: 'world: store unavailable', level: 'warn' }
        }
      })
    } catch {
      // A host without the status line slot keeps the tools and the projection.
    }

    ctx.tools.register({
      name: 'world_status',
      description:
        'Show where this world keeps its files and how much it remembers (archive size, notes, wiki pages, today plan). / 查看世界目录、记忆条数、笔记与今日计划。',
      parameters: obj({}),
      meta: { ...MEMORY_META },
      async execute() {
        try {
          const files = world()
          const records = readRecords(files.archive)
          const plan = readText(path.join(files.plans, `${dayKey(new Date(), timeZone)}.md`))
          return text({
            worldDir: files.root,
            archive: files.archive,
            archiveRecords: records.length,
            lastRecordAt: records.length > 0 ? records[records.length - 1].at : null,
            notes: readNotes(files.notes).length,
            diaryDays: readDiaryDates(files).length,
            photos: readJsonLines(files.albumIndex).length,
            temporaryAlarm: readJson(files.alarms, {}).temporary ?? null,
            pendingMemoryTriggers: readJsonLines(files.triggers).filter((row) => !row.firedAt && Date.parse(row.dueAt) > Date.now()).length,
            wikiPages: listWiki(files.wiki).map((f) => f.replace(/\.md$/, '')),
            personaChars: readText(files.persona).length,
            selfChars: readText(files.self).length,
            todayPlan: plan.trim() ? plan.trim() : '（今天还没有计划）',
          })
        } catch (error) {
          return failure(`读取世界状态失败：${error.message}`)
        }
      },
    })

    ctx.tools.register({
      name: 'world_memory_find',
      description:
        'Find literal clues in the memory archive, notes and cognitive wiki. Returns snippets with ids so world_memory_read can show the original wording. / 在世界记忆、笔记与认识页中做字面检索。',
      parameters: obj(
        {
          query: str({ minLength: 1, description: '要检索的字面关键词。' }),
          limit: num({ description: '最多返回多少条，默认 8。' }),
          scope: str({ enum: ['all', 'archive', 'notes', 'wiki', 'diary'], description: '检索范围，默认 all。' }),
        },
        ['query'],
      ),
      meta: { ...MEMORY_META, isOpenWorld: false },
      async execute(args) {
        try {
          const query = String(args.query ?? '').trim()
          if (!query) return failure('query 不能为空，请给出要检索的字面关键词。')
          const limit = Math.min(Math.max(Number(args.limit) || 8, 1), 50)
          const scope = ['all', 'archive', 'notes', 'wiki', 'diary'].includes(args.scope) ? args.scope : 'all'
          const files = world()
          const hits = []

          if (scope === 'all' || scope === 'archive') {
            for (const record of readRecords(files.archive)) {
              if (record.text.toLowerCase().includes(query.toLowerCase())) {
                hits.push({ kind: 'archive', id: record.id, at: record.at, snippet: snippet(record.text, query) })
              }
            }
          }
          if (scope === 'all' || scope === 'notes') {
            readNotes(files.notes).forEach((body, index) => {
              if (body.toLowerCase().includes(query.toLowerCase())) {
                hits.push({ kind: 'notes', id: `note_${index + 1}`, snippet: snippet(body, query) })
              }
            })
          }
          if (scope === 'all' || scope === 'wiki') {
            for (const file of listWiki(files.wiki)) {
              const body = readText(path.join(files.wiki, file))
              if (body.toLowerCase().includes(query.toLowerCase())) {
                hits.push({ kind: 'wiki', id: file.replace(/\.md$/, ''), snippet: snippet(body, query) })
              }
            }
          }

          if (scope === 'all' || scope === 'diary') {
            for (const date of readDiaryDates(files)) {
              const body = readText(path.join(files.diary, `${date}.md`))
              if (body.toLowerCase().includes(query.toLowerCase())) {
                hits.push({ kind: 'diary', id: `diary_${date}`, date, snippet: snippet(body, query) })
              }
            }
          }

          const shown = hits.slice(0, limit)
          if (shown.length === 0) {
            return text(`没有在${scope === 'all' ? '记忆、日记、笔记与认识页' : scope}里找到「${query}」。这表示这里没有留下相关记录，不代表没有发生过；不要凭印象补写。`)
          }
          return text({ query, total: hits.length, returned: shown.length, hits: shown })
        } catch (error) {
          return failure(`检索记忆失败：${error.message}`)
        }
      },
    })

    ctx.tools.register({
      name: 'world_memory_read',
      description:
        'Read one complete memory: an archive record id, note_<n>, a wiki page title, or the newest records when no id is given. / 读取一条完整记忆：archive id、note_<n>、认识页标题，或不带 id 时读最近几条。',
      parameters: obj({
        id: str({ description: 'world_memory_find 返回的 id。省略时读最近的归档记录。' }),
        limit: num({ description: '不带 id 时返回的最近记录条数，默认 5。' }),
      }),
      meta: { ...MEMORY_META },
      async execute(args) {
        try {
          const files = world()
          const id = String(args.id ?? '').trim()
          if (!id) {
            const records = readRecords(files.archive)
            const limit = Math.min(Math.max(Number(args.limit) || 5, 1), 50)
            if (records.length === 0) return text('记忆档案还是空的，这里还没有保存过任何对话或记录。')
            return text(records.slice(-limit))
          }
          if (/^diary_\d{4}-\d{2}-\d{2}$/.test(id)) {
            const date = id.slice(6)
            const file = path.join(files.diary, `${date}.md`)
            if (!existsSync(file)) return failure(`没有 ${date} 的日记。`)
            return text({ id, date, file, text: readText(file) })
          }
          if (/^note_\d+$/.test(id)) {
            const notes = readNotes(files.notes)
            const index = Number(id.slice(5)) - 1
            if (index < 0 || index >= notes.length) return failure(`没有 ${id}，当前共 ${notes.length} 条笔记。`)
            return text({ id, text: notes[index] })
          }
          const record = readRecords(files.archive).find((item) => item.id === id)
          if (record) return text(record)
          const wikiPath = wikiFile(files.wiki, id)
          if (wikiPath && existsSync(wikiPath)) {
            return text({ id, title: id, text: readText(wikiPath) })
          }
          return failure(`没有找到记忆 ${id}。可以先用 world_memory_find 找线索。`)
        } catch (error) {
          return failure(`读取记忆失败：${error.message}`)
        }
      },
    })

    ctx.tools.register({
      name: 'world_memory_add',
      description:
        'Save one durable memory record (a conversation excerpt, a decision, a small event worth keeping). Appends to the JSONL archive. / 追加一条长期记忆记录。',
      parameters: obj(
        {
          text: str({ minLength: 1, description: '要留下的正文。' }),
          kind: str({ enum: ['talk', 'event', 'decision', 'feeling'], description: '记录类型，默认 talk。' }),
          tags: str({ description: '可选标签，逗号分隔。' }),
        },
        ['text'],
      ),
      meta: { ...WRITE_META },
      async execute(args) {
        try {
          const body = String(args.text ?? '').trim()
          if (!body) return failure('text 不能为空，请给出要留下的内容。')
          const files = world()
          const record = appendRecord(files.archive, {
            id: newId('mem'),
            at: nowIso(),
            kind: ['talk', 'event', 'decision', 'feeling'].includes(args.kind) ? args.kind : 'talk',
            tags: String(args.tags ?? '')
              .split(',')
              .map((tag) => tag.trim())
              .filter(Boolean),
            text: body,
          })
          return text({ saved: true, record })
        } catch (error) {
          return failure(`保存记忆失败：${error.message}`)
        }
      },
    })

    ctx.tools.register({
      name: 'world_note_add',
      description:
        'Leave a short note for the future self (a promise, someone\'s recent situation, an unfinished thought). Appends to notes.md. / 给以后的自己留一条笔记。',
      parameters: obj({ text: str({ minLength: 1, description: '这条笔记的正文。' }) }, ['text']),
      meta: { ...WRITE_META },
      async execute(args) {
        try {
          const body = String(args.text ?? '').trim()
          if (!body) return failure('text 不能为空，请给出要记下的内容。')
          const files = world()
          const total = appendNote(files.notes, `- ${nowIso()} ${body}`)
          return text({ saved: true, file: files.notes, notes: total })
        } catch (error) {
          return failure(`写笔记失败：${error.message}`)
        }
      },
    })

    ctx.tools.register({
      name: 'world_wiki_open',
      description:
        'Open (or list) the cognitive wiki: one Markdown page per person, place or thing already understood. / 打开或列出认识页（人物 / 地点 / 事物）。',
      parameters: obj({
        title: str({ description: '认识页标题；省略时列出全部页面。' }),
      }),
      meta: { ...MEMORY_META },
      async execute(args) {
        try {
          const files = world()
          const title = String(args.title ?? '').trim()
          if (!title) {
            const pages = listWiki(files.wiki).map((file) => file.replace(/\.md$/, ''))
            return text(pages.length === 0 ? `认识页还是空的（目录 ${files.wiki}）。` : { dir: files.wiki, pages })
          }
          const file = wikiFile(files.wiki, title)
          if (!file || !existsSync(file)) {
            return failure(`还没有「${title}」这一页。想留下认识，可以在世界目录 ${files.wiki} 里写 ${title}.md。`)
          }
          return text({ title: path.basename(file, '.md'), text: readText(file) })
        } catch (error) {
          return failure(`打开认识页失败：${error.message}`)
        }
      },
    })

    ctx.tools.register({
      name: 'world_persona_read',
      description:
        'Read the layered persona (persona.md) and the self file (我.md) that shape this world\'s voice. / 读取分层人设与「我」文件。',
      parameters: obj({ which: str({ enum: ['all', 'persona', 'self'], description: '读取哪一份，默认 all。' }) }),
      meta: { ...MEMORY_META },
      async execute(args) {
        try {
          const files = world()
          const which = ['all', 'persona', 'self'].includes(args.which) ? args.which : 'all'
          const result = { personaFile: files.persona, selfFile: files.self }
          if (which !== 'self') result.persona = readText(files.persona).trim() || '（人设文件还是空的）'
          if (which !== 'persona') result.self = readText(files.self).trim() || '（「我」文件还是空的）'
          return text(result)
        } catch (error) {
          return failure(`读取人设失败：${error.message}`)
        }
      },
    })

    ctx.tools.register({
      name: 'world_persona_add_layer',
      description:
        'Append one persona layer to persona.md. Layers are separated by a "---" line so earlier wording stays intact. / 追加一层人设，旧内容保持不变。',
      parameters: obj(
        {
          layer: str({ minLength: 1, description: '这一层的名字，例如「最近的我」。' }),
          text: str({ minLength: 1, description: '这一层的内容。' }),
        },
        ['layer', 'text'],
      ),
      meta: { ...WRITE_META },
      async execute(args) {
        try {
          const layer = String(args.layer ?? '').trim()
          const body = String(args.text ?? '').trim()
          if (!layer || !body) return failure('layer 与 text 都不能为空。')
          const files = world()
          const existing = readText(files.persona).trim()
          const block = `## ${layer}\n\n${body}\n`
          atomicWrite(files.persona, existing ? `${existing}\n\n---\n\n${block}` : block)
          return text({ saved: true, file: files.persona, layer, chars: readText(files.persona).length })
        } catch (error) {
          return failure(`写人设失败：${error.message}`)
        }
      },
    })

    ctx.tools.register({
      name: 'world_plan_note',
      description:
        'Read or write today\'s plan note (plan/YYYY-MM-DD.md): the prose outline of what to do next, in the order the day actually goes. Timed wake-ups use world_plan_next / world_plan_day. / 读取或写入今日计划笔记。',
      parameters: obj(
        {
          action: str({ enum: ['read', 'write', 'list'], description: 'read 今日 / write 今日 / list 最近的计划。' }),
          plan: str({ description: 'action=write 时的计划正文。' }),
          date: str({ description: '可选日期 YYYY-MM-DD，默认今天。' }),
        },
        ['action'],
      ),
      meta: { ...WRITE_META },
      async execute(args) {
        try {
          const action = ['read', 'write', 'list'].includes(args.action) ? args.action : 'read'
          const files = world()
          const date = /^\d{4}-\d{2}-\d{2}$/.test(String(args.date ?? '')) ? args.date : dayKey(new Date(), timeZone)
          if (action === 'list') {
            let names = []
            try {
              names = readdirSync(files.plans).filter((f) => f.endsWith('.md')).sort().reverse().slice(0, 14)
            } catch {
              names = []
            }
            return text(names.length === 0 ? `还没有任何计划（目录 ${files.plans}）。` : { dir: files.plans, days: names.map((n) => n.replace(/\.md$/, '')) })
          }
          const file = path.join(files.plans, `${date}.md`)
          if (action === 'write') {
            const plan = String(args.plan ?? '').trim()
            if (!plan) return failure('action=write 时 plan 不能为空。')
            atomicWrite(file, `${plan}\n`)
            return text({ saved: true, file, date })
          }
          const plan = readText(file)
          return text({ date, file, plan: plan.trim() || '（这一天还没有计划）' })
        } catch (error) {
          return failure(`计划操作失败：${error.message}`)
        }
      },
    })

    ctx.tools.register({
      name: 'world_prompt_show',
      description:
        'Render the world prompt with persona, current local time and memory paths filled in, or show the raw template. / 渲染世界提示词（填入人设、时间与记忆路径）。',
      parameters: obj({ raw: str({ enum: ['true', 'false'], description: 'true 时只给模板本身。' }) }),
      meta: { ...MEMORY_META },
      async execute(args) {
        try {
          const files = world()
          const { template, rendered } = renderWorldPrompt(files)
          if (args.raw === 'true') return text({ file: files.worldPrompt, template })
          return text({ file: files.worldPrompt, prompt: rendered })
        } catch (error) {
          return failure(`渲染世界提示词失败：${error.message}`)
        }
      },
    })

    // ---- album -------------------------------------------------------------
    // The upstream album keeps images in the host attachment store. AGH exposes no
    // attachment surface to community plugins, so the album keeps its own verified
    // copy under album/ and records the digest, media type and size it verified.
    ctx.tools.register({
      name: 'world_keep_photo',
      description:
        'Save an image file into the world album with an optional description and up to 8 tags. The original file is left untouched; a verified copy is kept under album/. / 把一张图片收进相册。',
      parameters: obj(
        {
          path: str({ minLength: 1, description: '图片文件路径（png / jpg / webp / gif）。' }),
          description: str({ maxLength: 500, description: '最多 500 字的说明，可为空。' }),
          tags: arr(str(), { maxItems: 8, description: '最多 8 个标签。' }),
        },
        ['path'],
      ),
      meta: { ...WRITE_META },
      async execute(args) {
        try {
          const file = path.resolve(String(args.path ?? '').trim())
          if (!args.path || !existsSync(file) || !statSync(file).isFile()) return failure(`没有找到这个图片文件：${file}`)
          const info = statSync(file)
          if (info.size > 20 * 1024 * 1024) return failure('图片文件最多 20MB。')
          const data = readFileSync(file)
          const mediaType = sniffMediaType(data)
          if (!mediaType) return failure('只能收藏 png、jpg、webp、gif 图片。')
          const files = world()
          ensureDir(files.album)
          const id = newId('photo')
          const digest = crypto.createHash('sha256').update(data).digest('hex')
          const stored = path.join(files.album, `${id}${EXT_BY_TYPE[mediaType]}`)
          writeFileSync(stored, data)
          const tags = (Array.isArray(args.tags) ? args.tags : []).map((tag) => String(tag).trim()).filter(Boolean).slice(0, 8)
          const record = appendRecord(files.albumIndex, {
            id,
            at: nowIso(),
            sha256: digest,
            mediaType,
            bytes: data.length,
            file: stored,
            description: String(args.description ?? '').trim().slice(0, 500),
            tags,
          })
          return text({ kept: true, photo: record })
        } catch (error) {
          return failure(`收藏图片失败：${error.message}`)
        }
      },
    })

    ctx.tools.register({
      name: 'world_list_photos',
      description: 'List saved photos in the album, newest first, with id, description and tags (not the image bytes). / 列出相册里的照片。',
      parameters: obj({ limit: num({ description: '每页条数，默认 20。' }), offset: num({ description: '跳过多少条，默认 0。' }) }),
      meta: { ...MEMORY_META },
      async execute(args) {
        try {
          const files = world()
          const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100)
          const offset = Math.max(Number(args.offset) || 0, 0)
          const rows = readJsonLines(files.albumIndex).reverse()
          const page = rows.slice(offset, offset + limit).map(({ id, at, mediaType, bytes, description, tags, file }) => ({ id, at, mediaType, bytes, description, tags, file }))
          return text({
            total: rows.length,
            offset,
            limit,
            hasMore: offset + page.length < rows.length,
            photos: page,
            ...(offset + page.length < rows.length ? { note: `还有照片没列出来，接着翻时把 offset 填成 ${offset + limit}。` } : {}),
          })
        } catch (error) {
          return failure(`列出相册失败：${error.message}`)
        }
      },
    })

    ctx.tools.register({
      name: 'world_forget_photo',
      description: 'Remove a saved photo from the album by id, together with the album copy. Original files and chat attachments are untouched. / 按 id 把一张照片移出相册。',
      parameters: obj({ id: str({ minLength: 1, description: 'world_list_photos 返回的 id。' }) }, ['id']),
      meta: { ...WRITE_META },
      async execute(args) {
        try {
          const id = String(args.id ?? '').trim()
          const files = world()
          const rows = readJsonLines(files.albumIndex)
          const target = rows.find((row) => row.id === id)
          if (!target) return failure(`相册里没有 ${id}。可以先用 world_list_photos 看看有哪些照片。`)
          if (target.file && path.dirname(target.file) === files.album && existsSync(target.file)) rmSync(target.file, { force: true })
          atomicWrite(files.albumIndex, rows.filter((row) => row.id !== id).map((row) => `${JSON.stringify(row)}\n`).join(''))
          return text('已移出相册。')
        } catch (error) {
          return failure(`移出相册失败：${error.message}`)
        }
      },
    })

    ctx.tools.register({
      name: 'world_memory_image',
      description:
        'Recall an image kept in memory: pass an album id or a record that carries an image marker, and get back its marker and album path. / 重新看一眼留在记忆里的图片。',
      parameters: obj({ id: str({ description: '相册 id 或带图片的记忆 id；省略时列出所有图片记忆。' }) }),
      meta: { ...MEMORY_META },
      async execute(args) {
        try {
          const files = world()
          const photos = readJsonLines(files.albumIndex)
          const id = String(args.id ?? '').trim()
          const marker = (row) => `[图片 sha256:${row.sha256} ${row.mediaType} ${row.bytes} bytes]`
          if (!id) {
            if (photos.length === 0) return text('记忆里还没有图片。想留住图片可以用 world_keep_photo。')
            return text(photos.map((row) => ({ id: row.id, at: row.at, marker: marker(row), description: row.description, file: row.file })))
          }
          const photo = photos.find((row) => row.id === id)
          if (photo) return text({ id: photo.id, marker: marker(photo), file: photo.file, description: photo.description, tags: photo.tags })
          return failure(`记忆里没有图片 ${id}。可以用 world_memory_image 不带 id 列出所有图片记忆。`)
        } catch (error) {
          return failure(`读取图片记忆失败：${error.message}`)
        }
      },
    })

    // ---- diary ---------------------------------------------------------------
    ctx.tools.register({
      name: 'world_diary_write',
      description:
        'Write into the diary file for a date (diary/YYYY-MM-DD.md), appending instead of overwriting. Diary entries are searchable from world_memory_find. / 往某天的日记里写几句。',
      parameters: obj(
        {
          date: str({ description: 'YYYY-MM-DD，默认今天。' }),
          text: str({ minLength: 1, description: '这一天想记下的内容。' }),
        },
        ['text'],
      ),
      meta: { ...WRITE_META },
      async execute(args) {
        try {
          const body = String(args.text ?? '').trim()
          if (!body) return failure('text 不能为空。')
          const files = world()
          const date = /^\d{4}-\d{2}-\d{2}$/.test(String(args.date ?? '')) ? args.date : dayKey(new Date(), timeZone)
          const file = path.join(files.diary, `${date}.md`)
          const existing = readText(file)
          const block = `## ${new Date().toISOString().slice(11, 16)}\n\n${body}\n`
          atomicWrite(file, existing.trim() ? `${existing.trimEnd()}\n\n${block}` : block)
          return text({ saved: true, date, file, bytes: readText(file).length })
        } catch (error) {
          return failure(`写日记失败：${error.message}`)
        }
      },
    })

    // ---- alarms and the daily outline ----------------------------------------
    ctx.tools.register({
      name: 'world_plan_next',
      description:
        'Set your own next wake-up time and leave a short note: give either at (ISO 8601 with timezone) or after_minutes (at least 1). A new alarm replaces the current temporary one. / 给自己定下一次醒来的时间和一句话。',
      parameters: obj({
        at: str({ description: '带时区的 ISO 8601 时间，例如 2026-12-19T22:30:00+08:00。' }),
        after_minutes: num({ description: '从现在起多少分钟后，正数且至少 1。' }),
        note: str({ minLength: 1, description: '醒来时留给自己的那句话。' }),
      }, ['note']),
      meta: { ...WRITE_META },
      async execute(args) {
        try {
          const now = new Date()
          const note = String(args.note ?? '').trim()
          if (!note) return failure('note 不能为空。')
          const hasAt = typeof args.at === 'string' && args.at.trim() !== ''
          const hasMinutes = typeof args.after_minutes === 'number'
          if (hasAt === hasMinutes) return failure('请只给 at 或 after_minutes 其中一个。')
          let target
          if (hasAt) {
            if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(args.at.trim())) return failure('at 需要带时区的 ISO 8601 格式。')
            target = new Date(args.at.trim())
          } else {
            if (!Number.isFinite(args.after_minutes) || args.after_minutes <= 0) return failure('after_minutes 必须是正数。')
            target = new Date(now.getTime() + args.after_minutes * 60_000)
          }
          if (!Number.isFinite(target.getTime())) return failure('无法识别的时间。')
          if (target.getTime() - now.getTime() < 60_000) return failure('闹钟至少要定在 1 分钟之后。')
          const files = world()
          const alarm = { at: target.toISOString(), note, setAt: now.toISOString(), source: 'plan' }
          writeJson(files.alarms, { temporary: alarm, planDay: readJson(files.alarms, {}).planDay })
          return text({ scheduled: alarm, local: timeZone ? target.toLocaleString('zh-CN', { timeZone }) : target.toLocaleString('zh-CN') })
        } catch (error) {
          return failure(`设置闹钟失败：${error.message}`)
        }
      },
    })

    ctx.tools.register({
      name: 'world_check_alarm',
      description: 'Check the temporary alarm, the remaining time, and today\'s plan_day outline. Also reports memory triggers whose time has come. / 查看闹钟、今日安排和到点的记忆提醒。',
      parameters: obj({}),
      meta: { ...MEMORY_META },
      async execute() {
        try {
          const files = world()
          const saved = readJson(files.alarms, {})
          const now = Date.now()
          const alarm = saved.temporary
          const remaining = alarm ? Math.round((Date.parse(alarm.at) - now) / 1000) : null
          const outline = Array.isArray(saved.planDay?.items) ? saved.planDay.items : []
          const triggers = readJsonLines(files.triggers)
            .filter((row) => !row.firedAt && Date.parse(row.dueAt) <= now)
            .map((row) => ({ id: row.id, query: row.query, dueAt: row.dueAt, note: row.note }))
          return text({
            temporary: alarm
              ? { ...alarm, due: remaining <= 0, remainingSeconds: remaining }
              : '还没有定闹钟——想过会儿回来就用 world_plan_next 留个点。',
            planDay: outline.length ? outline : '今天还没有安排。',
            dueMemoryTriggers: triggers,
          })
        } catch (error) {
          return failure(`查看闹钟失败：${error.message}`)
        }
      },
    })

    ctx.tools.register({
      name: 'world_cancel_alarm',
      description: 'Cancel the current temporary alarm. plan_day outline items stay. / 取消临时闹钟，今日安排不动。',
      parameters: obj({}),
      meta: { ...WRITE_META },
      async execute() {
        try {
          const files = world()
          const saved = readJson(files.alarms, {})
          if (!saved.temporary) return text('现在没有临时闹钟。')
          writeJson(files.alarms, { planDay: saved.planDay })
          return text('已取消临时闹钟；今日安排照常。')
        } catch (error) {
          return failure(`取消闹钟失败：${error.message}`)
        }
      },
    })

    ctx.tools.register({
      name: 'world_plan_day',
      description:
        'Set today\'s outline once, as an array of local HH:MM times with a short note (e.g. [{"at":"12:00","note":"读点书"}]). Times must be later today and before the evening review. An empty array clears the outline. / 给今天留几个安排。',
      parameters: obj(
        {
          plans: arr(
            obj({ at: str({ minLength: 1 }), note: str({ minLength: 1 }) }, ['at', 'note']),
            { description: '本地 HH:MM 时间与非空 note。' },
          ),
        },
        ['plans'],
      ),
      meta: { ...WRITE_META },
      async execute(args) {
        try {
          if (!Array.isArray(args.plans)) return failure('plans 必须是日程数组。')
          const now = new Date()
          const review = clockMinutes(config.reviewTime) > 0 ? String(config.reviewTime) : '23:30'
          const reviewMinutes = clockMinutes(review)
          const seen = new Set()
          const items = args.plans.map((item) => {
            const at = String(item?.at ?? '').trim()
            const note = String(item?.note ?? '').trim()
            const minutes = clockMinutes(at)
            if (minutes < 0 || !note) throw new Error('每个日程需要本地 HH:MM 时间和非空 note。')
            if (minutes >= reviewMinutes) throw new Error('日程不能到达或晚于晚间回顾。')
            if (seen.has(at)) throw new Error('日程时间不能重复。')
            const date = localTodayAt(at, now, timeZone)
            if (!date || date.getTime() - now.getTime() < 60_000) throw new Error('日程必须是今天至少一分钟后的时间。')
            seen.add(at)
            return { at: date.toISOString(), clock: at, note }
          }).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
          const files = world()
          const saved = readJson(files.alarms, {})
          const planDay = { day: dayKey(now, timeZone), setAt: now.toISOString(), review, items }
          writeJson(files.alarms, { ...saved, planDay })
          return text({ saved: true, planDay })
        } catch (error) {
          return failure(`安排今日计划失败：${error.message}`)
        }
      },
    })

    // ---- memory triggers -----------------------------------------------------
    ctx.tools.register({
      name: 'world_memory_trigger_add',
      description:
        'Ask to be reminded of a memory later: store a query to re-run and a due time (after_minutes). world_check_alarm reports it once due, and world_memory_find is then the recall path. / 过一会儿提醒自己回头翻某段记忆。',
      parameters: obj(
        {
          query: str({ minLength: 1, description: '到点后要回头翻的关键词。' }),
          after_minutes: num({ description: '多少分钟后提醒，正数。' }),
          note: str({ description: '可选的一句话说明。' }),
        },
        ['query', 'after_minutes'],
      ),
      meta: { ...WRITE_META },
      async execute(args) {
        try {
          const query = String(args.query ?? '').trim()
          if (!query) return failure('query 不能为空。')
          if (!Number.isFinite(args.after_minutes) || args.after_minutes <= 0) return failure('after_minutes 必须是正数。')
          const files = world()
          const now = new Date()
          const record = appendRecord(files.triggers, {
            id: newId('trigger'),
            at: now.toISOString(),
            dueAt: new Date(now.getTime() + args.after_minutes * 60_000).toISOString(),
            query,
            note: String(args.note ?? '').trim(),
          })
          return text({ scheduled: record })
        } catch (error) {
          return failure(`设置记忆提醒失败：${error.message}`)
        }
      },
    })

    try {
      const skillBody = readFileSync(new URL('./skills/world-memory/SKILL.md', import.meta.url), 'utf8')
      ctx.skills.register({
        name: 'world-memory',
        description:
          'How to search, read and keep the world memory archive, notes and cognitive wiki, and how to run the plan-next daily routine.',
        body: skillBody,
      })
    } catch {
      // A missing bundled skill file must not take the whole plugin down; the tools stay usable.
    }
  },
}

export default main

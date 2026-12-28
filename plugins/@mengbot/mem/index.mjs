// 记忆核心（Memory Eternal）· AGH 社区插件版本
//
// 上游是面向宿主自带设置页 / Web 面板的本地记忆插件：知识卡写进 Markdown
// Vault，另有 SQLite 索引、自动沉淀钩子与知识图谱页面。这里保留模型真正
// 用得上的那一层，并让本地 Markdown 文件继续作为唯一真源：
//
//   · memory_vault_recall  检索本机知识卡（中文 bigram + BM25，零模型调用）
//   · memory_vault_write   新建一张知识卡，状态固定 pending（审核红线）
//   · memory_vault_review  列出 / 批准 / 驳回待审卡
//   · memory_vault_stats   库规模、类型分布、最近更新
//   · memory_vault_note    会话级草稿纸（不进知识库、不参与召回）
//
// 存储位置：$AGH_MEMORY_VAULT，未设置时为 $AGH_HOME/memory-vault。
// 不联网、不依赖外部服务；目录只读或参数非法时返回可读原因，不抛裸异常。

import { promises as fsp, readFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomBytes, createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

// ---- TypeBox 兼容的 schema 辅助（与宿主内置示例同一套 Kind 标记）----------
const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const str = (maxLength = 4096) => ({ [Kind]: 'String', type: 'string', minLength: 1, maxLength })
const num = (minimum, maximum) => ({ [Kind]: 'Number', type: 'number', minimum, maximum })
const bool = () => ({ [Kind]: 'Boolean', type: 'boolean' })
const opt = (schema) => ({ ...schema, [Optional]: 'Optional' })
const obj = (properties) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required: Object.keys(properties).filter((key) => !properties[key][Optional]),
})

// ---- 路径与存储 ----------------------------------------------------------
const KIND_ROOTS = {
  core: '09-Core',
  project: '02-Projects',
  knowledge: '03-Knowledge',
  content: '04-Content',
  prompt: '05-Prompts',
  business: '06-Business',
  tool: '07-Tools',
  mistake: '08-Mistakes',
  skill: '10-Skills',
  idea: '11-Ideas',
}
const KIND_LIST = Object.keys(KIND_ROOTS)
const STATUS_LIST = ['pending', 'approved', 'rejected']
const MAX_CARDS_SCANNED = 3000
const MAX_CARD_BYTES = 512 * 1024

function aghHome() {
  const explicit = String(process.env.AGH_HOME || '').trim()
  return explicit ? path.resolve(explicit) : path.join(os.homedir(), '.agh')
}

/** 知识库根：可用 AGH_MEMORY_VAULT 指向别的盘 / 别的同步目录。 */
function vaultRoot() {
  const explicit = String(process.env.AGH_MEMORY_VAULT || '').trim()
  return explicit ? path.resolve(explicit) : path.join(aghHome(), 'memory-vault')
}

/** 会话草稿目录：与知识库分开，避免被当成知识卡扫进召回。 */
function workingRoot() {
  return path.join(aghHome(), 'memory.working')
}

function nowIso() {
  return new Date().toISOString()
}

function byteLen(text) {
  return Buffer.byteLength(String(text || ''), 'utf8')
}

/** 文件名 slug：保留汉字与字母数字，其余折成连字符。 */
function safeSlug(title) {
  const slug = String(title || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '')
  return slug || 'card'
}

/** 只接受知识库内的相对路径，挡掉绝对路径与 .. 穿越。 */
function safeRelative(raw) {
  const value = String(raw || '').trim().replace(/\\/g, '/')
  if (!value || value.startsWith('/') || /^[a-zA-Z]:/.test(value)) return null
  const parts = value.split('/').filter((p) => p && p !== '.')
  if (!parts.length || parts.some((p) => p === '..' || p.startsWith('.'))) return null
  return parts.join('/')
}

async function writeFileAtomic(file, text) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  await fsp.writeFile(tmp, text, 'utf8')
  await fsp.rename(tmp, file)
}

// ---- 知识卡读写 ----------------------------------------------------------
const FRONT_KEYS = new Set(['title', 'kind', 'created', 'updated', 'status', 'source', 'visibility'])

function parseCard(text) {
  const meta = {
    title: '',
    kind: 'knowledge',
    tags: [],
    created: '',
    updated: '',
    status: 'pending',
    source: '',
    visibility: '',
  }
  let body = String(text || '')
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(body)
  if (match) {
    body = body.slice(match[0].length)
    for (const line of match[1].split(/\r?\n/)) {
      const idx = line.indexOf(':')
      if (idx <= 0) continue
      const key = line.slice(0, idx).trim()
      const value = line.slice(idx + 1).trim()
      if (key === 'tags') {
        meta.tags = value
          .replace(/^\[/, '')
          .replace(/\]$/, '')
          .split(',')
          .map((t) => t.trim().replace(/^['"]|['"]$/g, ''))
          .filter(Boolean)
        continue
      }
      if (FRONT_KEYS.has(key)) meta[key] = value.replace(/^['"]|['"]$/g, '')
    }
  }
  if (!STATUS_LIST.includes(meta.status)) meta.status = 'pending'
  if (!KIND_LIST.includes(meta.kind)) meta.kind = 'knowledge'
  body = body.trim()
  if (!meta.title) {
    const heading = /^#\s+(.+)$/m.exec(body)
    meta.title = heading ? heading[1].trim() : body.split(/\r?\n/)[0].slice(0, 60)
  }
  // 正文里的首个一级标题就是卡片标题：显示时去掉，避免标题重复出现。
  body = body.replace(/^#\s+.+\r?\n+/, '').trim()
  meta.summary = body.slice(0, 200)
  return { meta, body, raw: String(text || '') }
}

function frontValue(value) {
  const text = String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').trim()
  return /[:#"']/.test(text) ? JSON.stringify(text) : text
}

function renderCard({ title, kind, tags, body, created, updated, status, source, visibility }) {
  const lines = [
    '---',
    'formatVersion: 1',
    `kind: ${KIND_LIST.includes(kind) ? kind : 'knowledge'}`,
    `title: ${frontValue(title)}`,
    `tags: [${tags.map((t) => frontValue(t)).join(', ')}]`,
    `created: ${created}`,
    `updated: ${updated}`,
    `status: ${status}`,
    `visibility: ${visibility}`,
  ]
  if (source) lines.push(`source: ${frontValue(source)}`)
  lines.push('---', '', `# ${title}`, '', body.trim(), '')
  return lines.join('\n')
}

// ---- 扫描：知识库里的全部 .md 卡 ----------------------------------------
async function walkMarkdown(dir, depth = 0, out = []) {
  if (depth > 6 || out.length >= MAX_CARDS_SCANNED) return out
  let entries
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (out.length >= MAX_CARDS_SCANNED) break
    if (entry.name.startsWith('.')) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) await walkMarkdown(full, depth + 1, out)
    else if (entry.isFile() && /\.md$/i.test(entry.name)) out.push(full)
  }
  return out
}

let scanCache = { at: 0, root: '', cards: [] }

export function __resetCache() {
  scanCache = { at: 0, root: '', cards: [] }
}

async function loadCards(root = vaultRoot()) {
  if (scanCache.root === root && Date.now() - scanCache.at < 5000) return scanCache.cards
  const files = await walkMarkdown(root)
  const cards = []
  for (const full of files) {
    try {
      const stat = await fsp.stat(full)
      if (!stat.isFile() || stat.size > MAX_CARD_BYTES) continue
      const text = await fsp.readFile(full, 'utf8')
      const parsed = parseCard(text)
      const rel = path.relative(root, full).replace(/\\/g, '/')
      const tokens = tokenize(`${parsed.meta.title} ${parsed.meta.tags.join(' ')} ${parsed.body}`)
      cards.push({
        ...parsed,
        rel,
        full,
        mtime: stat.mtime.toISOString(),
        tokenSet: new Set(tokens),
        bodyTokens: tokens,
        titleTokens: tokenize(`${parsed.meta.title} ${parsed.meta.tags.join(' ')}`),
      })
    } catch {
      // 单张卡读不了不该让整次召回失败：跳过，其余照常。
    }
  }
  scanCache = { at: Date.now(), root, cards }
  return cards
}

// ---- 分词与检索：中文 bigram + 英文词，BM25 排序 ------------------------
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/

function tokenize(text) {
  const source = String(text || '').toLowerCase()
  const out = []
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    if (CJK_RE.test(ch)) {
      let j = i
      while (j < source.length && CJK_RE.test(source[j])) j++
      const run = source.slice(i, j)
      if (run.length === 1) out.push(run)
      else for (let k = 0; k < run.length - 1; k++) out.push(run.slice(k, k + 2))
      i = j
    } else if (/[0-9a-z\u00c0-\u024f]/i.test(ch)) {
      let j = i
      while (j < source.length && /[0-9a-z\u00c0-\u024f]/i.test(source[j])) j++
      const word = source.slice(i, j)
      if (word.length >= 2) out.push(word)
      i = j
    } else {
      i++
    }
  }
  return [...new Set(out)]
}

// 中文功能词只在查询侧剥离：写入原文必须保持完整可检索。
const STOP_PHRASES = [
  '怎么样', '什么样', '怎么', '什么', '如何', '为何', '为什么', '哪个', '哪些', '哪里', '哪种',
  '是不是', '有没有', '能不能', '可不可以', '可以', '我们', '你们', '他们', '咱们', '这个',
  '那个', '这些', '那些', '这种', '那种', '一下', '一些', '一点', '应该', '需要', '请问',
  '帮我', '帮忙', '关于', '以及', '还有', '就是', '现在', '之前', '上次', '下次', '东西',
  '问题', '内容', '情况', '时候', '之后', '然后', '因为', '所以', '但是', '如果', '这样',
  '那样', '多少', '怎样', '最终', '到底', '究竟', '具体', '相关', '一般', '通常', '主要',
  '其实', '目前', '当时', '后来', '已经', '还是', '只是', '不过', '而且', '或者', '否则',
  '因此', '由于',
]
const STOP_RE = new RegExp(`(${STOP_PHRASES.join('|')})`, 'g')

function queryTokens(query) {
  const cleaned = String(query || '').replace(STOP_RE, ' ')
  const tokens = tokenize(cleaned)
  return tokens.length ? tokens : tokenize(query)
}

function termFrequency(tokens) {
  const freq = new Map()
  for (const token of tokens) freq.set(token, (freq.get(token) || 0) + 1)
  return freq
}

function rankCards(cards, tokens, rawQuery) {
  const total = cards.length || 1
  const df = new Map()
  for (const card of cards) {
    for (const token of card.tokenSet) df.set(token, (df.get(token) || 0) + 1)
  }
  const avgLen =
    cards.reduce((sum, card) => sum + card.bodyTokens.length, 0) / total || 1
  const raw = String(rawQuery || '').trim().toLowerCase()

  const scored = []
  for (const card of cards) {
    const bodyTf = termFrequency(card.bodyTokens)
    const titleTf = termFrequency(card.titleTokens)
    let score = 0
    for (const token of tokens) {
      const seen = df.get(token) || 0
      if (!seen) continue
      const idf = Math.log(1 + (total - seen + 0.5) / (seen + 0.5))
      const tf = bodyTf.get(token) || 0
      const norm = tf + 1.5 * (0.25 + 0.75 * (card.bodyTokens.length / avgLen))
      score += idf * ((tf * 2.5) / norm + (titleTf.get(token) || 0) * 2.4)
    }
    if (score <= 0) continue
    if (raw && `${card.meta.title} ${card.body}`.toLowerCase().includes(raw)) score *= 1.35
    scored.push({ card, score })
  }
  scored.sort((a, b) => b.score - a.score || a.card.rel.localeCompare(b.card.rel))
  return scored
}

/** 字符 bigram 集合：用于写卡前的近似重复检查（与上游词法去重同一思路）。 */
function gramSet(text) {
  const normalized = String(text || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
  const grams = new Set()
  for (let i = 0; i < normalized.length - 1; i++) grams.add(normalized.slice(i, i + 2))
  if (normalized.length === 1) grams.add(normalized)
  return grams
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0
  let shared = 0
  for (const gram of a) if (b.has(gram)) shared++
  return shared / (a.size + b.size - shared)
}

function nearestDuplicate(cards, body, threshold = 0.62) {
  const target = gramSet(body)
  let best = { score: 0, card: null }
  for (const card of cards) {
    const score = jaccard(target, gramSet(card.body))
    if (score > best.score) best = { score, card }
  }
  return best.score >= threshold ? best : null
}

// ---- 工具结果 ------------------------------------------------------------
function textResult(text) {
  return { content: [{ type: 'text', text }] }
}

function errorResult(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

function asText(error) {
  return error instanceof Error ? error.message : String(error)
}

function statusLabel(status) {
  if (status === 'approved') return '已批准'
  if (status === 'rejected') return '已驳回'
  return '待审核'
}

function clipBody(body, max = 800) {
  const text = String(body || '').trim()
  return text.length > max ? `${text.slice(0, max)}\n…（正文已截断，完整内容见卡片文件）` : text
}

// ---- memory_vault_recall -------------------------------------------------------
async function recallReport(args = {}) {
  const query = String(args.query ?? '').trim()
  if (!query) {
    return errorResult(
      'memory_vault_recall 需要 query：请给出要检索的关键词或一句话描述，例如「数据库选型」「用户偏好」「上次的迁移方案」。',
    )
  }
  const root = vaultRoot()
  const all = await loadCards(root)
  const limit = Math.min(Math.max(Number(args.limit) || 5, 1), 20)
  const scope = String(args.scope || '').trim()

  let pool = all
  if (scope && scope.toLowerCase() !== 'all') {
    const rel = safeRelative(scope)
    if (!rel) {
      return errorResult(
        `scope 只接受知识库内的相对目录（例如 02-Projects）或 all；收到「${scope}」。绝对路径与 .. 穿越会被拒绝。`,
      )
    }
    const prefix = rel.toLowerCase()
    pool = all.filter((card) => {
      const target = card.rel.toLowerCase()
      return target === prefix || target.startsWith(`${prefix}/`)
    })
    if (!pool.length) {
      return textResult(
        `记忆召回：知识库 ${root} 下没有位于「${rel}」的卡片。\n下一步：去掉 scope 或改用 scope=all；用 memory_vault_stats 先看库里有哪些类型。`,
      )
    }
  }

  if (!all.length) {
    return textResult(
      [
        `记忆召回：查询「${query}」没有命中，因为知识库当前是空的（${root}）。`,
        '下一步：值得长期复用的结论用 memory_vault_write 写成待审卡；临时进度用 memory_vault_note 记在会话草稿里。',
        '如果这次对话之前确实存过内容，确认 AGH_MEMORY_VAULT 是否指向了另一个目录。',
      ].join('\n'),
    )
  }

  const ranked = rankCards(pool, queryTokens(query), query).slice(0, limit)
  if (!ranked.length) {
    const approved = all.filter((card) => card.meta.status === 'approved').length
    const pending = all.filter((card) => card.meta.status === 'pending').length
    return textResult(
      [
        `记忆召回：查询「${query}」在 ${all.length} 张卡（已批准 ${approved} / 待审核 ${pending}）里没有命中。`,
        '下一步：换用卡片里的原词再试（中文用两个字以上的片段更稳），或用 scope 限定到某个主题目录；memory_vault_stats 能看到类型分布。',
        '检索只匹配已有内容，不要据此编造没有记录的事实。',
      ].join('\n'),
    )
  }

  const lines = [
    `记忆召回：查询「${query}」命中 ${ranked.length} / ${pool.length} 张卡（库 ${root}）`,
  ]
  ranked.forEach(({ card, score }, index) => {
    lines.push('')
    lines.push(
      `${index + 1}. [${card.meta.kind} · ${statusLabel(card.meta.status)}] ${card.meta.title}`,
    )
    const meta = [`相关度 ${score.toFixed(2)}`, `卡 ${card.rel}`]
    if (card.meta.updated) meta.push(`更新 ${card.meta.updated}`)
    if (card.meta.tags.length) meta.push(`标签 ${card.meta.tags.join(', ')}`)
    lines.push(`   ${meta.join(' · ')}`)
    if (card.meta.summary) lines.push(`   ${card.meta.summary}`)
    if (args.includeBody === true) lines.push('', clipBody(card.body))
    if (card.meta.status === 'pending') lines.push('   （待审核：内容尚未定稿，引用前先确认或走 memory_vault_review 批准）')
  })
  return textResult(lines.join('\n'))
}

// ---- memory_vault_write --------------------------------------------------------
function parseTags(raw) {
  if (Array.isArray(raw)) {
    return raw.map((tag) => String(tag).trim()).filter(Boolean).slice(0, 12)
  }
  return String(raw || '')
    .split(/[,，;；]/)
    .map((tag) => tag.trim())
    .filter(Boolean)
    .slice(0, 12)
}

function defaultVisibility(kind) {
  return kind === 'project' || kind === 'core' || kind === 'knowledge' ? 'private' : 'public'
}

async function writeReport(args = {}) {
  const title = String(args.title ?? '').trim()
  if (!title) {
    return errorResult('memory_vault_write 需要 title：用一句话概括这张卡要记住什么，例如「SQLite 比 Postgres 更适合本机索引」。')
  }
  const body = String(args.body ?? '').trim()
  if (!body) {
    return errorResult('memory_vault_write 需要 body：写结论本身、原因和适用范围，不要只写标题或整段原始对话。')
  }
  const kind = String(args.kind || 'knowledge').trim()
  if (!KIND_LIST.includes(kind)) {
    return errorResult(`kind 必须是以下之一：${KIND_LIST.join(' / ')}；收到「${kind}」。`)
  }
  const root = vaultRoot()
  const cards = await loadCards(root)
  const duplicate = nearestDuplicate(cards, body)
  if (duplicate) {
    return textResult(
      [
        `没有新建卡片：这张卡与已有卡「${duplicate.card.meta.title}」高度相似（相似度 ${duplicate.score.toFixed(2)}，阈值 0.62）。`,
        `已有卡：${duplicate.card.rel}（${statusLabel(duplicate.card.meta.status)}）`,
        '需要补充时请改那张卡（编辑对应 .md 文件后重新召回），避免同一结论散成多张卡。',
      ].join('\n'),
    )
  }

  const now = nowIso()
  const tags = parseTags(args.tags)
  const visibility = args.visibility === 'public' || args.visibility === 'private'
    ? args.visibility
    : defaultVisibility(kind)
  const dir = KIND_ROOTS[kind]
  const slug = safeSlug(title)
  let rel = `${dir}/${slug}.md`
  let index = 2
  while (cards.some((card) => card.rel === rel)) {
    rel = `${dir}/${slug}-${index}.md`
    index++
  }
  const record = {
    title,
    kind,
    tags,
    body,
    created: now,
    updated: now,
    status: 'pending',
    source: String(args.source || 'agh-memory_vault_write').trim() || 'agh-memory_vault_write',
    visibility,
  }
  try {
    await writeFileAtomic(path.join(root, rel), renderCard(record))
  } catch (error) {
    return errorResult(
      `写卡失败：${asErrorText(error)}\n库目录：${root}\n下一步：确认该目录存在且当前用户可写（或用 AGH_MEMORY_VAULT 指向可写目录）后重试。`,
    )
  }
  scanCache.at = 0
  return textResult(
    [
      `已写入待审卡：${rel}`,
      `标题：${title}`,
      `类型：${kind} · 可见性：${visibility} · 状态：待审核（pending）`,
      '',
      '按审核红线，新卡不会直接当作已定稿知识：需要立刻参与召回时先跑',
      `  memory_vault_review action=approve path=${rel}`,
      '或由人直接编辑这张 .md 的 status 字段。拒绝用 action=reject。',
    ].join('\n'),
  )
}

function asErrorText(error) {
  const message = asText(error)
  if (/EACCES|EPERM|EROFS/i.test(message)) return `没有写入权限（${message}）`
  if (/ENOSPC/i.test(message)) return `磁盘空间不足（${message}）`
  return message
}

// ---- memory_vault_review -------------------------------------------------------
function setFrontField(raw, key, value) {
  const match = /^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---\r?\n?)/.exec(String(raw || ''))
  if (!match) return null
  const lines = match[2].split(/\r?\n/)
  const target = lines.findIndex((line) => line.trim().toLowerCase().startsWith(`${key}:`))
  const next = `${key}: ${value}`
  if (target >= 0) lines[target] = next
  else lines.push(next)
  return match[1] + lines.join('\n') + match[3] + String(raw || '').slice(match[0].length)
}

async function reviewReport(args = {}) {
  const action = String(args.action || 'list').trim().toLowerCase()
  const root = vaultRoot()
  const cards = await loadCards(root)

  if (action === 'list') {
    const pending = cards.filter((card) => card.meta.status === 'pending')
    if (!pending.length) {
      return textResult(
        `审核中心：${root} 下没有待审卡（共 ${cards.length} 张卡，其中已批准 ${cards.filter((c) => c.meta.status === 'approved').length} 张）。`,
      )
    }
    const lines = [`审核中心：${pending.length} 张待审卡（库 ${root}）`]
    pending.slice(0, 50).forEach((card, index) => {
      lines.push(
        `${index + 1}. [${card.meta.kind}] ${card.meta.title} — ${card.rel}（创建 ${card.meta.created || card.mtime}）`,
      )
    })
    if (pending.length > 50) lines.push(`…其余 ${pending.length - 50} 张请在知识库目录里直接查看。`)
    lines.push('', '批准：memory_vault_review action=approve path=<上面的卡路径>；驳回：action=reject。')
    return textResult(lines.join('\n'))
  }

  if (action !== 'approve' && action !== 'reject') {
    return errorResult('action 必须是 list / approve / reject。')
  }
  const rel = safeRelative(args.path)
  if (!rel) {
    return errorResult('approve / reject 需要 path：知识库内的相对路径，例如 02-Projects/sqlite-index.md（不接受绝对路径与 ..）。')
  }
  const card = cards.find((item) => item.rel === rel)
  if (!card) {
    const near = cards
      .filter((item) => item.rel.toLowerCase().includes(rel.toLowerCase()))
      .slice(0, 5)
      .map((item) => item.rel)
    return errorResult(
      `找不到卡「${rel}」${near.length ? `；相近路径：${near.join(', ')}` : ''}。先跑 memory_vault_review action=list 取准确路径。`,
    )
  }
  if (card.meta.status === 'approved' && action === 'approve') {
    return textResult(`「${rel}」已经是已批准状态，无需重复审核。`)
  }
  const nextStatus = action === 'approve' ? 'approved' : 'rejected'
  const updated = setFrontField(card.raw, 'status', nextStatus)
  if (!updated) {
    return errorResult(`「${rel}」缺少 frontmatter（--- 头部），无法修改状态；请先补上 status 字段。`)
  }
  const withStamp = setFrontField(updated, 'updated', nowIso()) || updated
  try {
    await writeFileAtomic(card.full, withStamp)
  } catch (error) {
    return errorResult(`更新审核状态失败：${asErrorText(error)}（卡 ${rel}）`)
  }
  scanCache.at = 0
  return textResult(
    `「${card.meta.title}」已${action === 'approve' ? '批准，之后会作为正式记忆参与召回' : '驳回，仍保留在库里但标记为 rejected'}。卡：${rel}`,
  )
}

// ---- memory_vault_stats --------------------------------------------------------
async function statsReport() {
  const root = vaultRoot()
  const cards = await loadCards(root)
  if (!cards.length) {
    return textResult(
      [
        `记忆库：${root}（空）`,
        '还没有知识卡。用 memory_vault_write 写入第一张待审卡；临时进度写到 memory_vault_note。',
      ].join('\n'),
    )
  }
  const byStatus = { approved: 0, pending: 0, rejected: 0 }
  const byKind = new Map()
  let bytes = 0
  for (const card of cards) {
    byStatus[card.meta.status] = (byStatus[card.meta.status] || 0) + 1
    byKind.set(card.meta.kind, (byKind.get(card.meta.kind) || 0) + 1)
    bytes += byteLen(card.raw)
  }
  const recent = [...cards]
    .sort((a, b) => String(b.meta.updated || b.mtime).localeCompare(String(a.meta.updated || a.mtime)))
    .slice(0, 5)
  const lines = [
    `记忆库：${root}`,
    `共 ${cards.length} 张卡 / ${(bytes / 1024).toFixed(1)} KB`,
    `状态：已批准 ${byStatus.approved || 0} · 待审核 ${byStatus.pending || 0} · 已驳回 ${byStatus.rejected || 0}`,
    `类型：${[...byKind.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([kind, count]) => `${kind} ${count}`)
      .join(' · ')}`,
    '',
    '最近更新：',
    ...recent.map(
      (card) => `- [${card.meta.kind} · ${statusLabel(card.meta.status)}] ${card.meta.title}（${card.rel}）`,
    ),
    '',
    '召回用 memory_vault_recall；审核用 memory_vault_review；新增用 memory_vault_write。',
  ]
  return textResult(lines.join('\n'))
}

// ---- memory_vault_note：会话级草稿 --------------------------------------------
const WORKING_MAX_LINES = 200
const WORKING_MAX_BYTES = 24_000

/** 会话 id 只允许安全字符；异常 id 用短哈希兜底，防路径穿越。 */
function safeSessionId(raw) {
  const value = String(raw || '').trim()
  if (!value) return 'default'
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80)
  if (cleaned.length >= 4) return cleaned
  return `h-${createHash('sha1').update(value).digest('hex').slice(0, 16)}`
}

function sessionIdOf(context) {
  try {
    return safeSessionId(
      context?.session?.id ||
        context?.sessionId ||
        context?.agent?.session?.id ||
        context?.agent?.id ||
        'default',
    )
  } catch {
    return 'default'
  }
}

function clipWorking(text) {
  const raw = String(text ?? '').replace(/\r\n/g, '\n')
  const lines = raw.split('\n')
  let out = lines.length > WORKING_MAX_LINES ? lines.slice(0, WORKING_MAX_LINES).join('\n') : raw
  let truncated = lines.length > WORKING_MAX_LINES
  if (byteLen(out) > WORKING_MAX_BYTES) {
    out = Buffer.from(out, 'utf8')
      .subarray(0, WORKING_MAX_BYTES)
      .toString('utf8')
      .replace(/\uFFFD+$/, '')
    truncated = true
  }
  return { text: out, truncated }
}

async function noteReport(args = {}, context = null) {
  const action = String(args.action || '').trim().toLowerCase()
  if (!['replace', 'append', 'clear', 'read'].includes(action)) {
    return errorResult('action 必须是 replace / append / clear / read。')
  }
  const sid = sessionIdOf(context)
  const file = path.join(workingRoot(), `${sid}.md`)

  if (action === 'read') {
    try {
      const raw = await fsp.readFile(file, 'utf8')
      const clipped = clipWorking(raw)
      if (!clipped.text.trim()) return textResult(`（会话 ${sid} 的工作区为空）`)
      return textResult(
        `会话 ${sid} 的工作区（${clipped.text.split('\n').length} 行 / ${byteLen(clipped.text)} 字节）${clipped.truncated ? '（超出上限，已截断）' : ''}：\n\n${clipped.text}`,
      )
    } catch (error) {
      if (error?.code === 'ENOENT') return textResult(`（会话 ${sid} 的工作区为空；用 action=replace 写入）`)
      return errorResult(`读取会话工作区失败：${asErrorText(error)}`)
    }
  }

  if (action === 'clear') {
    try {
      await fsp.rm(file, { force: true })
      return textResult(`已清空会话 ${sid} 的工作区。`)
    } catch (error) {
      return errorResult(`清空会话工作区失败：${asErrorText(error)}`)
    }
  }

  const text = String(args.text ?? '')
  if (!text.trim()) return errorResult(`${action} 需要 text：不要提交空内容。`)
  let next = text
  if (action === 'append') {
    let previous = ''
    try {
      previous = await fsp.readFile(file, 'utf8')
    } catch {
      previous = ''
    }
    next = previous.trim() ? `${previous.trimEnd()}\n\n${text.trim()}` : text.trim()
  }
  const clipped = clipWorking(next)
  try {
    await writeFileAtomic(file, clipped.text)
  } catch (error) {
    return errorResult(`写入会话工作区失败：${asErrorText(error)}`)
  }
  return textResult(
    `已${action === 'replace' ? '覆盖' : '追加'}会话 ${sid} 的工作区：${clipped.text.split('\n').length} 行 / ${byteLen(clipped.text)} 字节${clipped.truncated ? `（超出 ${WORKING_MAX_LINES} 行 / ${WORKING_MAX_BYTES} 字节上限，已截断）` : ''}。这是草稿，不会进入知识库，也不参与召回。`,
  )
}

// ---- 插件入口 ------------------------------------------------------------
const recallParameters = obj({
  query: str(512),
  limit: opt(num(1, 20)),
  scope: opt(str(128)),
  includeBody: opt(bool()),
})

const writeParameters = obj({
  title: str(200),
  body: str(24_000),
  kind: opt(str(64)),
  tags: opt(str(400)),
  visibility: opt(str(16)),
  source: opt(str(200)),
})

const reviewParameters = obj({
  action: str(16),
  path: opt(str(300)),
})

const noteParameters = obj({
  action: str(16),
  text: opt(str(24_000)),
})

const statsParameters = obj({ verbose: opt(bool()) })

const readMeta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
  replay: 'safe',
}

function skillBody(relative) {
  try {
    return readFileSync(path.join(HERE, relative), 'utf8')
  } catch {
    return ''
  }
}

export const main = {
  name: 'memory-eternal',
  inject: ['tools', 'skills'],
  apply(ctx) {
    const recallSkill = skillBody(path.join('skills', 'memory-vault-recall', 'SKILL.md'))
    if (recallSkill.trim()) {
      ctx.skills.register({
        name: 'memory-vault-recall',
        description:
          '在本机 Markdown 记忆核心里检索、沉淀与审核知识卡：何时 memory_vault_recall、怎么用 memory_vault_write 写待审卡、审核红线与凭据目录卡的用法。',
        body: recallSkill,
      })
    }
    const openSkill = skillBody(path.join('skills', 'memory-vault-open', 'SKILL.md'))
    if (openSkill.trim()) {
      ctx.skills.register({
        name: 'memory-vault-open',
        description:
          '查看与人工维护本地记忆库：库位置、卡片目录结构、用 memory_vault_stats 与 memory_vault_review 代替图形面板的审核与巡检方式。',
        body: openSkill,
      })
    }

    ctx.tools.register({
      name: 'memory_vault_recall',
      description:
        '从本机 Markdown 记忆核心检索知识卡（中文 bigram + BM25，零模型调用）。需要项目背景、历史决策、之前讨论过的方案或用户偏好时先查这里；query 写要找的关键词或一句话，scope 可限定主题目录或 all，includeBody 返回正文。结果为空说明库里没有记录，不要编造。凭据只存目录（名字、位置、取用方式），不存密钥值。',
      parameters: recallParameters,
      meta: readMeta,
      async execute(args) {
        try {
          return await recallReport(args)
        } catch (error) {
          return errorResult(`记忆召回失败：${asErrorText(error)}。可先跑 memory_vault_stats 确认知识库可读。`)
        }
      },
    })

    ctx.tools.register({
      name: 'memory_vault_write',
      description:
        '把值得长期复用的结论写成一张本机 Markdown 知识卡。新卡固定停在 pending（待审核），不会立刻当作定稿知识；与已有卡正文相似度 ≥0.62 时不新建，改为提示原卡路径。title 写一句结论，body 写结论、原因与适用范围，kind 选类型（project/knowledge/mistake/tool 等），tags 用逗号分隔。',
      parameters: writeParameters,
      meta: {
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: false,
        isOpenWorld: false,
        replay: 'never',
      },
      async execute(args) {
        try {
          return await writeReport(args)
        } catch (error) {
          return errorResult(`写卡失败：${asErrorText(error)}。可先跑 memory_vault_stats 确认知识库目录可写。`)
        }
      },
    })

    ctx.tools.register({
      name: 'memory_vault_review',
      description:
        '管理待审知识卡：action=list 列出所有 pending 卡；approve / reject 需要 path（知识库内相对路径，如 02-Projects/xxx.md）。批准后这张卡才算正式记忆，召回时不再标注待审。只会改卡片的 status 与 updated 字段，不删除正文。',
      parameters: reviewParameters,
      meta: {
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: false,
        isOpenWorld: false,
        replay: 'never',
      },
      async execute(args) {
        try {
          return await reviewReport(args)
        } catch (error) {
          return errorResult(`审核操作失败：${asErrorText(error)}。可先用 action=list 确认卡片路径与状态。`)
        }
      },
    })

    ctx.tools.register({
      name: 'memory_vault_stats',
      description:
        '查看本机记忆库概况：库路径、卡片总数与体积、按状态（已批准/待审核/已驳回）与类型分布、最近更新的卡。只读；库为空时说明下一步。',
      parameters: statsParameters,
      meta: readMeta,
      async execute() {
        try {
          return await statsReport()
        } catch (error) {
          return errorResult(`读取记忆库统计失败：${asErrorText(error)}。检查 AGH_MEMORY_VAULT 是否指向可读目录。`)
        }
      },
    })

    ctx.tools.register({
      name: 'memory_vault_note',
      description:
        '读写当前会话的工作区草稿（按会话隔离的单个 Markdown 文件）：action=replace 整篇覆盖（主用法，记录做到哪一步、下一步做什么），append 追加，clear 清空，read 读回。上下限 200 行 / 24000 字节，超出截断。草稿不进知识库、不参与召回、不需要审核；要长期保留请用 memory_vault_write。',
      parameters: noteParameters,
      meta: {
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: false,
        isOpenWorld: false,
        replay: 'never',
      },
      async execute(args, context) {
        try {
          return await noteReport(args, context)
        } catch (error) {
          return errorResult(`会话工作区操作失败：${asErrorText(error)}`)
        }
      },
    })
  },
}

export default main

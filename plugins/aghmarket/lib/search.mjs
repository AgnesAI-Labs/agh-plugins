/**
 * Catalog search: tokenising, intent synonyms and field-weighted scoring.
 *
 * The scoring follows the upstream market's chat search: a literal hit in the
 * name counts most, then the category, then the description, then the owner.
 * Terms that appear on a large share of the catalog are scaled down, and a
 * hit that only arrives through a synonym counts half, so a plugin that says
 * what the reader said still outranks one that says it another way.
 *
 * Everything here is a pure function of the catalog entries, which keeps the
 * ranking testable without a network call.
 */

/** Words that only frame a request, in either language. */
const FILLER = new Set([
  'find', 'search', 'show', 'give', 'recommend', 'looking', 'look', 'need', 'want', 'please', 'help', 'me', 'my', 'i',
  'a', 'an', 'the', 'some', 'any', 'for', 'to', 'of', 'that', 'which', 'with', 'can', 'could', 'would', 'is', 'are',
  'there', 'plugin', 'plugins', 'about', 'related', 'type', 'kind', 'and', 'or',
  '帮我找找', '帮我找', '帮我', '给我找', '给我', '找一找', '找找', '找一下', '找个', '找', '搜索', '搜一下', '搜',
  '我想要', '我想', '想要', '需要', '有没有', '有什么', '有哪些', '推荐一下', '推荐', '一些', '一下', '请问',
  '插件市场里的', '插件市场', '插件', '类型', '种类', '相关的', '相关', '方面的', '方面', '用于', '用来', '可以',
  '能够', '能', '的', '了', '吗', '呢', '吧', '一个', '个',
])

/** Characters that make a two-character Han piece a seam rather than a word. */
const SEAM = new Set([...'我你他她它们的了过着说让把被给能会要想在是和与或就都也还很'])

/** Interchangeable words: typing one also finds entries that only use another. */
const SYNONYM_GROUPS = [
  { terms: ['通知', 'notify', 'notification', 'notifier', '消息提醒'], broad: ['提醒', 'reminder'] },
  { terms: ['生图', '画图', '绘图', '作图', '出图', '图片生成', '生成图片', '文生图', 'image generation', 'imagegen', 'text2img', 'text to image'] },
  { terms: ['视频', 'video'] },
  { terms: ['飞书', 'feishu', 'lark'] },
  { terms: ['微信', 'wechat', 'weixin'] },
  { terms: ['企业微信', '企微', 'wecom'] },
  { terms: ['钉钉', 'dingtalk'] },
  { terms: ['记忆', '长期记忆', '记忆库', 'memory', 'long term memory'] },
  { terms: ['主题', '皮肤', '配色', '换肤', 'theme', 'skin', 'color scheme'] },
  { terms: ['语音', 'voice', 'speech'], broad: ['tts', 'stt', '朗读', '语音识别', '语音合成'] },
  { terms: ['tts', 'text to speech', '朗读', '语音合成', '文字转语音'] },
  { terms: ['stt', 'asr', 'speech to text', '语音识别', '语音转文字', '听写'] },
  { terms: ['翻译', 'translate', 'translation', 'translator', '双语', 'bilingual'] },
  { terms: ['搜索', '检索', 'search', '联网搜索', '网页搜索', 'web search'] },
  { terms: ['浏览器', 'browser'], broad: ['chrome', 'cdp', 'playwright', 'puppeteer', '网页自动化'] },
  { terms: ['mcp', 'model context protocol', '模型上下文协议'] },
  { terms: ['模型接入', '接入模型', '模型供应商', '模型提供商', '自定义模型', 'provider'] },
  { terms: ['备份', 'backup', '快照', 'snapshot'] },
  { terms: ['定时', '定时任务', 'schedule', 'scheduler', 'cron'] },
  { terms: ['文档', 'document', 'docs', 'wiki'] },
  { terms: ['代码审查', 'code review', 'review'] },
]

const WEIGHT = { name: 8, category: 4, description: 3, owner: 1 }

const HAN = /\p{Script=Han}/u

/** Lowercase and collapse whitespace so catalog text and queries compare evenly. */
export function normalize(text) {
  return String(text || '').toLowerCase().replace(/\s+/gu, ' ').trim()
}

/** Split a request into the words worth searching for. */
export function tokenize(query) {
  const terms = []
  const seen = new Set()
  for (const token of normalize(query).replace(/[，。、；：！？（）【】《》,;!?()[\]{}"']/gu, ' ').split(/\s+/)) {
    if (!token || FILLER.has(token)) continue
    const han = token.match(/\p{Script=Han}+/gu) || []
    const latin = token.replace(/\p{Script=Han}+/gu, ' ').split(' ').filter((piece) => piece.length >= 2)
    const pieces = [...latin]
    for (const run of han) {
      if (run.length >= 2) pieces.push(run)
      if (run.length > 2) {
        for (let i = 0; i + 2 <= run.length; i += 1) {
          const piece = run.slice(i, i + 2)
          if (![...piece].some((char) => SEAM.has(char))) pieces.push(piece)
        }
      }
    }
    for (const piece of pieces) {
      const key = piece
      if (key.length < 2 || seen.has(key)) continue
      seen.add(key)
      terms.push(key)
    }
  }
  return terms
}

/** Words a user treats as interchangeable with `term`. */
export function synonymsOf(term) {
  const out = new Set()
  for (const group of SYNONYM_GROUPS) {
    const terms = group.terms.map(normalize)
    if (!terms.includes(term)) continue
    for (const value of [...terms, ...(group.broad || []).map(normalize)]) if (value !== term) out.add(value)
  }
  return [...out]
}

/** Whole-word match for Latin terms, substring match for Han characters. */
export function containsWord(text, word) {
  if (!word) return false
  if (HAN.test(word)) return text.includes(word)
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(`(^|[^a-z0-9])${escaped}s?($|[^a-z0-9])`, 'u').test(text)
}

/** Category ids and their localised labels for one entry. */
export function categoriesOf(entry, categories = {}) {
  const ids = Array.isArray(entry.category) ? entry.category : entry.category ? [entry.category] : []
  return ids.filter((id) => typeof id === 'string' && id !== '')
}

export function categoryLabel(categories, id, lang = 'en') {
  const row = categories?.[id]
  if (!row || typeof row !== 'object') return id
  return (lang === 'zh' ? row.zh : row.en) || row.en || row.zh || id
}

/** First description in the preferred language, then any other. */
export function describe(entry, lang = 'en') {
  const description = entry?.description && typeof entry.description === 'object' ? entry.description : {}
  const first = lang === 'zh' ? description.zh || description.en : description.en || description.zh
  return String(first || Object.values(description)[0] || '').replace(/\s+/gu, ' ').trim()
}

function searchableText(entry) {
  const texts = Object.values(entry?.description || {}).filter((value) => typeof value === 'string')
  return [entry?.name || '', entry?.npm || '', entry?.owner || '', ...texts].join(' ').toLowerCase()
}

/** Inverse document frequency per term across the catalog. */
function rarityOf(entries, terms) {
  const texts = entries.map(searchableText)
  const total = texts.length || 1
  const rarity = new Map()
  for (const term of terms) {
    let df = 0
    for (const text of texts) if (containsWord(text, term)) df += 1
    rarity.set(term, Math.log(1 + total / (1 + df)))
  }
  return rarity
}

function scoreEntry(entry, terms, categories, rarity) {
  const name = `${entry.name || ''} ${entry.npm || ''}`.toLowerCase()
  const owner = String(entry.owner || '').toLowerCase()
  const texts = Object.values(entry.description || {}).filter((value) => typeof value === 'string').map((value) => value.toLowerCase())
  const cats = categoriesOf(entry, categories)
    .flatMap((id) => [id, ...Object.values(categories?.[id] || {})])
    .map((value) => String(value).toLowerCase())
  const best = (word) => {
    if (containsWord(name, word)) return WEIGHT.name
    if (cats.some((value) => containsWord(value, word))) return WEIGHT.category
    if (texts.some((value) => containsWord(value, word))) return WEIGHT.description
    if (containsWord(owner, word)) return WEIGHT.owner
    return 0
  }
  let total = 0
  for (const term of terms) {
    const weight = rarity.get(term) ?? 1
    const literal = best(term)
    if (literal > 0) {
      total += literal * weight
      continue
    }
    total += (Math.max(0, ...synonymsOf(term).map(best)) / 2) * weight
  }
  return total
}

const starsOf = (entry) => (typeof entry.stars === 'number' ? entry.stars : -1)
const downloadsOf = (entry) => (typeof entry.downloads === 'number' ? entry.downloads : -1)
const addedOf = (entry) => (typeof entry.added === 'string' ? entry.added : '')

export const SORTS = ['relevance', 'stars', 'downloads', 'fresh']

/**
 * Rank catalog entries against a request.
 *
 * @param {object} catalog the parsed catalog document
 * @param {{ query?: string, category?: string, capability?: string,
 *   sort?: string, limit?: number, lang?: string }} options
 */
export function searchCatalog(catalog, options = {}) {
  const entries = Array.isArray(catalog?.plugins) ? catalog.plugins : []
  const categories = catalog?.categories && typeof catalog.categories === 'object' ? catalog.categories : {}
  const lang = options.lang === 'zh' ? 'zh' : 'en'
  const query = typeof options.query === 'string' ? options.query : ''
  const terms = tokenize(query)
  const limit = Math.min(Math.max(Number(options.limit) || 10, 1), 30)
  const sort = SORTS.includes(options.sort) ? options.sort : 'relevance'

  const category = normalize(options.category || '')
  const capability = normalize(options.capability || '')

  const filtered = entries.filter((entry) => {
    if (category) {
      const ids = categoriesOf(entry, categories).map(normalize)
      const labels = categoriesOf(entry, categories).map((id) => normalize(categoryLabel(categories, id, lang)))
      if (!ids.includes(category) && !labels.some((label) => label.includes(category))) return false
    }
    if (capability) {
      const caps = Array.isArray(entry.capabilities) ? entry.capabilities.map(normalize) : []
      if (!caps.includes(capability)) return false
    }
    return true
  })

  const rarity = terms.length > 0 ? rarityOf(filtered, terms) : new Map()
  const scored = filtered.map((entry) => ({ entry, score: terms.length > 0 ? scoreEntry(entry, terms, categories, rarity) : 0 }))

  let chosen
  if (terms.length > 0) {
    const hits = scored.filter((row) => row.score > 0)
    chosen = hits
    if (sort === 'relevance') {
      chosen = [...hits].sort((a, b) => b.score - a.score || downloadsOf(b.entry) - downloadsOf(a.entry) || starsOf(b.entry) - starsOf(a.entry))
    }
  } else {
    chosen = scored
  }

  if (sort === 'stars') chosen = [...chosen].sort((a, b) => starsOf(b.entry) - starsOf(a.entry) || downloadsOf(b.entry) - downloadsOf(a.entry))
  else if (sort === 'downloads') chosen = [...chosen].sort((a, b) => downloadsOf(b.entry) - downloadsOf(a.entry) || starsOf(b.entry) - starsOf(a.entry))
  else if (sort === 'fresh') chosen = [...chosen].sort((a, b) => addedOf(b.entry).localeCompare(addedOf(a.entry)) || downloadsOf(b.entry) - downloadsOf(a.entry))

  return {
    total: entries.length,
    matched: chosen.length,
    terms,
    hits: chosen.slice(0, limit).map(({ entry, score }) => ({
      entry,
      score: Math.round(score * 100) / 100,
      description: describe(entry, lang),
      categories: categoriesOf(entry, categories).map((id) => categoryLabel(categories, id, lang)),
    })),
  }
}

/** Find one entry by plugin name, npm name or owner/repo, in that order. */
export function findEntry(catalog, wanted) {
  const entries = Array.isArray(catalog?.plugins) ? catalog.plugins : []
  const raw = String(wanted || '').trim()
  if (!raw) return null
  const lower = raw.toLowerCase()
  const target = raw.startsWith('npm:') ? raw.slice(4) : raw
  const repoOf = (value) => {
    const match = String(value || '').match(/github\.com\/([^/]+)\/([^/#?]+)/i)
    return match ? `${match[1]}/${match[2]}`.replace(/\.git$/i, '').toLowerCase() : ''
  }
  const wantedRepo = repoOf(raw)
  const byName = entries.find((entry) => normalize(entry.name) === lower)
  if (byName) return byName
  const byNpm = entries.find((entry) => entry.npm && normalize(entry.npm) === normalize(target))
  if (byNpm) return byNpm
  const byRepo = entries.find((entry) => {
    const repo = repoOf(entry.url)
    return repo !== '' && (repo === lower || (wantedRepo !== '' && repo === wantedRepo))
  })
  return byRepo || null
}

/** One-line install target for a catalog entry. */
export function installTargetOf(entry) {
  const install = typeof entry?.install === 'string' ? entry.install : ''
  const parts = install.split(/\s+/)
  const index = parts.lastIndexOf('add')
  if (index >= 0 && index < parts.length - 1) return parts.slice(index + 1).filter((part) => part !== '-w' && part !== '--workspace-root').join(' ')
  if (entry?.npm) return entry.npm
  const url = String(entry?.url || '')
  const match = url.match(/github\.com\/([^/]+)\/([^/#?]+)/)
  if (match) return `${match[1]}/${match[2]}`
  return entry?.tarball || ''
}

/** Count entries per catalog category id. */
export function countCategories(catalog) {
  const entries = Array.isArray(catalog?.plugins) ? catalog.plugins : []
  const counts = new Map()
  for (const entry of entries) {
    for (const id of categoriesOf(entry)) counts.set(id, (counts.get(id) || 0) + 1)
  }
  return counts
}

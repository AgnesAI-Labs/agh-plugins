// 内置记忆引擎：当宿主没有安装 `mnemon` 可执行文件时的确定性降级实现。
//
// 来源包把记忆计算交给独立的 mnemon 二进制。插件优先调用该二进制；二进制
// 不存在时（ENOENT），同一组动作（remember / recall / search / link / status）
// 由本文件在本地 JSON 存储上完成，保证工具可用且结果可读，而不是整体不可用。
// 存储是每 store 一个 JSON 文件，写入走「临时文件 + 原子 rename」，不做网络
// 访问、不内嵌模型、不保存任何密钥。四个图类型在降级实现中保留为带类型边，
// 检索使用关键词重合 + 重要度 / 访问次数加权，并做一跳图扩展。
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

export const ENGINE = 'agh-mnemon'

const MAX_CONTENT = 8000
const CATEGORIES = ['preference', 'decision', 'insight', 'fact', 'context']
const EDGE_TYPES = ['temporal', 'semantic', 'causal', 'entity']

export function resolveDataDir(config = {}) {
  const fromConfig = typeof config.dataDir === 'string' && config.dataDir.trim() ? config.dataDir.trim() : ''
  if (fromConfig) return path.resolve(fromConfig)
  const fromEnv = typeof process.env.MNEMON_DATA_DIR === 'string' && process.env.MNEMON_DATA_DIR.trim()
    ? process.env.MNEMON_DATA_DIR.trim()
    : ''
  if (fromEnv) return path.resolve(fromEnv)
  return path.join(os.homedir(), '.mnemon')
}

export function resolveStore(config = {}) {
  const fromConfig = typeof config.store === 'string' && config.store.trim() ? config.store.trim() : ''
  if (fromConfig) return fromConfig
  const fromEnv = typeof process.env.MNEMON_STORE === 'string' && process.env.MNEMON_STORE.trim()
    ? process.env.MNEMON_STORE.trim()
    : ''
  return fromEnv || 'default'
}

export function storeFile(config = {}) {
  const safe = resolveStore(config).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || 'default'
  return path.join(resolveDataDir(config), 'agh-memory', `${safe}.json`)
}

function emptyStore(name) {
  return { version: 1, name, insights: [], edges: [] }
}

function readStore(config) {
  const file = storeFile(config)
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { file, store: emptyStore(resolveStore(config)) }
    throw new Error(`读取记忆存储失败（${file}）：${error?.message ?? error}`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`记忆存储不是合法 JSON（${file}），未做任何修改。`)
  }
  const store = emptyStore(resolveStore(config))
  if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed.insights)) store.insights = parsed.insights.filter(isInsightLike)
    if (Array.isArray(parsed.edges)) store.edges = parsed.edges.filter(isEdgeLike)
  }
  return { file, store }
}

function isInsightLike(item) {
  return item && typeof item === 'object' && typeof item.content === 'string' && typeof item.id === 'string'
}

function isEdgeLike(item) {
  return item && typeof item === 'object' && typeof item.sourceId === 'string' && typeof item.targetId === 'string'
}

function writeStore(config, store) {
  const file = storeFile(config)
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  const fd = openSync(tmp, 'w')
  try {
    writeSync(fd, `${JSON.stringify(store, null, 2)}\n`)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, file)
  return file
}

function newId(prefix, existing) {
  const used = new Set(existing)
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
    if (!used.has(candidate)) return candidate
  }
  throw new Error('无法生成唯一记忆 ID。')
}

function tokens(text) {
  const lower = String(text).toLowerCase()
  const out = new Set()
  for (const word of lower.match(/[a-z0-9_]{2,}/g) ?? []) out.add(word)
  const chars = [...lower.replace(/\s+/g, '')]
  for (let i = 0; i < chars.length - 1; i += 1) {
    const pair = chars[i] + chars[i + 1]
    if (/[\u3400-\u9fff\uf900-\ufaff]/.test(pair)) out.add(pair)
  }
  return out
}

function overlapScore(queryTokens, docTokens) {
  if (queryTokens.size === 0) return 0
  let hit = 0
  for (const token of queryTokens) if (docTokens.has(token)) hit += 1
  return hit / queryTokens.size
}

function detectIntent(query) {
  const text = String(query).toLowerCase()
  if (/为什么|为何|原因|why|reason/.test(text)) return 'WHY'
  if (/什么时候|何时|时间|when|deadline/.test(text)) return 'WHEN'
  if (/谁|哪[个些]|实体|who|entity/.test(text)) return 'ENTITY'
  return 'GENERAL'
}

function entitiesOf(text) {
  return String(text)
    .split(/[,，;；\s]+/)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 32)
}

function rankInsights(store, query, limit) {
  const queryTokens = tokens(query)
  return store.insights
    .map((insight) => {
      const relevance = overlapScore(queryTokens, tokens(`${insight.content} ${(insight.entities ?? []).join(' ')}`))
      const importance = Number.isFinite(insight.importance) ? insight.importance : 3
      const access = Number.isFinite(insight.accessCount) ? insight.accessCount : 0
      const score = relevance + (importance / 5) * 0.25 + Math.min(access, 10) * 0.01
      return { insight, relevance, score }
    })
    .filter((item) => item.relevance > 0)
    .sort((a, b) => b.score - a.score || String(a.insight.createdAt).localeCompare(String(b.insight.createdAt)))
    .slice(0, limit)
}

function present(item) {
  const { insight } = item
  return {
    id: insight.id,
    content: insight.content,
    category: insight.category ?? 'context',
    importance: Number.isFinite(insight.importance) ? insight.importance : 3,
    entities: Array.isArray(insight.entities) ? insight.entities : [],
    source: insight.source ?? 'agent',
    createdAt: insight.createdAt ?? null,
    accessCount: Number.isFinite(insight.accessCount) ? insight.accessCount : 0,
    score: Number(item.score.toFixed(4)),
  }
}

function basePayload(config) {
  return {
    engine: ENGINE,
    mode: 'builtin_fallback',
    store: resolveStore(config),
    dataDir: resolveDataDir(config),
    engineNote: '未检测到 mnemon 可执行文件，本次结果由插件内置的本地记忆引擎产生；安装 CLI 后自动切换为 mnemon。',
  }
}

export function status(config) {
  const { file, store } = readStore(config)
  const categories = {}
  for (const insight of store.insights) {
    const key = CATEGORIES.includes(insight.category) ? insight.category : 'context'
    categories[key] = (categories[key] ?? 0) + 1
  }
  const edgeTypes = {}
  for (const edge of store.edges) {
    const key = EDGE_TYPES.includes(edge.type) ? edge.type : 'semantic'
    edgeTypes[key] = (edgeTypes[key] ?? 0) + 1
  }
  const latest = store.insights
    .slice()
    .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
    .slice(0, 3)
    .map((insight) => ({
      id: insight.id,
      content: String(insight.content).slice(0, 160),
      category: insight.category ?? 'context',
      createdAt: insight.createdAt ?? null,
    }))
  const installedCli = typeof config.binaryPath === 'string' && config.binaryPath !== 'mnemon'
    ? existsSync(config.binaryPath)
    : false
  return {
    ...basePayload(config),
    ok: true,
    file,
    fileExists: existsSync(file),
    insights: store.insights.length,
    edges: store.edges.length,
    categories,
    edgeTypes,
    latest,
    binaryConfigured: config.binaryPath ?? 'mnemon',
    binaryFound: installedCli,
  }
}

export function remember(config, input = {}) {
  const content = String(input.content ?? '').trim()
  if (!content) return { ...basePayload(config), ok: false, error: 'content 不能为空。' }
  if (content.length > MAX_CONTENT) {
    return { ...basePayload(config), ok: false, error: `content 超过 ${MAX_CONTENT} 字符上限（当前 ${content.length}）。` }
  }
  const category = CATEGORIES.includes(input.category) ? input.category : 'context'
  const importance = Number.isFinite(input.importance) ? Math.min(5, Math.max(1, Math.trunc(input.importance))) : 3
  const entities = entitiesOf(input.entities ?? '')
  const source = String(input.source ?? 'agent').slice(0, 200) || 'agent'

  const { file, store } = readStore(config)
  const existing = store.insights.find((insight) => insight.content.trim() === content)
  if (existing) {
    existing.accessCount = (Number.isFinite(existing.accessCount) ? existing.accessCount : 0) + 1
    writeStore(config, store)
    return {
      ...basePayload(config),
      ok: true,
      deduplicated: true,
      id: existing.id,
      category: existing.category ?? category,
      importance: existing.importance ?? importance,
      note: '内容与既有记忆完全相同，已跳过重复写入并提升其访问计数。',
    }
  }

  const queryTokens = tokens(content)
  const suggestions = store.insights
    .map((insight) => ({ insight, relevance: overlapScore(queryTokens, tokens(insight.content)) }))
    .filter((item) => item.relevance >= 0.7)
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, 3)
    .map((item) => ({ id: item.insight.id, content: String(item.insight.content).slice(0, 160), similarity: Number(item.relevance.toFixed(2)) }))

  const insight = {
    id: newId('mem', store.insights.map((item) => item.id)),
    content,
    category,
    importance,
    entities,
    source,
    createdAt: new Date().toISOString(),
    accessCount: 0,
  }
  store.insights.push(insight)
  writeStore(config, store)
  return {
    ...basePayload(config),
    ok: true,
    deduplicated: false,
    id: insight.id,
    category,
    importance,
    entities,
    file,
    similar: suggestions,
    note: suggestions.length > 0 ? '存在相似记忆，请判断是否需要用新事实取代旧记忆。' : '已写入新记忆。',
  }
}

export function recall(config, input = {}) {
  const query = String(input.query ?? '').trim()
  if (!query) return { ...basePayload(config), ok: false, error: 'query 不能为空。' }
  const limit = Number.isFinite(input.limit) ? Math.min(50, Math.max(1, Math.trunc(input.limit))) : 10
  const intent = ['WHY', 'WHEN', 'ENTITY', 'GENERAL'].includes(input.intent) ? input.intent : detectIntent(query)

  const { store } = readStore(config)
  const ranked = rankInsights(store, query, limit)
  const hitIds = new Set(ranked.map((item) => item.insight.id))
  const touching = store.edges.filter((edge) => hitIds.has(edge.sourceId) || hitIds.has(edge.targetId))
  const edgePayload = (type) => touching
    .filter((edge) => (edge.type ?? 'semantic') === type)
    .slice(0, 10)
    .map((edge) => ({
      sourceId: edge.sourceId,
      targetId: edge.targetId,
      type: edge.type ?? 'semantic',
      weight: Number.isFinite(edge.weight) ? edge.weight : 0.5,
    }))

  // 检索是只读动作：不修改访问计数，避免 read-only 工具产生任何持久副作用。
  // 安装 CLI 后由 mnemon 自身维护访问权重；内置引擎只按重要度与既有计数排序。
  const neighbors = []
  const seen = new Set(hitIds)
  for (const edge of touching) {
    const other = hitIds.has(edge.sourceId) ? edge.targetId : edge.sourceId
    if (seen.has(other) || neighbors.length >= limit) continue
    seen.add(other)
    const found = store.insights.find((insight) => insight.id === other)
    if (found) neighbors.push({ id: found.id, content: String(found.content).slice(0, 200), edgeType: edge.type ?? 'semantic' })
  }

  return {
    ...basePayload(config),
    ok: true,
    query,
    intent,
    total: ranked.length,
    insights: ranked.map(present),
    related: neighbors,
    causal_candidates: edgePayload('causal'),
    semantic_candidates: edgePayload('semantic'),
    signalNote: ranked.length === 0 ? '当前 store 中没有与查询关键词重合的记忆。' : 'score 为关键词重合度、重要度与访问次数的加权值，仅用于排序参考。',
  }
}

export function search(config, input = {}) {
  const query = String(input.query ?? '').trim()
  if (!query) return { ...basePayload(config), ok: false, error: 'query 不能为空。' }
  const limit = Number.isFinite(input.limit) ? Math.min(50, Math.max(1, Math.trunc(input.limit))) : 10
  const { store } = readStore(config)
  const ranked = rankInsights(store, query, limit)
  return {
    ...basePayload(config),
    ok: true,
    query,
    total: ranked.length,
    insights: ranked.map(present),
    note: '内置引擎的 search 只做词面检索，不做图扩展；需要关联上下文时改用 mnemon_recall。',
  }
}

export function link(config, input = {}) {
  const sourceId = String(input.sourceId ?? '').trim()
  const targetId = String(input.targetId ?? '').trim()
  const type = EDGE_TYPES.includes(input.type) ? input.type : ''
  if (!sourceId || !targetId || !type) {
    return { ...basePayload(config), ok: false, error: 'sourceId、targetId 与 type（causal/semantic/temporal/entity）都是必填项。' }
  }
  if (sourceId === targetId) {
    return { ...basePayload(config), ok: false, error: '不能把一条记忆链接到自身。' }
  }
  const { store } = readStore(config)
  const known = new Set(store.insights.map((insight) => insight.id))
  const missing = [sourceId, targetId].filter((id) => !known.has(id))
  if (missing.length > 0) {
    return { ...basePayload(config), ok: false, error: `找不到记忆 ID：${missing.join(', ')}。可先用 mnemon_recall / mnemon_search 获取有效 ID。` }
  }
  const weight = Number.isFinite(input.weight) ? Math.min(1, Math.max(0, input.weight)) : 0.5
  const duplicate = store.edges.find((edge) => edge.sourceId === sourceId && edge.targetId === targetId && (edge.type ?? 'semantic') === type)
  if (duplicate) {
    return { ...basePayload(config), ok: true, deduplicated: true, edge: duplicate, note: '该类型边已存在，未重复写入。' }
  }
  const edge = { sourceId, targetId, type, weight, createdAt: new Date().toISOString() }
  store.edges.push(edge)
  writeStore(config, store)
  return { ...basePayload(config), ok: true, deduplicated: false, edge, edgeCount: store.edges.length }
}

export { CATEGORIES, EDGE_TYPES }

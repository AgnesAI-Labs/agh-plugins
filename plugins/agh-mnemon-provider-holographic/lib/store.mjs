// Local structured-fact store for the holographic memory provider.
//
// Port of the source driver's data plane: one JSON document
// `{ "version": 1, "facts": [...] }` holding content, category, tags, entities,
// a trust score and timestamps. Reads go through an in-memory postings index
// (terms, CJK unigrams/bigrams, entity matchers) with the same
// normalized-relevance scoring the source declares, writes go through a
// temporary file plus rename with 0600 permissions.
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { topScored } from './top-scored.mjs'

export const STORE_VERSION = 1
export const SCORE_SEMANTICS = 'normalized-relevance'
export const MAX_CACHED_STORES = 64

const WORD = /[\p{L}\p{N}_-]+/gu
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu
const HAS_CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const QUOTED = /["“”'‘’]([^"“”'‘’]{2,100})["“”'‘’]/gu
const CAPITALIZED = /\b([A-Z][\p{L}\p{N}_-]+(?:\s+[A-Z][\p{L}\p{N}_-]+)*)\b/gu
const REGEX_SPECIALS = /[.*+?^${}()|[\]\\]/gu

export function clampTrust(value, fallback) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(1, Math.max(0, parsed))
}

export function stateDirectory(env = process.env) {
  const explicit = String(env.AGH_HOME ?? '').trim()
  if (explicit !== '') return resolve(explicit, 'state')
  return join(homedir(), '.agh', 'state')
}

// `dataPath` is the source's service-level fact store location: absolute paths
// are used verbatim, relative ones resolve against the state directory, and an
// empty value means the conventional `<state>/holographic/store.json`.
export function resolveStorePath(dataPath, env = process.env) {
  const state = stateDirectory(env)
  const configured = String(dataPath ?? '').trim()
  if (configured === '') return join(state, 'holographic', 'store.json')
  return isAbsolute(configured) ? resolve(configured) : resolve(state, configured)
}

export function readSettings(env = process.env) {
  return {
    storePath: resolveStorePath(env.AGH_HOLOGRAPHIC_STORE_PATH, env),
    defaultTrust: clampTrust(env.AGH_HOLOGRAPHIC_DEFAULT_TRUST, 0.5),
    minTrust: clampTrust(env.AGH_HOLOGRAPHIC_MIN_TRUST, 0.3),
  }
}

function regularFileIdentity(path) {
  try {
    const stat = statSync(path, { bigint: true })
    return stat.isFile()
      ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}`
      : undefined
  } catch (error) {
    return error?.code === 'ENOENT' ? 'missing' : undefined
  }
}

function prepareEntityMatcher(rawEntity) {
  const entity = rawEntity.trim().toLocaleLowerCase()
  if (entity === '') return undefined
  if (HAS_CJK.test(entity)) return { kind: 'substring', value: entity }
  const entityWords = entity.match(WORD) ?? []
  if (entityWords.length === 0) return { kind: 'substring', value: entity }
  if (entityWords.length === 1 && entityWords[0] === entity) return { kind: 'word', value: entity }
  const escaped = entity.replace(REGEX_SPECIALS, '\\$&')
  return {
    kind: 'regex',
    value: entity,
    pattern: new RegExp(`(?<![\\p{L}\\p{N}_-])${escaped}(?![\\p{L}\\p{N}_-])`, 'u'),
  }
}

function matchesPreparedEntities(queryLower, queryWords, matchers) {
  for (const matcher of matchers) {
    if (matcher.kind === 'word') {
      if (queryWords.has(matcher.value)) return true
    } else if (matcher.kind === 'substring') {
      if (queryLower.includes(matcher.value)) return true
    } else if (matcher.pattern.test(queryLower)) {
      return true
    }
  }
  return false
}

function terms(value) {
  const normalized = value.toLocaleLowerCase()
  const output = new Set((normalized.match(WORD) ?? []).filter(token => token.length > 1))
  for (const run of normalized.match(CJK) ?? []) {
    for (const character of run) output.add(character)
    for (let index = 0; index < run.length - 1; index += 1) output.add(run.slice(index, index + 2))
  }
  return output
}

function addPosting(postings, key, factIndex) {
  let list = postings.get(key)
  if (list === undefined) {
    list = []
    postings.set(key, list)
  }
  list.push(factIndex)
}

function appendFactToIndex(fact, factIndex, index) {
  const contentLower = fact.content.toLocaleLowerCase()
  const contentTerms = terms(fact.content)
  const searchTerms = fact.tags.length === 0 && fact.entities.length === 0
    ? contentTerms
    : terms(`${fact.content} ${fact.tags.join(' ')} ${fact.entities.join(' ')}`)
  for (const term of searchTerms) addPosting(index.searchPostings, term, factIndex)
  for (const term of contentTerms) addPosting(index.contentPostings, term, factIndex)
  const entitiesLower = []
  const entityMatchers = []
  for (const rawEntity of fact.entities) {
    const lower = rawEntity.toLocaleLowerCase()
    entitiesLower.push(lower)
    addPosting(index.entityPostings, lower, factIndex)
    const matcher = prepareEntityMatcher(rawEntity)
    if (matcher !== undefined) entityMatchers.push(matcher)
  }
  index.indexedFacts.push({
    contentLower,
    searchTermCount: searchTerms.size,
    contentTermCount: contentTerms.size,
    entitiesLower,
    entityMatchers,
  })
}

function buildSearchIndex(facts) {
  const index = { indexedFacts: [], searchPostings: new Map(), contentPostings: new Map(), entityPostings: new Map() }
  for (let position = 0; position < facts.length; position += 1) appendFactToIndex(facts[position], position, index)
  return index
}

function buildCachedStore(identity, facts) {
  const byContent = new Map()
  const byId = new Map()
  for (let position = 0; position < facts.length; position += 1) {
    const fact = facts[position]
    if (!byContent.has(fact.content)) byContent.set(fact.content, fact)
    if (!byId.has(fact.id)) byId.set(fact.id, position)
  }
  return { identity, facts, byContent, byId }
}

export function extractEntities(content, supplied = []) {
  const values = [...supplied]
  for (const match of content.matchAll(QUOTED)) values.push(match[1])
  for (const match of content.matchAll(CAPITALIZED)) values.push(match[1])
  return [...new Set(values.map(value => value.trim()).filter(value => value.length >= 2 && value.length <= 100))].slice(0, 50)
}

function insight(fact, score) {
  return {
    id: fact.id,
    content: fact.content,
    category: fact.category,
    ...(fact.importance === undefined ? {} : { importance: fact.importance }),
    tags: fact.tags,
    entities: fact.entities,
    source: 'external',
    createdAt: fact.createdAt,
    ...(score === undefined ? {} : { score }),
  }
}

// Cache identity is the file identity, so an external rewrite of the store is
// picked up instead of serving stale facts.
const storeCache = new Map()

function rememberStoreCache(path, entry) {
  storeCache.delete(path)
  if (storeCache.size >= MAX_CACHED_STORES) {
    const oldest = storeCache.keys().next().value
    if (oldest !== undefined) storeCache.delete(oldest)
  }
  storeCache.set(path, entry)
}

function loadCachedFromPath(path) {
  const identity = regularFileIdentity(path)
  const cached = storeCache.get(path)
  if (identity !== undefined && cached?.identity === identity) {
    storeCache.delete(path)
    storeCache.set(path, cached)
    return cached
  }
  storeCache.delete(path)
  if (!existsSync(path)) {
    const empty = buildCachedStore('missing', [])
    if (identity === 'missing') rememberStoreCache(path, empty)
    return empty
  }
  const value = JSON.parse(readFileSync(path, 'utf8'))
  if (value.version !== STORE_VERSION || !Array.isArray(value.facts)) {
    throw new Error(`invalid holographic fact store: ${path}`)
  }
  const built = buildCachedStore(identity ?? '', value.facts)
  if (identity !== undefined && regularFileIdentity(path) === identity) rememberStoreCache(path, built)
  return built
}

function saveToPath(path, store, previousCached, appendedFact) {
  storeCache.delete(path)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, path)
    chmodSync(path, 0o600)
  } finally {
    rmSync(temporary, { force: true })
  }
  const identity = regularFileIdentity(path)
  if (identity === undefined || identity === 'missing') return
  if (previousCached !== undefined && appendedFact !== undefined) {
    const newIndex = previousCached.facts.length
    previousCached.identity = identity
    previousCached.facts = store.facts
    if (!previousCached.byContent.has(appendedFact.content)) previousCached.byContent.set(appendedFact.content, appendedFact)
    if (!previousCached.byId.has(appendedFact.id)) previousCached.byId.set(appendedFact.id, newIndex)
    if (previousCached.index !== undefined) appendFactToIndex(appendedFact, newIndex, previousCached.index)
    rememberStoreCache(path, previousCached)
    return
  }
  rememberStoreCache(path, buildCachedStore(identity, store.facts))
}

function stats(facts, path) {
  const byCategory = {}
  const entityCounts = new Map()
  let edgeCount = 0
  for (const fact of facts) {
    byCategory[fact.category] = (byCategory[fact.category] ?? 0) + 1
    edgeCount += fact.entities.length
    for (const entity of fact.entities) entityCounts.set(entity, (entityCounts.get(entity) ?? 0) + 1)
  }
  return {
    totalInsights: facts.length,
    deletedInsights: 0,
    edgeCount,
    oplogCount: 0,
    dbSizeBytes: existsSync(path) ? statSync(path).size : 0,
    byCategory,
    topEntities: [...entityCounts]
      .map(([entity, count]) => ({ entity, count }))
      .sort((left, right) => right.count - left.count)
      .slice(0, 20),
  }
}

export function storeLabel(path) {
  const label = basename(path).replace(/\.json$/iu, '')
  return label === '' || label === 'store' ? 'holographic' : label
}

export class HolographicStore {
  constructor(settings) {
    this.settings = settings
    this.path = settings.storePath
  }

  ensureIndex(cached) {
    if (cached.index === undefined) cached.index = buildSearchIndex(cached.facts)
    return cached.index
  }

  load() {
    return loadCachedFromPath(this.path)
  }

  status() {
    try {
      const cached = this.load()
      return {
        healthy: true,
        provider: 'holographic',
        name: storeLabel(this.path),
        dataPath: this.path,
        scoreSemantics: SCORE_SEMANTICS,
        defaultTrust: this.settings.defaultTrust,
        minTrust: this.settings.minTrust,
        stats: stats(cached.facts, this.path),
      }
    } catch (error) {
      return {
        healthy: false,
        provider: 'holographic',
        dataPath: this.path,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  search({ query, category, limit, minTrust } = {}) {
    const cached = this.load()
    const { facts } = cached
    const text = String(query ?? '')
    if (facts.length === 0) return { query: text, results: [], total: 0 }
    const index = this.ensureIndex(cached)
    const threshold = clampTrust(minTrust ?? this.settings.minTrust, this.settings.minTrust)
    const queryTerms = terms(text)
    const queryTermCount = queryTerms.size
    const queryLower = text.toLocaleLowerCase()
    const queryWords = new Set(queryLower.match(WORD) ?? [])
    const maxResults = Math.min(Math.max(Number(limit) || 10, 1), 50)
    const sharedCounts = new Int32Array(facts.length)
    for (const term of queryTerms) {
      const postings = index.searchPostings.get(term)
      if (postings === undefined) continue
      for (let k = 0; k < postings.length; k += 1) sharedCounts[postings[k]] = (sharedCounts[postings[k]] ?? 0) + 1
    }
    const candidates = []
    for (let position = 0; position < facts.length; position += 1) {
      const fact = facts[position]
      if (fact.trustScore < threshold || (category !== undefined && fact.category !== category)) continue
      const indexed = index.indexedFacts[position]
      const shared = sharedCounts[position] ?? 0
      const lexical = shared === 0 ? 0 : shared / (queryTermCount + indexed.searchTermCount - shared)
      const phrase = indexed.contentLower.includes(queryLower) ? 1 : 0
      const entity = matchesPreparedEntities(queryLower, queryWords, indexed.entityMatchers) ? 1 : 0
      const relevance = Math.max(lexical, phrase * 0.9, entity * 0.8)
      if (relevance > 0) candidates.push({ fact, score: relevance * fact.trustScore })
    }
    const results = topScored(candidates, maxResults)
    return { query: text, results: results.map(result => insight(result.fact, result.score)), total: results.length }
  }

  list({ query, category, limit, minTrust } = {}) {
    if (typeof query === 'string' && query.trim() !== '') {
      return this.search({ query, category, limit, ...(minTrust === undefined ? {} : { minTrust }) }).results
    }
    const cached = this.load()
    const threshold = clampTrust(minTrust ?? this.settings.minTrust, this.settings.minTrust)
    return cached.facts
      .filter(fact => fact.trustScore >= threshold && (category === undefined || fact.category === category))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .slice(0, Math.min(Math.max(Number(limit) || 200, 1), 1000))
      .map(fact => insight(fact))
  }

  graph({ limit = 500 } = {}) {
    const facts = this.list({ limit })
    const entities = [...new Set(facts.flatMap(fact => fact.entities ?? []))]
    return {
      nodes: [
        ...facts.map(fact => ({ ...fact, color: '#6574d9', kind: 'memory' })),
        ...entities.map(entity => ({ id: `entity:${encodeURIComponent(entity)}`, content: entity, color: '#2ecc71', kind: 'entity' })),
      ],
      edges: facts.flatMap(fact => (fact.entities ?? []).map(entity => ({
        sourceId: fact.id,
        targetId: `entity:${encodeURIComponent(entity)}`,
        label: 'entity',
        color: '#2ecc71',
        type: 'entity',
      }))),
      generatedAt: new Date().toISOString(),
    }
  }

  related(id, { limit = 20, minTrust } = {}) {
    const cached = this.load()
    const sourceIndex = cached.byId.get(id)
    if (sourceIndex === undefined) {
      return { id, found: false, results: [], hint: `unknown holographic fact: ${id}` }
    }
    const { facts } = cached
    const index = this.ensureIndex(cached)
    const source = facts[sourceIndex]
    const sourceIndexed = index.indexedFacts[sourceIndex]
    const sourceEntities = new Set(sourceIndexed.entitiesLower)
    const sourceTerms = terms(source.content)
    const sourceTermCount = sourceTerms.size
    const threshold = clampTrust(minTrust ?? this.settings.minTrust, this.settings.minTrust)
    const sharedTermCounts = new Int32Array(facts.length)
    for (const term of sourceTerms) {
      const postings = index.contentPostings.get(term)
      if (postings === undefined) continue
      for (let k = 0; k < postings.length; k += 1) sharedTermCounts[postings[k]] = (sharedTermCounts[postings[k]] ?? 0) + 1
    }
    const sharedEntityCounts = new Int32Array(facts.length)
    for (const entityLower of sourceEntities) {
      const postings = index.entityPostings.get(entityLower)
      if (postings === undefined) continue
      for (let k = 0; k < postings.length; k += 1) sharedEntityCounts[postings[k]] = (sharedEntityCounts[postings[k]] ?? 0) + 1
    }
    const candidates = []
    for (let position = 0; position < facts.length; position += 1) {
      if (position === sourceIndex) continue
      const sharedTerms = sharedTermCounts[position] ?? 0
      const sharedEntities = sharedEntityCounts[position] ?? 0
      if (sharedTerms === 0 && sharedEntities === 0) continue
      const fact = facts[position]
      if (fact.trustScore < threshold) continue
      const entityScore = sharedEntities === 0 ? 0 : Math.min(1, 0.5 + sharedEntities * 0.2)
      const termScore = sharedTerms === 0 ? 0 : sharedTerms / (sourceTermCount + index.indexedFacts[position].contentTermCount - sharedTerms)
      const score = Math.max(entityScore, termScore) * fact.trustScore
      if (score > 0) candidates.push({ fact, score })
    }
    const maxResults = Math.min(Math.max(Number(limit) || 20, 1), 50)
    return {
      id,
      found: true,
      source: insight(source),
      results: topScored(candidates, maxResults).map(result => insight(result.fact, result.score)),
    }
  }

  remember({ content, category, tags, entities, importance } = {}) {
    if (importance !== undefined && (!Number.isInteger(importance) || importance < 1 || importance > 5)) {
      throw new Error('importance must be an integer from 1 through 5')
    }
    const text = String(content ?? '')
    const trimmed = text.trim()
    if (trimmed === '') throw new Error('content must not be empty')
    const cached = this.load()
    const existing = cached.byContent.get(trimmed)
    if (existing !== undefined) {
      return {
        action: 'skipped',
        provider: 'holographic',
        id: existing.id,
        content: existing.content,
        summary: 'holographic already contains this fact',
      }
    }
    const now = new Date().toISOString()
    const fact = {
      id: `holo-${randomUUID()}`,
      content: trimmed,
      category: typeof category === 'string' && category.trim() !== '' ? category.trim() : 'general',
      tags: [...new Set((Array.isArray(tags) ? tags : []).map(tag => String(tag).trim()).filter(tag => tag !== ''))],
      entities: extractEntities(text, Array.isArray(entities) ? entities : []),
      trustScore: importance === undefined ? this.settings.defaultTrust : importance / 5,
      importance: importance ?? 3,
      createdAt: now,
      updatedAt: now,
    }
    const nextFacts = [...cached.facts, fact]
    saveToPath(this.path, { version: STORE_VERSION, facts: nextFacts }, cached, fact)
    return {
      action: 'stored',
      provider: 'holographic',
      id: fact.id,
      content: fact.content,
      trustScore: fact.trustScore,
      entities: fact.entities,
      summary: 'holographic stored the structured fact',
    }
  }

  forget(id) {
    const cached = this.load()
    if (!cached.byId.has(id)) throw new Error(`unknown holographic fact: ${id}`)
    const nextFacts = cached.facts.filter(fact => fact.id !== id)
    if (nextFacts.length === cached.facts.length) throw new Error(`unknown holographic fact: ${id}`)
    saveToPath(this.path, { version: STORE_VERSION, facts: nextFacts })
    return { action: 'deleted', provider: 'holographic', id, remaining: nextFacts.length }
  }
}

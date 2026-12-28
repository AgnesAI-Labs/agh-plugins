/**
 * Built-in model knowledge base and paste-ready declaration generator.
 *
 * Ported from the upstream host half. Each entry names the display levels a
 * model really offers and the endpoint wire value it accepts; levels not named
 * are treated as unsupported. The generator never writes configuration: it
 * returns the exact YAML block a user pastes into the active `models` list,
 * indentation-aware for the document it targets.
 */

/** Built-in entries. User entries (when supplied) take precedence. */
export const BUILTIN_ENTRIES = Object.freeze([
  {
    id: 'glm-5.2',
    provider: '*',
    model: 'glm-5.2',
    noteKey: 'glm52',
    efforts: { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high' },
    compat: { thinkingFormat: 'openai', supportsReasoningEffort: true },
  },
  {
    id: 'kimi-k3',
    provider: '*',
    model: 'kimi/kimi-k3',
    noteKey: 'kimiK3',
    efforts: { low: 'low', high: 'high', max: 'max' },
    compat: { thinkingFormat: 'openai', supportsReasoningEffort: true },
  },
  {
    id: 'kimi-k3-plain',
    provider: '*',
    model: 'kimi-k3',
    noteKey: 'kimiK3',
    efforts: { low: 'low', high: 'high', max: 'max' },
    compat: { thinkingFormat: 'openai', supportsReasoningEffort: true },
  },
])

/** Compile a knowledge-base pattern (`*` wildcard) to an anchored RegExp. */
function patternRegExp(pattern) {
  const escaped = String(pattern).replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '.*')
  return new RegExp(`^${escaped}$`, 'u')
}

/** Find the most specific matching entry; exact matches beat wildcards. */
export function matchEntry(entries, provider, model) {
  let best
  let bestScore = -1
  for (const entry of entries) {
    if (!patternRegExp(entry.provider).test(provider)) continue
    if (!patternRegExp(entry.model).test(model)) continue
    const score = (entry.provider.includes('*') ? 0 : 1) + (entry.model.includes('*') ? 0 : 1)
    if (score > bestScore) {
      bestScore = score
      best = entry
    }
  }
  return best
}

/** Display levels (non-null wire values) an entry offers, in declaration order. */
export function displayLevels(entry) {
  return Object.entries(entry.efforts)
    .filter(([, wire]) => wire !== null)
    .map(([level]) => level)
}

/** Whether a user-supplied entry is usable; one typo must not break matching. */
export function isUsableEntry(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  if (typeof value.id !== 'string' || typeof value.provider !== 'string' || typeof value.model !== 'string') return false
  if (typeof value.note !== 'undefined' && typeof value.note !== 'string') return false
  if (typeof value.efforts !== 'object' || value.efforts === null) return false
  for (const wire of Object.values(value.efforts)) if (wire !== null && typeof wire !== 'string') return false
  return true
}

/** The ordered knowledge base: user entries first, built-ins after. */
export function knowledgeOf(userEntries) {
  const user = Array.isArray(userEntries) ? userEntries.filter(isUsableEntry) : []
  return [...user, ...BUILTIN_ENTRIES]
}

/** Field block carrying the declared levels and compat under a `models` entry. */
export function fieldBlock(entry, modelIndent) {
  const fieldPrefix = ' '.repeat(modelIndent + 2)
  const valuePrefix = ' '.repeat(modelIndent + 4)
  const lines = [`${fieldPrefix}reasoningEfforts:`]
  for (const [level, wire] of Object.entries(entry.efforts)) {
    lines.push(`${valuePrefix}${level}: ${wire === null ? '' : JSON.stringify(wire)}`)
  }
  if (entry.compat !== undefined && Object.keys(entry.compat).length > 0) {
    lines.push(`${fieldPrefix}compat:`)
    if (entry.compat.thinkingFormat !== undefined) {
      lines.push(`${valuePrefix}thinkingFormat: ${JSON.stringify(entry.compat.thinkingFormat)}`)
    }
    if (entry.compat.supportsReasoningEffort !== undefined) {
      lines.push(`${valuePrefix}supportsReasoningEffort: ${String(entry.compat.supportsReasoningEffort)}`)
    }
  }
  return lines.join('\n')
}

/** Scalar fields a `models` entry may carry that this plugin round-trips. */
const ENTRY_SCALAR_KEYS = new Set(['id', 'name', 'contextWindow', 'maxTokens'])

/**
 * Serialize an existing entry's scalar fields at the document indentation.
 * `complete` is false when the entry carries fields that cannot be round-tripped;
 * the caller then falls back to insert-only mode so no user data is dropped.
 */
export function entryHead(existing, model, modelIndent) {
  const itemPrefix = ' '.repeat(modelIndent)
  const fieldPrefix = ' '.repeat(modelIndent + 2)
  if (existing === undefined) return { lines: [`${itemPrefix}- id: ${model}`], complete: true }
  const extra = Object.keys(existing).filter((key) => !ENTRY_SCALAR_KEYS.has(key))
  const lines = [`${itemPrefix}- id: ${typeof existing.id === 'string' ? existing.id : model}`]
  if (typeof existing.name === 'string' && existing.name.length > 0) {
    lines.push(`${fieldPrefix}name: ${JSON.stringify(existing.name)}`)
  }
  if (typeof existing.contextWindow === 'number') lines.push(`${fieldPrefix}contextWindow: ${existing.contextWindow}`)
  if (typeof existing.maxTokens === 'number') lines.push(`${fieldPrefix}maxTokens: ${existing.maxTokens}`)
  return { lines, complete: extra.length === 0 }
}

/** Localized generic template used when the knowledge base does not know a model. */
export function templateSnippet(modelIndent) {
  const fieldPrefix = ' '.repeat(modelIndent + 2)
  const valuePrefix = ' '.repeat(modelIndent + 4)
  return [
    `${fieldPrefix}reasoningEfforts:`,
    `${valuePrefix}low: "low"        # display level key -> endpoint wire value`,
    `${valuePrefix}high: "high"      # add or remove level keys this endpoint accepts`,
    `${fieldPrefix}# compat:`,
    `${fieldPrefix}#   thinkingFormat: "openai"`,
    `${fieldPrefix}#   supportsReasoningEffort: true`,
  ].join('\n')
}

/**
 * Caveat for gateways whose OpenAI-compatible endpoint rejects the `developer`
 * message role. Only the two Aliyun MaaS hosts observed to answer that way.
 */
export function endpointWarning(baseURL) {
  const value = String(baseURL ?? '')
  return value.includes('maas.aliyuncs.com') || value.includes('dashscope.aliyuncs.com') ? 'developerRole' : null
}

/**
 * Build one guidance result.
 *
 * @param {object} input
 * @param {string} input.provider route id
 * @param {string} input.model model id
 * @param {string[]} [input.declaredLevels] levels the directory currently exposes
 * @param {boolean} [input.userDeclared] whether the model is user-declared
 * @param {string} [input.baseURL] route base URL, for the endpoint caveat
 * @param {number} [input.modelIndent] indentation of the model list item
 * @param {object[]} [input.entries] user knowledge entries
 */
export function buildGuide(input) {
  const provider = String(input.provider ?? '')
  const model = String(input.model ?? '')
  const declaredLevels = Array.isArray(input.declaredLevels) ? input.declaredLevels : []
  const modelIndent = Number.isInteger(input.modelIndent) && input.modelIndent >= 0 ? input.modelIndent : 8
  const entries = knowledgeOf(input.entries)
  const entry = matchEntry(entries, provider, model)
  const expected = entry === undefined ? [] : displayLevels(entry)
  const builtIn = entry !== undefined && BUILTIN_ENTRIES.includes(entry)
  const userDeclared = input.userDeclared === true

  let reason = 'none'
  if (declaredLevels.length === 0) reason = 'missing'
  else if (expected.length > 0 && expected.some((level) => !declaredLevels.includes(level))) reason = 'mismatch'

  const head = entryHead(input.existing, model, modelIndent)
  const block = entry === undefined ? templateSnippet(modelIndent) : fieldBlock(entry, modelIndent)
  const snippet = head.complete && entry !== undefined ? `${head.lines.join('\n')}\n${block}` : block

  return {
    provider,
    model,
    levels: expected.length > 0 ? expected : declaredLevels.length > 0 ? declaredLevels : ['low', 'high'],
    expected,
    declaredLevels,
    matched: entry !== undefined,
    userDeclared,
    needsGuide: userDeclared && reason !== 'none',
    reason,
    mode: head.complete ? 'replace' : 'insert',
    entryHead: head.complete && entry !== undefined ? head.lines.join('\n') : null,
    fieldBlock: entry === undefined ? null : block,
    snippet,
    entryLine: `- id: ${model}`,
    entryPath: `providers.${provider || '<provider>'}.models`,
    modelIndent,
    noteKey: builtIn ? entry.noteKey ?? null : null,
    note: entry !== undefined && !builtIn ? entry.note ?? null : null,
    warning: endpointWarning(input.baseURL),
  }
}

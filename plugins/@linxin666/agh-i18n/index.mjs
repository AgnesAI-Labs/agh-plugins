/* Russian dictionary pack for AGH.
 *
 * The upstream package was a pure browser bundle: its host half was an empty
 * `apply()` and its client half registered one ru dictionary per family web
 * namespace into a web-client locale registry (`ctx.locale.register`), while
 * the host owned language selection and shell copy.
 *
 * AGH exposes no web-client locale registry (see agh-capabilities.json: only
 * the domain surfaces and `sdk_export:mcp_bridge`), so the same dictionary
 * data is carried here and served through the surfaces AGH does offer:
 *
 *   - `i18n_ru_translate` (tools): resolves one key through the source
 *     fallback chain namespace -> common -> en -> key and reports the layer.
 *   - `i18n_ru_namespaces` (tools): the namespace inventory with key counts.
 *   - `i18n_ru_parity` (tools): the maintenance gate - which source keys are
 *     missing from / extra to the ru dictionary, plus placeholder mismatches.
 *   - `i18n_ru_audit` (tools): the package's own consistency rules (non-empty
 *     string values, no CJK, no emoji, balanced {placeholder} braces).
 *   - `skills`: one bundled skill documents the namespaces and the contract.
 *
 * No language definition is added and no shared shell namespace is overridden.
 * Namespace ids and family package names carry the agh- prefix, and the copy
 * addresses AGH instead of the upstream product name.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const Kind = Symbol.for('TypeBox.Kind')

const RU_LOCALE = 'ru'
const SHARED_NAMESPACE = 'common'
const CJK_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/
const EMOJI_RE = /\p{Extended_Pictographic}/u
const PLACEHOLDER_RE = /\{([A-Za-z0-9_.-]+)\}/g
const MAX_REPORTED = 50

/* ------------------------------------------------------------------ */
/* Schemas                                                             */
/* ------------------------------------------------------------------ */

const str = (description) => ({ [Kind]: 'String', type: 'string', description })
const arrayOfStrings = (description) => ({
  [Kind]: 'Array',
  type: 'array',
  description,
  items: { [Kind]: 'String', type: 'string' },
})

function obj(properties, required = []) {
  return { [Kind]: 'Object', type: 'object', properties, required, additionalProperties: false }
}

const TEXT = (text) => ({ content: [{ type: 'text', text }] })
const FAIL = (text) => ({ content: [{ type: 'text', text }], isError: true })
const META = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }

/* ------------------------------------------------------------------ */
/* Data                                                                */
/* ------------------------------------------------------------------ */

function readJson(relativePath, fallback) {
  try {
    return JSON.parse(readFileSync(join(ROOT, relativePath), 'utf8'))
  } catch {
    return fallback
  }
}

const state = { loaded: false, ru: {}, en: {} }

function dictionaries() {
  if (!state.loaded) {
    state.ru = readJson(join('dictionaries', 'ru.json'), {})
    state.en = readJson(join('dictionaries', 'en.json'), {})
    state.loaded = true
  }
  return state
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function lookupIn(dict, key) {
  if (!isPlainObject(dict)) return undefined
  return typeof dict[key] === 'string' ? dict[key] : undefined
}

/** Source lookup order: namespace -> common -> en -> key, one key at a time. */
function resolveKey(namespace, key) {
  const { ru, en } = dictionaries()
  const layers = [
    [`ru:${namespace}`, ru[namespace]],
    [`ru:${SHARED_NAMESPACE}`, ru[SHARED_NAMESPACE]],
    ['en', en],
  ]
  for (const [layer, dict] of layers) {
    const hit = lookupIn(dict, key)
    if (hit !== undefined) return { text: hit, layer }
  }
  return { text: key, layer: 'key' }
}

function namespaceRows() {
  const { ru } = dictionaries()
  return Object.keys(ru)
    .sort()
    .map((namespace) => ({ namespace, keys: Object.keys(ru[namespace] ?? {}).length }))
}

function placeholderNames(value) {
  const names = []
  PLACEHOLDER_RE.lastIndex = 0
  let match
  while ((match = PLACEHOLDER_RE.exec(value)) !== null) names.push(match[1])
  return names.sort()
}

function countEntries() {
  const { ru } = dictionaries()
  return Object.values(ru).reduce((sum, dict) => sum + Object.keys(dict ?? {}).length, 0)
}

/* ------------------------------------------------------------------ */
/* Plugin                                                              */
/* ------------------------------------------------------------------ */

function applyPlugin(ctx) {
  dictionaries()

  ctx.tools.register({
    name: 'i18n_ru_translate',
    description:
      'Resolve one family dictionary key to its Russian copy through the fallback chain namespace -> common -> en -> key, and report which layer produced the text.',
    parameters: obj(
      {
        namespace: str('Family namespace id, e.g. task-board'),
        key: str('Dictionary key, e.g. board.empty'),
      },
      ['namespace', 'key'],
    ),
    meta: META,
    async execute(args = {}) {
      const namespace = typeof args.namespace === 'string' ? args.namespace.trim() : ''
      const key = typeof args.key === 'string' ? args.key.trim() : ''
      if (!namespace || !key) return FAIL('i18n_ru_translate needs both namespace and key.')
      const { ru } = dictionaries()
      const resolved = resolveKey(namespace, key)
      const covered = isPlainObject(ru[namespace])
      const head = covered
        ? `ru/${namespace} ${key} -> ${resolved.text}`
        : `namespace "${namespace}" is not carried by this pack; resolved through ${resolved.layer}`
      return TEXT(`${head}\nnamespace carried: ${covered ? 'yes' : 'no'}\nlayer: ${resolved.layer}\nvalue: ${resolved.text}`)
    },
  })

  ctx.tools.register({
    name: 'i18n_ru_namespaces',
    description: 'List the family namespaces carried by this Russian dictionary pack with their key counts.',
    parameters: obj({}),
    meta: META,
    async execute() {
      const rows = namespaceRows()
      const lines = rows.map((row) => `${row.namespace}: ${row.keys} keys`)
      return TEXT(`locale: ${RU_LOCALE}\nnamespaces: ${rows.length}\nkeys: ${countEntries()}\n\n${lines.join('\n')}`)
    },
  })

  ctx.tools.register({
    name: 'i18n_ru_parity',
    description:
      'Maintenance gate: compare a family package key list with the carried ru dictionary and report missing keys, extra keys and placeholder-name mismatches. Pass entries as "key=value" strings to compare placeholder names as well.',
    parameters: obj(
      {
        namespace: str('Family namespace id, e.g. pet'),
        keys: arrayOfStrings('Source package keys that must be mirrored in ru'),
        entries: arrayOfStrings('Optional source entries as "key=value" lines; used to compare {placeholder} names'),
      },
      ['namespace', 'keys'],
    ),
    meta: META,
    async execute(args = {}) {
      const namespace = typeof args.namespace === 'string' ? args.namespace.trim() : ''
      if (!namespace) return FAIL('i18n_ru_parity needs a namespace.')
      const { ru } = dictionaries()
      const dict = ru[namespace]
      if (!isPlainObject(dict)) {
        const known = Object.keys(ru).sort().join(', ')
        return FAIL(`namespace "${namespace}" is not carried by this pack. Covered namespaces: ${known}`)
      }
      const keys = Array.isArray(args.keys)
        ? args.keys.filter((key) => typeof key === 'string' && key.trim() !== '').map((key) => key.trim())
        : []
      if (keys.length === 0) {
        return TEXT(
          `namespace: ${namespace}\nru keys: ${Object.keys(dict).length}\npass the source key list in "keys" to check parity`,
        )
      }
      const sourceValues = new Map()
      if (Array.isArray(args.entries)) {
        for (const entry of args.entries) {
          if (typeof entry !== 'string') continue
          const split = entry.indexOf('=')
          if (split <= 0) continue
          sourceValues.set(entry.slice(0, split).trim(), entry.slice(split + 1))
        }
      }
      const missing = []
      const mismatch = []
      for (const key of keys) {
        const ruValue = dict[key]
        if (typeof ruValue !== 'string' || ruValue.trim() === '') {
          missing.push(key)
          continue
        }
        if (sourceValues.has(key)) {
          const expected = placeholderNames(sourceValues.get(key)).join(',')
          const actual = placeholderNames(ruValue).join(',')
          if (expected !== actual) mismatch.push(`${key} (source: {${expected}} / ru: {${actual}})`)
        }
      }
      const wanted = new Set(keys)
      const extra = Object.keys(dict).filter((key) => !wanted.has(key))
      const lines = [
        `namespace: ${namespace}`,
        `source keys: ${keys.length}`,
        `ru keys: ${Object.keys(dict).length}`,
        `missing: ${missing.length}${missing.length ? `\n  ${missing.slice(0, MAX_REPORTED).join('\n  ')}` : ''}`,
        `extra: ${extra.length}${extra.length ? `\n  ${extra.slice(0, MAX_REPORTED).join('\n  ')}` : ''}`,
        `placeholder mismatches: ${mismatch.length}${mismatch.length ? `\n  ${mismatch.slice(0, MAX_REPORTED).join('\n  ')}` : ''}`,
        `placeholder comparison: ${sourceValues.size > 0 ? `${sourceValues.size} source value(s)` : 'not requested (pass "entries")'}`,
      ]
      return TEXT(lines.join('\n'))
    },
  })

  ctx.tools.register({
    name: 'i18n_ru_audit',
    description:
      'Audit the bundled ru dictionaries: non-empty string values, no CJK or fullwidth punctuation, no emoji, and balanced {placeholder} braces.',
    parameters: obj({}),
    meta: META,
    async execute() {
      const { ru } = dictionaries()
      const violations = []
      let entries = 0
      for (const [namespace, dict] of Object.entries(ru)) {
        if (!isPlainObject(dict)) {
          violations.push(`${namespace}: not a dictionary object`)
          continue
        }
        const keys = Object.keys(dict)
        if (keys.length === 0) violations.push(`${namespace}: empty namespace`)
        for (const [key, value] of Object.entries(dict)) {
          entries += 1
          const label = `${namespace}:${key}`
          if (typeof value !== 'string') {
            violations.push(`${label}: value is not a string`)
            continue
          }
          if (value.trim() === '') violations.push(`${label}: empty value`)
          if (CJK_RE.test(value)) violations.push(`${label}: carries CJK or fullwidth punctuation`)
          if (EMOJI_RE.test(value)) violations.push(`${label}: carries emoji`)
          const open = (value.match(/\{/g) ?? []).length
          const close = (value.match(/\}/g) ?? []).length
          if (open !== close) violations.push(`${label}: unbalanced {placeholder} braces`)
          if (/\{\s*\}/.test(value)) violations.push(`${label}: empty {placeholder}`)
        }
      }
      const head = `namespaces: ${Object.keys(ru).length}\nentries: ${entries}\nviolations: ${violations.length}`
      if (violations.length === 0) return TEXT(`${head}\nall ru dictionaries are consistent`)
      const shown = violations.slice(0, MAX_REPORTED)
      const more = violations.length > shown.length ? `\n... ${violations.length - shown.length} more` : ''
      return TEXT(`${head}\n${shown.join('\n')}${more}`)
    },
  })

  ctx.skills.register({
    name: 'ru-dictionary-maintenance',
    description:
      'How the AGH family Russian dictionary pack is organised, how lookup falls back to English, and the parity rules a contributor follows when a source package adds or changes a key.',
    body: readFileSync(join(ROOT, 'skills', 'ru-dictionary-maintenance', 'SKILL.md'), 'utf8'),
  })
}

export const main = { name: 'agh-i18n', apply: applyPlugin }

/* Russian dictionary pack for AGH.
 *
 * The upstream package was a pure browser bundle: its host half was an empty
 * `apply()` and its client half registered one ru dictionary per family web
 * namespace into a web-client locale registry (`ctx.locale.register`), with
 * language selection and shell copy owned by the host.
 *
 * AGH exposes no web-client locale registry (see agh-capabilities.json: only
 * the domain surfaces and `sdk_export:mcp_bridge`), so the same dictionary
 * data is carried here and served through the surfaces AGH does offer:
 *
 *   - `i18n_ru_translate` (tools): resolves one key through the source
 *     fallback chain namespace -> common -> en -> key and reports the layer.
 *   - `i18n_ru_namespaces` (tools): the namespace inventory with key counts.
 *   - `i18n_ru_parity` (tools): the maintenance gate - which keys of a source
 *     package are missing from / extra to the ru dictionary.
 *   - `i18n_ru_audit` (tools): the package's own consistency rules (non-empty
 *     string values, no CJK, no emoji, balanced {placeholder} braces).
 *   - `skills`: one bundled skill documents the namespaces and the contract.
 *
 * No language definition is added and no official shell namespace is
 * overridden. Namespace ids and family package names carry the agh- prefix,
 * and the copy addresses AGH instead of the upstream product name.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const Kind = Symbol.for('TypeBox.Kind')

const RU_LOCALE = 'ru'
const EN_FALLBACK_NAMESPACE = 'common'
const CJK_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/
const EMOJI_RE = /\p{Extended_Pictographic}/u

/* ------------------------------------------------------------------ */
/* Schemas                                                             */
/* ------------------------------------------------------------------ */

const str = (options = {}) => ({ [Kind]: 'String', type: 'string', ...options })
const arrayOfStrings = (options = {}) => ({ [Kind]: 'Array', type: 'array', items: str(), ...options })

function obj(properties, required = []) {
  return { [Kind]: 'Object', type: 'object', properties, required, additionalProperties: false }
}

const TEXT = (text) => ({ content: [{ type: 'text', text }] })
const FAIL = (text) => ({ content: [{ type: 'text', text }], isError: true })

/* ------------------------------------------------------------------ */
/* Data                                                                */
/* ------------------------------------------------------------------ */

function readJson(relativePath) {
  return JSON.parse(readFileSync(join(ROOT, relativePath), 'utf8'))
}

function loadDictionaries() {
  const ru = readJson(join('dictionaries', 'ru.json'))
  let en = {}
  try {
    en = readJson(join('dictionaries', 'en.json'))
  } catch {
    en = {}
  }
  return { ru, en }
}

const dictState = { loaded: null }

function dictionaries() {
  if (!dictState.loaded) dictState.loaded = loadDictionaries()
  return dictState.loaded
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Source lookup order: namespace -> common -> en -> key. */
function resolveKey(namespace, key) {
  const { ru, en } = dictionaries()
  const layers = [
    { layer: `ru:${namespace}`, dict: ru[namespace] },
    { layer: `ru:${EN_FALLBACK_NAMESPACE}`, dict: ru[EN_FALLBACK_NAMESPACE] },
    { layer: 'en', dict: en },
  ]
  for (const entry of layers) {
    if (isPlainObject(entry.dict) && typeof entry.dict[key] === 'string') {
      return { text: entry.dict[key], layer: entry.layer }
    }
  }
  return { text: key, layer: 'key' }
}

function namespaceRows() {
  const { ru } = dictionaries()
  return Object.keys(ru)
    .sort()
    .map((namespace) => ({ namespace, keys: Object.keys(ru[namespace] || {}).length }))
}

function placeholderNames(value) {
  const names = []
  const re = /\{([A-Za-z0-9_.-]+)\}/g
  let match
  while ((match = re.exec(value)) !== null) names.push(match[1])
  return names.sort()
}

/* ------------------------------------------------------------------ */
/* Plugin                                                              */
/* ------------------------------------------------------------------ */

function applyPlugin(ctx) {
  const { ru } = dictionaries()

  ctx.tools.register({
    name: 'i18n_ru_translate',
    description:
      'Resolve one family dictionary key to its Russian copy through the fallback chain namespace -> common -> en -> key, and report which layer produced the text.',
    parameters: obj({ namespace: str({ description: 'Family namespace id, e.g. task-board' }), key: str({ description: 'Dictionary key, e.g. board.empty' }) }, [
      'namespace',
      'key',
    ]),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute(args = {}) {
      const namespace = typeof args.namespace === 'string' ? args.namespace.trim() : ''
      const key = typeof args.key === 'string' ? args.key.trim() : ''
      if (!namespace || !key) return FAIL('i18n_ru_translate needs both namespace and key.')
      const resolved = resolveKey(namespace, key)
      const covered = isPlainObject(ru[namespace])
      const head = covered
        ? `ru/${namespace} ${key} -> ${resolved.text}`
        : `namespace "${namespace}" is not carried by this pack; resolved through ${resolved.layer}`
      return TEXT(`${head}\nlayer: ${resolved.layer}\nvalue: ${resolved.text}`)
    },
  })

  ctx.tools.register({
    name: 'i18n_ru_namespaces',
    description: 'List the family namespaces carried by this Russian dictionary pack with their key counts.',
    parameters: obj({}),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute() {
      const rows = namespaceRows()
      const total = rows.reduce((sum, row) => sum + row.keys, 0)
      const lines = rows.map((row) => `${row.namespace}: ${row.keys} keys`)
      return TEXT(`locale: ${RU_LOCALE}\nnamespaces: ${rows.length}\nkeys: ${total}\n\n${lines.join('\n')}`)
    },
  })

  ctx.tools.register({
    name: 'i18n_ru_parity',
    description:
      'Maintenance gate: compare a family package key list with the carried ru dictionary and report missing keys, extra keys and placeholder-name mismatches.',
    parameters: obj(
      {
        namespace: str({ description: 'Family namespace id, e.g. pet' }),
        keys: arrayOfStrings({ description: 'Source package keys that must be mirrored in ru' }),
        source: obj({}, []),
      },
      ['namespace', 'keys'],
    ),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute(args = {}) {
      const namespace = typeof args.namespace === 'string' ? args.namespace.trim() : ''
      const keys = Array.isArray(args.keys) ? args.keys.filter((key) => typeof key === 'string' && key.trim()) : []
      if (!namespace) return FAIL('i18n_ru_parity needs a namespace.')
      const dict = ru[namespace]
      if (!isPlainObject(dict)) {
        const known = Object.keys(ru).sort().join(', ')
        return FAIL(`namespace "${namespace}" is not carried by this pack. Covered namespaces: ${known}`)
      }
      if (keys.length === 0) {
        return TEXT(`namespace ${namespace}: ${Object.keys(dict).length} ru keys carried; pass the source key list to check parity.`)
      }
      const source = isPlainObject(args.source) ? args.source : {}
      const missing = []
      const mismatch = []
      for (const key of keys) {
        const ruValue = dict[key]
        if (typeof ruValue !== 'string' || ruValue.trim() === '') {
          missing.push(key)
          continue
        }
        const sourceValue = typeof source[key] === 'string' ? source[key] : null
        if (sourceValue !== null) {
          const expected = placeholderNames(sourceValue).join(',')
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
        `missing: ${missing.length}${missing.length ? `\n  ${missing.join('\n  ')}` : ''}`,
        `extra: ${extra.length}${extra.length ? `\n  ${extra.join('\n  ')}` : ''}`,
        `placeholder mismatches: ${mismatch.length}${mismatch.length ? `\n  ${mismatch.join('\n  ')}` : ''}`,
      ]
      return TEXT(lines.join('\n'))
    },
  })

  ctx.tools.register({
    name: 'i18n_ru_audit',
    description:
      'Audit the bundled ru dictionaries: non-empty string values, no CJK, no emoji, and balanced {placeholder} braces.',
    parameters: obj({}),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute() {
      const { ru } = dictionaries()
      const violations = []
      let entries = 0
      for (const [namespace, dict] of Object.entries(ru)) {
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
      const namespaces = Object.keys(ru).length
      const head = `namespaces: ${namespaces}\nentries: ${entries}\nviolations: ${violations.length}`
      if (violations.length === 0) return TEXT(`${head}\nall ru dictionaries are consistent`)
      return TEXT(`${head}\n${violations.slice(0, 50).join('\n')}`)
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

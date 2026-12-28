import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildGuide, displayLevels, matchEntry, BUILTIN_ENTRIES, fieldBlock } from '../knowledge.mjs'

test('known model maps to its declared levels and exact wire block', () => {
  const guide = buildGuide({ provider: 'custom', model: 'glm-5.2', declaredLevels: [], modelIndent: 8 })
  assert.equal(guide.matched, true)
  assert.deepEqual(guide.levels, ['minimal', 'low', 'medium', 'high'])
  assert.equal(guide.mode, 'replace')
  assert.match(guide.snippet, /^ {8}- id: glm-5\.2$/mu)
  assert.match(guide.snippet, /^ {10}reasoningEfforts:$/mu)
  assert.match(guide.snippet, /^ {12}high: "high"$/mu)
  assert.match(guide.snippet, /^ {10}compat:$/mu)
  assert.equal(guide.reason, 'missing')
})

test('unknown model gets the commented template only', () => {
  const guide = buildGuide({ provider: 'custom', model: 'acme-9', declaredLevels: ['low'] })
  assert.equal(guide.matched, false)
  assert.equal(guide.entryHead, null)
  assert.equal(guide.fieldBlock, null)
  assert.match(guide.snippet, /reasoningEfforts:/u)
  assert.match(guide.snippet, /# compat:/u)
  assert.doesNotMatch(guide.snippet, /\n- id: acme-9/u)
})

test('indentation follows the target document', () => {
  const block = fieldBlock(BUILTIN_ENTRIES[0], 10)
  assert.match(block, /^ {12}reasoningEfforts:$/mu)
  assert.match(block, /^ {14}minimal: "minimal"$/mu)
})

test('mismatch and developer-role caveat are reported', () => {
  const guide = buildGuide({
    provider: 'aliyun',
    model: 'kimi-k3',
    declaredLevels: ['low'],
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    userDeclared: true,
  })
  assert.equal(guide.reason, 'mismatch')
  assert.equal(guide.needsGuide, true)
  assert.equal(guide.warning, 'developerRole')
  assert.deepEqual(guide.expected, ['low', 'high', 'max'])
})

test('exact provider patterns beat wildcards and built-ins stay unflagged', () => {
  const entry = matchEntry(
    [{ id: 'mine', provider: 'custom', model: 'glm-5.2', efforts: { low: 'low' } }, ...BUILTIN_ENTRIES],
    'custom',
    'glm-5.2',
  )
  assert.equal(entry.id, 'mine')
  assert.deepEqual(displayLevels(entry), ['low'])
})

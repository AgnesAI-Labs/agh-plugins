import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_FACTS,
  MAX_FACT_CHARS,
  applyFactEntry,
  buildDispatchBrief,
  effectivePagedToolPatterns,
  renderLedgerField,
  renderWorkingContext,
  sanitizeConfig,
  sessionTag,
} from '../index.mjs'

test('pins, dedupes, tags and revokes facts', () => {
  let state = []
  state = applyFactEntry(state, { fact: '用户要求 TypeScript strict，禁用 any', tag: 'constraints' }).facts
  assert.equal(state.length, 1)
  assert.equal(state[0].tag, 'constraints')

  const duplicate = applyFactEntry(state, { fact: '用户要求 TypeScript strict，禁用 any' })
  assert.equal(duplicate.outcome.kind, 'duplicate')
  assert.equal(duplicate.facts.length, 1)

  const revoked = applyFactEntry(state, { revoke: 'constraints' })
  assert.equal(revoked.outcome.kind, 'revoked')
  assert.equal(revoked.facts.length, 0)

  assert.equal(applyFactEntry(state, { fact: '   ' }).outcome.kind, 'invalid')
})

test('caps fact length and keeps the newest twelve', () => {
  let state = []
  for (let index = 0; index < MAX_FACTS + 3; index += 1) {
    state = applyFactEntry(state, { fact: `fact ${index}` }).facts
  }
  assert.equal(state.length, MAX_FACTS)
  assert.equal(state[0].text, 'fact 3')

  const long = applyFactEntry([], { fact: 'x'.repeat(MAX_FACT_CHARS + 40) })
  assert.equal(long.facts[0].text.length, MAX_FACT_CHARS)
})

test('renders the working-context line', () => {
  const facts = [{ text: 'pin A', tag: 'constraints' }, { text: 'pin B' }]
  assert.equal(renderLedgerField(facts), 'key facts: pin A [constraints] ; pin B')
  assert.equal(renderLedgerField([]), undefined)
  const line = renderWorkingContext(facts, sanitizeConfig({ presentation: 'native' }))
  assert.match(line, /^key facts: pin A \[constraints\] ; pin B · mode: anchored · presentation: native/)
})

test('normalizes legacy and invalid config values', () => {
  const config = sanitizeConfig({ presentation: 'both', idleReclaimSteps: -1, pagedToolPatterns: ' mcp__*, ssh_* ' })
  assert.equal(config.presentation, 'ptc')
  assert.equal(config.idleReclaimSteps, 0)
  assert.deepEqual(effectivePagedToolPatterns(config), ['mcp__*', 'ssh_*'])
  assert.ok(effectivePagedToolPatterns(sanitizeConfig({})).includes('browser_*'))
})

test('builds an R5 delta brief and names missing slots', () => {
  const full = buildDispatchBrief({
    goal: 'Add login rate limiting',
    boundary: 'src/auth/** only',
    acceptance: '300 req/min per IP plus a unit test',
    evidence: 'test output and a curl trace',
    sourcePointers: 'src/auth/login.ts',
  })
  assert.deepEqual(full.missing, [])
  assert.match(full.text, /- Goal: Add login rate limiting/)
  assert.match(full.text, /- Source pointers: src\/auth\/login\.ts/)
  const listed = buildDispatchBrief({
    goal: 'g',
    boundary: 'b',
    acceptance: 'a',
    evidence: 'e',
    sourcePointers: ['src/a.ts', 'src/b.ts'],
  })
  assert.match(listed.text, /- Source pointers:\n {2}- src\/a\.ts\n {2}- src\/b\.ts/)
  assert.match(full.text, /Report status: ready \| hand_back/)

  const partial = buildDispatchBrief({ goal: 'x', boundary: 'y', acceptance: 'z' })
  assert.deepEqual(partial.missing, ['Source pointers', 'Evidence'])
  assert.match(partial.text, /<missing — 回报必须附带的证据形式>/)
})

test('session tags are stable and short', () => {
  assert.equal(sessionTag('session-a'), sessionTag('session-a'))
  assert.notEqual(sessionTag('session-a'), sessionTag('session-b'))
  assert.equal(sessionTag('session-a').length, 6)
})

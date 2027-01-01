import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { HolographicStore, readSettings, resolveStorePath } from '../lib/store.mjs'
import { topScored } from '../lib/top-scored.mjs'

const directories = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function fixture(settings = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agh-holographic-'))
  directories.push(dataDir)
  const storePath = join(dataDir, 'facts', 'memory.json')
  mkdirSync(join(dataDir, 'facts'), { recursive: true })
  const store = new HolographicStore({ storePath, defaultTrust: 0.7, minTrust: 0.3, ...settings })
  return { dataDir, storePath, store, facts: () => JSON.parse(readFileSync(storePath, 'utf8')).facts }
}

describe('holographic store', () => {
  it('resolves the default, relative and absolute store path', () => {
    const env = { AGH_HOME: '/tmp/agh-home' }
    strictEqual(resolveStorePath('', env), '/tmp/agh-home/state/holographic/store.json')
    strictEqual(resolveStorePath('custom/facts.json', env), '/tmp/agh-home/state/custom/facts.json')
    strictEqual(resolveStorePath('/abs/facts.json', env), '/abs/facts.json')
    deepStrictEqual(readSettings({}), { storePath: resolveStorePath(undefined, {}), defaultTrust: 0.5, minTrust: 0.3 })
  })

  it('preserves exact Jaccard scores for unequal token sets and Unicode', () => {
    const { store } = fixture({ defaultTrust: 1, minTrust: 0 })
    store.remember({ content: 'alpha gamma delta' })
    store.remember({ content: '存储 查询' })
    deepStrictEqual(store.search({ query: 'alpha beta' }).results.map(row => row.score), [1 / 4])
    deepStrictEqual(store.search({ query: 'alpha beta gamma delta epsilon' }).results.map(row => row.score), [3 / 5])
    deepStrictEqual(store.search({ query: '存储 beta' }).results.map(row => row.score), [3 / 7])
    deepStrictEqual(store.search({ query: 'unknown terms' }).results, [])
    deepStrictEqual(store.search({ query: '' }).results.map(row => row.score), [0.9, 0.9])
  })

  it('stores facts with trust, entities, graph projection, related recall and hard forget', () => {
    const { storePath, store, facts } = fixture()
    const first = store.remember({
      content: 'TypeScript service uses SQLite for durable state.',
      category: 'decision',
      tags: ['architecture'],
      entities: ['TypeScript', 'SQLite'],
    })
    const second = store.remember({
      content: 'SQLite backups run daily before deployment.',
      category: 'fact',
      entities: ['SQLite'],
    })
    strictEqual(first.action, 'stored')
    ok(first.id.startsWith('holo-'))
    strictEqual(store.remember({ content: 'TypeScript service uses SQLite for durable state.' }).action, 'skipped')
    deepStrictEqual(store.search({ query: 'TypeScript storage', limit: 5 }).results.map(row => row.id), [first.id])
    deepStrictEqual(store.related(first.id).results.map(row => row.id), [second.id])
    const graph = store.graph()
    ok(graph.nodes.some(node => node.id === 'entity:SQLite' && node.kind === 'entity'))
    ok(graph.edges.some(edge => edge.sourceId === first.id && edge.targetId === 'entity:SQLite'))
    const status = store.status()
    strictEqual(status.healthy, true)
    strictEqual(status.stats.totalInsights, 2)
    strictEqual(status.stats.edgeCount, 3)
    strictEqual(status.stats.dbSizeBytes, statSync(storePath).size)
    strictEqual(statSync(storePath).mode & 0o777, 0o600)
    strictEqual(store.forget(first.id).action, 'deleted')
    strictEqual(store.list({}).length, 1)
    strictEqual(facts().length, 1)
  })

  it('matches short entities on whole-token boundaries', () => {
    const { store } = fixture({ defaultTrust: 1, minTrust: 0 })
    store.remember({ content: 'Go service powers the UI and AI workflow.', entities: ['Go', 'UI', 'AI'] })
    deepStrictEqual(store.search({ query: 'going to build an idea' }).results, [])
    const matched = store.search({ query: 'deploy Go with UI and AI' })
    strictEqual(matched.results.length, 1)
    strictEqual(matched.results[0].score, 0.8)
  })

  it('applies importance, the trust floor and rejects invalid importance without writing', () => {
    const { store, facts } = fixture({ minTrust: 0.5 })
    const low = store.remember({ content: 'Release checklist low', importance: 1, entities: ['Release'] })
    const high = store.remember({ content: 'Release checklist high', importance: 5, entities: ['Release'] })
    store.remember({ content: 'Release checklist default', entities: ['Release'] })
    deepStrictEqual(facts().map(row => row.trustScore), [0.2, 1, 0.7])
    ok(!store.search({ query: 'Release' }).results.some(row => row.id === low.id))
    ok(!store.list({}).some(row => row.id === low.id))
    ok(!store.related(high.id).results.some(row => row.id === low.id))
    strictEqual(store.list({}).find(row => row.id === high.id).importance, 5)
    for (const importance of [0, 6, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      let error
      try {
        store.remember({ content: 'Invalid fact', importance })
      } catch (caught) {
        error = caught
      }
      ok(error instanceof Error)
      ok(error.message.includes('importance'))
    }
    strictEqual(facts().length, 3)
  })

  it('keeps legacy trust values and original facts intact when appending', () => {
    const { storePath, store, facts } = fixture()
    store.remember({ content: 'Legacy fact', importance: 5 })
    const legacy = facts()
    delete legacy[0].importance
    writeFileSync(storePath, JSON.stringify({ version: 1, facts: legacy }))
    store.remember({ content: 'New fact', importance: 3 })
    const next = facts()
    deepStrictEqual(next[0], legacy[0])
    strictEqual(next[1].importance, 3)
    strictEqual(next[1].trustScore, 0.6)
  })

  it('reports a malformed store instead of overwriting it', () => {
    const { storePath, store } = fixture()
    writeFileSync(storePath, '{"version":2,"facts":[]}')
    strictEqual(store.status().healthy, false)
    ok(store.status().error.includes('invalid holographic fact store'))
  })
})

describe('bounded score selection', () => {
  it('matches a stable full sort across sizes, ties and limits', () => {
    for (const size of [0, 1, 10, 64, 65, 100, 1000]) {
      for (const scores of [
        Array.from({ length: size }, (_, index) => index),
        Array.from({ length: size }, (_, index) => size - index),
        Array.from({ length: size }, (_, index) => (index * 37) % 11),
        Array.from({ length: size }, () => 0.5),
      ]) {
        const values = scores.map((score, id) => ({ score, id }))
        for (const limit of [0, 1, 2, 10, 20, 50, 99, 1001, 3.5, Number.NaN, Number.POSITIVE_INFINITY]) {
          deepStrictEqual(topScored([...values], limit), [...values].sort((a, b) => b.score - a.score).slice(0, limit))
        }
      }
    }
  })
})

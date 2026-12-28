/* Workbench market surface — host half.
 *
 * Upstream this package is a desktop host plugin: it publishes HTTP routes consumed by a
 * bundled browser module and mutates the desktop Profile through a host plugin manager.
 * AGH exposes tools and view slots instead of host HTTP routes, so the conversion keeps the
 * full durable product behaviour behind AGH tools and reuses the upstream modules:
 * catalog validation/caching, the revision-guarded state store with ID migration, submission
 * status, and local package inspection. Package activation stays with the AGH host itself.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCatalogReader } from './lib/catalog.mjs'
import { createStateStore } from './lib/state.mjs'
import { isLocalWorkbenchId, isRepositoryWorkbenchId } from './lib/identity.mjs'
import { readSubmissionStatus } from './lib/submission-status.mjs'
import { resolveInstallTarget } from './lib/market-install.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const str = (options = {}) => ({ [Kind]: 'String', type: 'string', ...options })
const num = (options = {}) => ({ [Kind]: 'Number', type: 'number', ...options })
const bool = (options = {}) => ({ [Kind]: 'Boolean', type: 'boolean', ...options })
const obj = (properties = {}, required = []) => ({ [Kind]: 'Object', type: 'object', properties, required, additionalProperties: false })

const text = (value) => ({ content: [{ type: 'text', text: String(value) }] })
const failure = (value) => ({ content: [{ type: 'text', text: String(value) }], isError: true })
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const dataRoot = () => join(process.env.AGH_HOME || join(process.env.HOME || process.cwd(), '.agh'), 'agh-desktop-workbenches')
const workbenchRoot = () => dataRoot()

function catalogReader() {
  return createCatalogReader({
    fetch: globalThis.fetch,
    cachePath: join(dataRoot(), 'workbench-catalog-cache.json'),
    onWarning: () => {},
  })
}

async function loadCatalog(options = {}) {
  const result = await catalogReader()(options)
  if (!result?.catalog) throw new Error('No workbench catalog is cached yet.')
  return result
}

const summarizeCatalog = ({ catalog }) => [
  `Workbench market catalog: ${catalog.workbenches.length} entries in ${catalog.categories.length} categories.`,
  ...catalog.workbenches.map((entry) => `${entry.name} (${entry.id}) v${entry.version} · ${entry.category} · ${entry.license}`),
].join('\n')

const summarizeState = ({ revision, state }, present) => present ? [
  `Workbench state revision ${revision}: ${state.added.length} added, ${state.pinned.length} pinned, ${state.favorites.length} favorite.`,
  `Active workbench: ${state.active ?? 'none'}.`,
  `Session bindings: ${Object.keys(state.sessionBindings).length}; recent sessions: ${Object.keys(state.recentSessions).length}; notes: ${Object.keys(state.notes).length}.`,
  ...(state.added.length ? [`Added: ${state.added.join(', ')}`] : []),
  ...(state.pinned.length ? [`Pinned: ${state.pinned.join(', ')}`] : []),
].join('\n') : 'No workbench state is stored for this home yet. Use workbench_state_write to add a first workbench.'

class MutationError extends Error {}
const assertWorkbenchId = (id, label) => {
  if (!isRepositoryWorkbenchId(id) && !isLocalWorkbenchId(id)) throw new MutationError(`${label} must be a repository owner/repo identity or a canonical local:<package> identity.`)
}
const unique = (list, label) => {
  if (!Array.isArray(list)) throw new MutationError(`${label} must be an array of workbench IDs.`)
  for (const id of list) assertWorkbenchId(id, `${label} entry`)
  return [...new Set(list)]
}

function applyMutations(state, args) {
  const next = structuredClone(state)
  for (const id of unique(args.add ?? [], 'add')) if (!next.added.includes(id)) next.added.push(id)
  for (const id of unique(args.remove ?? [], 'remove')) {
    next.added = next.added.filter((item) => item !== id)
    next.pinned = next.pinned.filter((item) => item !== id)
    next.favorites = next.favorites.filter((item) => item !== id)
    if (next.active === id) next.active = null
  }
  if (args.pinned !== undefined) next.pinned = unique(args.pinned, 'pinned')
  if (args.favorites !== undefined) next.favorites = unique(args.favorites, 'favorites')
  if (args.active !== undefined) {
    if (args.active !== null && typeof args.active !== 'string') throw new MutationError('active must be a workbench ID or null.')
    next.active = args.active
  }
  if (args.note !== undefined) {
    if (!isObject(args.note) || typeof args.note.text !== 'string') throw new MutationError('note requires { workbenchId, text }.')
    assertWorkbenchId(args.note.workbenchId, 'note.workbenchId')
    next.notes[args.note.workbenchId] = args.note.text
  }
  if (args.bind !== undefined) {
    if (!isObject(args.bind) || typeof args.bind.sessionId !== 'string' || typeof args.bind.workbenchId !== 'string') throw new MutationError('bind requires { sessionId, workbenchId }.')
    assertWorkbenchId(args.bind.workbenchId, 'bind.workbenchId')
    next.sessionBindings[args.bind.sessionId] = args.bind.workbenchId
  }
  if (Array.isArray(args.unbind)) for (const sessionId of args.unbind) delete next.sessionBindings[sessionId]
  return next
}

/** Rewrite every legacy reference the migration map covers, exactly as the desktop client does. */
export function rewriteLegacyReferences(state, migrations) {
  const replace = (id) => migrations[id] || id
  const next = structuredClone(state)
  next.added = [...new Set(next.added.map(replace))]
  next.pinned = [...new Set(next.pinned.map(replace))]
  next.favorites = [...new Set(next.favorites.map(replace))]
  next.active = next.active === null ? null : replace(next.active)
  for (const [session, owner] of Object.entries(next.sessionBindings)) next.sessionBindings[session] = replace(owner)
  for (const [legacy, current] of Object.entries(migrations)) {
    if (next.recentSessions[legacy] && !next.recentSessions[current]) next.recentSessions[current] = next.recentSessions[legacy]
    delete next.recentSessions[legacy]
    if (Object.hasOwn(next.notes, legacy)) {
      next.notes[current] = next.notes[current] ? `${next.notes[current]}\n\n${next.notes[legacy]}` : next.notes[legacy]
      delete next.notes[legacy]
    }
    if (Object.hasOwn(next.hiddenWorkspaces, legacy)) {
      next.hiddenWorkspaces[current] = [...new Set([...(next.hiddenWorkspaces[current] || []), ...next.hiddenWorkspaces[legacy]])]
      delete next.hiddenWorkspaces[legacy]
    }
  }
  return next
}

const SKILLS = [
  ['workbench-authoring', 'workbench-development-guide-zh.md', '按 AGH 插件合同制作工作台、贡献界面并自测。'],
  ['workbench-authoring-en', 'workbench-development-guide-en.md', 'Build a workbench as an AGH plugin, contribute UI, and self-test.'],
  ['workbench-market-acceptance', 'workbench-market-acceptance-zh.md', '提交工作台到市场前必须满足的验收条件。'],
  ['workbench-market-acceptance-en', 'workbench-market-acceptance-en.md', 'Acceptance conditions before a market submission.'],
]

export const main = {
  name: 'agh-desktop-workbenches',
  apply(ctx) {
    const store = createStateStore(workbenchRoot())

    for (const [name, file, description] of SKILLS) {
      ctx.skills.register({ name, description, body: readFileSync(new URL(`./skills/${file}`, import.meta.url), 'utf8') })
    }

    ctx.tools.register({
      name: 'workbench_catalog_read',
      description: 'Read the published workbench market catalog with full v2 validation (identity, URLs, distribution versions, screenshots), using a 15-minute cache and falling back to it with a warning when the market is unreachable.',
      parameters: obj({ refresh: bool({ description: 'Force a network refresh instead of using a fresh cache.' }), cachedOnly: bool({ description: 'Only read the local cache; never use the network.' }) }),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true },
      async execute(args) {
        const options = isObject(args) ? args : {}
        try {
          return text(summarizeCatalog(await loadCatalog({ force: options.refresh === true, cachedOnly: options.cachedOnly === true })))
        } catch (error) {
          return text(`The workbench catalog is unavailable: ${error?.message || error}`)
        }
      },
    })

    ctx.tools.register({
      name: 'workbench_state_read',
      description: 'Read the local workbench state: added, pinned and favorite workbenches, the active workbench, session bindings, recent sessions and notes.',
      parameters: obj({}),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute() {
        try {
          const current = await store.read()
          return text(summarizeState(current, current.revision > 0))
        } catch (error) {
          return text(`Workbench state is unreadable: ${error?.message || error}`)
        }
      },
    })

    ctx.tools.register({
      name: 'workbench_state_write',
      description: 'Add, remove, pin, favorite or activate workbenches, write a per-workbench note, or bind/unbind a session on the revision-guarded local workbench state. Returns the new revision; a stale expectedRevision is refused.',
      parameters: obj({
        expectedRevision: num({ description: 'Revision returned by workbench_state_read.' }),
        add: { ...obj({}), [Kind]: 'Array', type: 'array', items: { [Kind]: 'String', type: 'string' } },
        remove: { ...obj({}), [Kind]: 'Array', type: 'array', items: { [Kind]: 'String', type: 'string' } },
        pinned: { ...obj({}), [Kind]: 'Array', type: 'array', items: { [Kind]: 'String', type: 'string' } },
        favorites: { ...obj({}), [Kind]: 'Array', type: 'array', items: { [Kind]: 'String', type: 'string' } },
        active: { ...str({ description: 'Workbench to open, or null.' }), type: ['string', 'null'] },
        note: obj({ workbenchId: str(), text: str({ description: 'Note text, at most 200000 characters.' }) }, ['workbenchId', 'text']),
        bind: obj({ sessionId: str(), workbenchId: str() }, ['sessionId', 'workbenchId']),
        unbind: { ...obj({}), [Kind]: 'Array', type: 'array', items: { [Kind]: 'String', type: 'string' } },
      }, ['expectedRevision']),
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false, replay: 'never' },
      async execute(args) {
        const input = isObject(args) ? args : {}
        if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) return failure('expectedRevision must be the revision reported by workbench_state_read.')
        try {
          const current = await store.read()
          if (current.revision !== input.expectedRevision) return failure(`Workbench state changed: current revision is ${current.revision}. Read it again before saving.`)
          const saved = await store.write({ revision: input.expectedRevision, state: applyMutations(current.state, input) })
          return text(`Workbench state saved at revision ${saved.revision}.`)
        } catch (error) {
          return failure(`Could not save workbench state: ${error?.message || error}`)
        }
      },
    })

    ctx.tools.register({
      name: 'workbench_state_migrate',
      description: 'Migrate legacy workbench IDs to canonical repository identities, accepting only migrations the market catalog authorizes. Preserves notes, visibility and session bindings.',
      parameters: obj({
        expectedRevision: num(),
        migrations: { [Kind]: 'Object', type: 'object', additionalProperties: { type: 'string' } },
      }, ['expectedRevision', 'migrations']),
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false, replay: 'never' },
      async execute(args) {
        const input = isObject(args) ? args : {}
        try {
          const { catalog } = await loadCatalog({ cachedOnly: true })
          const allowed = new Map()
          for (const entry of catalog.workbenches) {
            for (const legacy of [entry.workbenchId, ...(entry.legacyWorkbenchIds || [])]) {
              if (typeof legacy === 'string' && legacy !== entry.id) allowed.set(legacy, entry.id)
            }
          }
          const entries = Object.entries(isObject(input.migrations) ? input.migrations : {})
          if (!entries.length || !entries.every(([from, to]) => allowed.get(from) === to)) return failure('This workbench ID migration is not authorized by the market catalog.')
          if (!Number.isSafeInteger(input.expectedRevision)) return failure('expectedRevision must be the revision reported by workbench_state_read.')
          const current = await store.read()
          if (current.revision !== input.expectedRevision) return failure(`Workbench state changed: current revision is ${current.revision}. Read it again before migrating.`)
          const rewritten = rewriteLegacyReferences(current.state, input.migrations)
          const saved = await store.migrate({ revision: input.expectedRevision, state: rewritten }, input.migrations)
          return text(`Workbench state migrated and saved at revision ${saved.revision}.`)
        } catch (error) {
          return failure(`Could not migrate workbench state: ${error?.message || error}`)
        }
      },
    })

    ctx.tools.register({
      name: 'workbench_submission_status',
      description: 'Read the market listing status of a workbench submission pull request link (merged, closed, changes-requested, draft or open). Accepts only links in the workbench market repository.',
      parameters: obj({ url: str({ description: 'Pull request link in the workbench market repository.' }) }, ['url']),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true },
      async execute(args) {
        const link = isObject(args) && typeof args.url === 'string' ? args.url : ''
        if (!link.trim()) return text('Paste a workbench submission pull request link to read its status.')
        try {
          const status = await readSubmissionStatus(link)
          return text(`${status.url ?? link} · ${status.status} · ${status.title ?? ''} (by ${status.author || 'unknown'})`)
        } catch (error) {
          return text(`Could not read the submission status: ${error?.message || error}`)
        }
      },
    })

    ctx.tools.register({
      name: 'workbench_market_entry_prepare',
      description: 'Resolve one market catalog entry into a verified install target: for npm entries the pinned name@version with integrity, for Release entries the downloaded archive verified against the indexed SHA-256, for source entries the built archive verified against the commit manifest. Reports the package spec the host package manager installs; it never installs by itself.',
      parameters: obj({ id: str({ description: 'Market entry identity, owner/repository.' }) }, ['id']),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
      async execute(args) {
        const id = isObject(args) && typeof args.id === 'string' ? args.id.trim() : ''
        if (!id) return text('Provide a market entry identity (owner/repository) from workbench_catalog_read.')
        try {
          const { catalog } = await loadCatalog()
          const entry = catalog.workbenches.find((item) => item.id === id)
          if (!entry) return text(`No market entry matches ${id}.`)
          const target = await resolveInstallTarget(entry, { fetchImpl: globalThis.fetch })
          try {
            return text(JSON.stringify({
              id: entry.id,
              version: entry.version,
              distribution: entry.distribution.type,
              packageName: target.expectedPluginName,
              expectedVersion: target.expectedVersion,
              packageSpec: target.pluginSpec,
              ...(target.npmIntegrity ? { npmIntegrity: target.npmIntegrity } : {}),
            }, null, 2))
          } finally { await target.cleanup().catch(() => {}) }
        } catch (error) {
          return text(`Could not prepare this market entry: ${error?.message || error}`)
        }
      },
    })

    ctx.tools.register({
      name: 'workbench_local_package_inspect',
      description: 'Inspect a built local workbench .tgz: reads its packed manifest, enforces size and name rules, and reports the canonical package identity and package spec. Does not install anything by itself.',
      parameters: obj({ path: str({ description: 'Absolute path to the .tgz package on this host (maximum 8 MiB).' }) }, ['path']),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute(args) {
        const file = isObject(args) && typeof args.path === 'string' ? args.path.trim() : ''
        if (!file) return text('An absolute .tgz path is required to inspect a local workbench package.')
        try {
          const { prepareLocalInstall } = await import('./lib/local-install.mjs')
          const target = await prepareLocalInstall(file)
          try {
            return text(JSON.stringify({ packageName: target.name, version: target.version, packageSpec: target.spec }, null, 2))
          } finally { await target.cleanup().catch(() => {}) }
        } catch (error) {
          return text(`Could not inspect the local workbench package: ${error?.message || error}`)
        }
      },
    })
  },
}

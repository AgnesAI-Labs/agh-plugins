// AGH community plugin: holographic memory provider.
//
// The source package is a Memory Spaces provider child: it registers one
// adapter (search / list / graph / related / remember / forget) through an
// upstream parent-provider SDK and lets that parent own its data directory and
// lifetime. That SDK is an ecosystem composition contract, not an AGH host
// capability, so the same data plane is re-landed on the AGH tool surface: one
// documented operation per tool over the same local JSON fact store.
//
// Everything stays on this host: no network call, no credential, no remote
// service. The store keeps content, category, tags, entities, a trust score and
// timestamps; scoring keeps the declared `normalized-relevance` semantics
// (Jaccard-style term overlap, phrase and entity boosts, multiplied by trust).
//
// Missing or unreadable store files are reported as readable error text instead
// of throwing into the host.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { HolographicStore, readSettings } from './lib/store.mjs'

const Kind = Symbol.for('TypeBox.Kind')

const string = extra => ({ [Kind]: 'String', type: 'string', ...extra })
const integer = extra => ({ [Kind]: 'Integer', type: 'integer', ...extra })
const strings = extra => ({ [Kind]: 'Array', type: 'array', items: string({}), ...extra })

const object = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const noParameters = object({})

const searchParameters = object({
  query: string({ minLength: 1, maxLength: 4_000, description: 'Words, a phrase or entity names to look for in the local fact store.' }),
  category: string({ maxLength: 120, description: 'Optional category filter, for example decision or fact.' }),
  limit: integer({ minimum: 1, maximum: 50, description: 'Optional maximum number of facts, default 10, capped at 50.' }),
  minTrust: { [Kind]: 'Number', type: 'number', minimum: 0, maximum: 1, description: 'Optional recall trust floor, default from the plugin settings.' },
})

const listParameters = object({
  query: string({ maxLength: 4_000, description: 'Optional text query; when set, listing delegates to ranked search.' }),
  category: string({ maxLength: 120, description: 'Optional category filter.' }),
  limit: integer({ minimum: 1, maximum: 1_000, description: 'Optional maximum number of facts, default 200, capped at 1000.' }),
})

const relatedParameters = object({
  id: string({ minLength: 1, maxLength: 200, description: 'Fact id returned by holographic_search, holographic_list or holographic_remember.' }),
  limit: integer({ minimum: 1, maximum: 50, description: 'Optional maximum number of related facts, default 20.' }),
})

const graphParameters = object({
  limit: integer({ minimum: 1, maximum: 1_000, description: 'Optional maximum number of facts to project, default 500.' }),
})

const rememberParameters = object({
  content: string({ minLength: 1, maxLength: 200_000, description: 'The fact to store verbatim; surrounding whitespace is trimmed.' }),
  category: string({ maxLength: 120, description: 'Optional category, default general.' }),
  tags: strings({ maxItems: 50, description: 'Optional tags used by ranked search.' }),
  entities: strings({ maxItems: 50, description: 'Optional entity names; quoted and capitalised spans are extracted as well.' }),
  importance: integer({ minimum: 1, maximum: 5, description: 'Optional importance 1-5; it becomes importance/5 as the fact trust score.' }),
})

const forgetParameters = object({
  id: string({ minLength: 1, maxLength: 200, description: 'Fact id to delete from the local store.' }),
})

const statusMeta = Object.freeze({ isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false })
const readMeta = Object.freeze({ isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false })
const writeMeta = Object.freeze({ isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false })
const forgetMeta = Object.freeze({ isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: false })

const SKILL_PATH = fileURLToPath(new URL('./skills/holographic-memory/SKILL.md', import.meta.url))
const SKILL_BODY = readFileSync(SKILL_PATH, 'utf8')

function textResult(payload) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
  return { content: [{ type: 'text', text }] }
}

function errorResult(message) {
  return { content: [{ type: 'text', text: message }], isError: true }
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

function store() {
  return new HolographicStore(readSettings())
}

async function guard(run) {
  try {
    return textResult(await run())
  } catch (error) {
    return errorResult(describeError(error))
  }
}

function optionalText(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

export const holographicPlugin = {
  name: 'agh-mnemon-provider-holographic',
  inject: ['tools', 'skills'],

  apply(ctx) {
    ctx.tools.register({
      name: 'holographic_status',
      description: 'Report the local holographic fact store: resolved JSON path, health, fact and entity totals, per-category counts and top entities.',
      parameters: noParameters,
      meta: statusMeta,
      async execute() {
        return guard(() => store().status())
      },
    })

    ctx.tools.register({
      name: 'holographic_search',
      description: 'Rank facts in the local holographic store by normalized relevance (term overlap, phrase and entity match) multiplied by each fact trust score.',
      parameters: searchParameters,
      meta: readMeta,
      async execute(input = {}) {
        return guard(() => {
          const query = optionalText(input.query)
          if (query === undefined) throw new Error('query must not be empty')
          return store().search({
            query,
            category: optionalText(input.category),
            limit: input.limit,
            minTrust: input.minTrust,
          })
        })
      },
    })

    ctx.tools.register({
      name: 'holographic_list',
      description: 'List stored facts newest first, optionally filtered by category, or delegate to ranked search when a query is given.',
      parameters: listParameters,
      meta: readMeta,
      async execute(input = {}) {
        return guard(() => {
          const facts = store().list({ query: optionalText(input.query), category: optionalText(input.category), limit: input.limit })
          return { total: facts.length, results: facts }
        })
      },
    })

    ctx.tools.register({
      name: 'holographic_related',
      description: 'Find facts related to one stored fact through shared entities and shared content terms.',
      parameters: relatedParameters,
      meta: readMeta,
      async execute(input = {}) {
        return guard(() => {
          const id = optionalText(input.id)
          if (id === undefined) throw new Error('id must not be empty')
          return store().related(id, { limit: input.limit })
        })
      },
    })

    ctx.tools.register({
      name: 'holographic_graph',
      description: 'Project the local facts and their entities as a node and edge snapshot for graph browsing.',
      parameters: graphParameters,
      meta: readMeta,
      async execute(input = {}) {
        return guard(() => store().graph({ limit: input.limit }))
      },
    })

    ctx.tools.register({
      name: 'holographic_remember',
      description: 'Store one structured fact in the local JSON store. Identical content is skipped, importance 1-5 sets the trust score, entities are extracted automatically.',
      parameters: rememberParameters,
      meta: writeMeta,
      async execute(input = {}) {
        return guard(() => store().remember({
          content: input.content,
          category: optionalText(input.category),
          tags: input.tags,
          entities: input.entities,
          importance: input.importance,
        }))
      },
    })

    ctx.tools.register({
      name: 'holographic_forget',
      description: 'Delete one fact from the local JSON store by id. This is a hard delete; a repeated call reports that the id is unknown.',
      parameters: forgetParameters,
      meta: forgetMeta,
      async execute(input = {}) {
        return guard(() => {
          const id = optionalText(input.id)
          if (id === undefined) throw new Error('id must not be empty')
          return store().forget(id)
        })
      },
    })

    ctx.skills.register({
      name: 'holographic-memory',
      description: 'Keep durable local facts with trust, categories, tags and entities: remember, search, relate, browse and forget with the holographic_* tools.',
      body: SKILL_BODY,
    })
  },
}

export default holographicPlugin

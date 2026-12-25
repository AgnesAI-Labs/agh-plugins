import { readFileSync } from 'node:fs'
import {
  askRetrieve,
  codegraphDrift,
  envStatus,
  freshness,
  graphifyStatus,
  grepPack,
  listDocs,
  listProjects,
  packMeta,
  projectOverview,
  readContext,
  readDoc,
  readPackFile,
  removeProject,
  resolveProject,
  scanProject,
  sddStatus,
  searchDocs,
  sourceSlice,
  writeRemark,
} from './src/knowledge.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')
const optional = (schema) => ({ ...schema, [Optional]: 'Optional' })
const string = (options = {}) => ({ [Kind]: 'String', type: 'string', ...options })
const integer = (options = {}) => ({ [Kind]: 'Integer', type: 'integer', ...options })
const object = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  ...(required.length > 0 ? { required } : {}),
  properties,
})

const READ_META = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
  replay: 'safe',
  deferLoading: false,
  discoveryGroup: 'Terrain knowledge',
  requiresApproval: 'never',
}

const WRITE_META = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: false,
  replay: 'never',
  deferLoading: false,
  discoveryGroup: 'Terrain knowledge',
  requiresApproval: 'always',
}

const project = () => string({ minLength: 1, maxLength: 200 })
const repoPath = () => string({ minLength: 1, maxLength: 4096 })
const limit = () => integer({ minimum: 1, maximum: 200 })
const lineNumber = () => integer({ minimum: 1, maximum: 10_000_000 })

const json = (value) => JSON.stringify(value, null, 2)

function contextOf(projectSlug, repo) {
  return resolveProject({ project: projectSlug, repoPath: repo })
}

const TOOLS = [
  {
    name: 'terrain_list_projects',
    description:
      'List the projects in the local Terrain registry plus any .terrain project discovered from the current working directory, with knowledge document counts and freshness baselines. Read-only, in-process.',
    parameters: object({}),
    meta: READ_META,
    run: () => json(listProjects()),
  },
  {
    name: 'terrain_search_docs',
    description:
      'Full-text search the Markdown knowledge base of a Terrain project (index, agent context, knowledge and human documents) and return matching documents with line numbers and snippets. Read-only, in-process.',
    parameters: object(
      {
        query: string({ minLength: 1, maxLength: 500 }),
        project: optional(project()),
        repoPath: optional(repoPath()),
        limit: optional(limit()),
      },
      ['query'],
    ),
    meta: READ_META,
    run: (args) => json({ project: contextOf(args.project, args.repoPath).slug, query: args.query, hits: searchDocs(contextOf(args.project, args.repoPath), args.query, args.limit) }),
  },
  {
    name: 'terrain_read_doc',
    description:
      'Read one Terrain knowledge document by its .terrain-relative path (for example "index.md", "agent/context.md", "knowledge/00-glossary.md"). Read-only, in-process.',
    parameters: object(
      {
        path: string({ minLength: 1, maxLength: 1024 }),
        project: optional(project()),
        repoPath: optional(repoPath()),
      },
      ['path'],
    ),
    meta: READ_META,
    run: (args) => {
      const resolved = contextOf(args.project, args.repoPath)
      const doc = readDoc(resolved, args.path)
      return `# ${resolved.slug}/${doc.path}\n\n${doc.content}`
    },
  },
  {
    name: 'terrain_read_context',
    description:
      'Read the project agent context document (agent/context.md): the whole overview or one named section. Lists section titles when no section is given. Read-only, in-process.',
    parameters: object(
      {
        project: optional(project()),
        repoPath: optional(repoPath()),
        section: optional(string({ minLength: 1, maxLength: 200 })),
      },
    ),
    meta: READ_META,
    run: (args) => {
      const resolved = contextOf(args.project, args.repoPath)
      const result = readContext(resolved, args.section)
      if (result.mode === 'section') return `# ${resolved.slug} — ${result.title}\n\n${result.text}`
      return `# ${resolved.slug} — agent context\n\nSections: ${result.sections.join(' | ')}\n\n${result.text}`
    },
  },
  {
    name: 'terrain_grep_pack',
    description:
      'Grep the packed agent context (agent/repomix.md and agent/context.md) of a project with surrounding lines, to locate the cited source file before opening it. Read-only, in-process.',
    parameters: object(
      {
        pattern: string({ minLength: 1, maxLength: 300 }),
        project: optional(project()),
        repoPath: optional(repoPath()),
        context: optional(integer({ minimum: 0, maximum: 10 })),
        limit: optional(limit()),
      },
      ['pattern'],
    ),
    meta: READ_META,
    run: (args) => json(grepPack(contextOf(args.project, args.repoPath), args.pattern, args.context, args.limit)),
  },
  {
    name: 'terrain_read_pack_file',
    description:
      'Read a line slice of a repository file cited by the packed agent context. Omit line bounds to read the whole file. Read-only, in-process.',
    parameters: object(
      {
        file: string({ minLength: 1, maxLength: 4096 }),
        project: optional(project()),
        repoPath: optional(repoPath()),
        startLine: optional(lineNumber()),
        endLine: optional(lineNumber()),
      },
      ['file'],
    ),
    meta: READ_META,
    run: (args) => json(readPackFile(contextOf(args.project, args.repoPath), args.file, args.startLine, args.endLine)),
  },
  {
    name: 'terrain_pack_meta',
    description:
      'Report the metadata of a project agent pack: context/repomix presence, sizes, generation metadata and document counts. Read-only, in-process.',
    parameters: object({ project: optional(project()), repoPath: optional(repoPath()) }),
    meta: READ_META,
    run: (args) => json(packMeta(contextOf(args.project, args.repoPath))),
  },
  {
    name: 'terrain_project_overview',
    description:
      'Show one project overview: registry metadata, knowledge document counts by area and the freshness summary. Read-only, in-process.',
    parameters: object({ project: optional(project()), repoPath: optional(repoPath()) }),
    meta: READ_META,
    run: (args) => json(projectOverview(contextOf(args.project, args.repoPath))),
  },
  {
    name: 'terrain_freshness',
    description:
      'Compare a project knowledge baseline (generated_at, baseline_git_head) with the live repository HEAD and file modification times, and report drift. Read-only, in-process.',
    parameters: object({ project: optional(project()), repoPath: optional(repoPath()) }),
    meta: READ_META,
    run: (args) => json(freshness(contextOf(args.project, args.repoPath))),
  },
  {
    name: 'terrain_codegraph_drift',
    description:
      'Independently check whether the CodeGraph index (.codegraph/codegraph.db) is behind HEAD using git history, without trusting codegraph status. Read-only, in-process.',
    parameters: object({ project: optional(project()), repoPath: optional(repoPath()) }),
    meta: READ_META,
    run: (args) => json(codegraphDrift(contextOf(args.project, args.repoPath))),
  },
  {
    name: 'terrain_graphify_status',
    description:
      'Report the Graphify AST graph status for a project: graph.json, GRAPH_REPORT.md, graph.html and wiki presence, node/link/community counts and binary availability. Read-only, in-process.',
    parameters: object({ project: optional(project()), repoPath: optional(repoPath()) }),
    meta: READ_META,
    run: (args) => json(graphifyStatus(contextOf(args.project, args.repoPath))),
  },
  {
    name: 'terrain_env_status',
    description:
      'Probe the local engineering environment integration of a project (AGENTS.md, agent context, repomix pack, Graphify and Understand graphs, bundled Terrain skills) without requiring the Terrain binary. Read-only, in-process.',
    parameters: object({ project: optional(project()), repoPath: optional(repoPath()) }),
    meta: READ_META,
    run: (args) => json(envStatus(contextOf(args.project, args.repoPath))),
  },
  {
    name: 'terrain_sdd_status',
    description:
      'Show the SDD workflow status for a project: sessions under ~/.terrain/sdd/<project>, the session named by active.json, and the readiness of the 1.requirements.md, 2.tech-design.md, 3.implementation.md and 4.code-review.md phase outputs. Read-only, in-process.',
    parameters: object({ project: optional(project()), repoPath: optional(repoPath()) }),
    meta: READ_META,
    run: (args) => json(sddStatus(contextOf(args.project, args.repoPath))),
  },
  {
    name: 'terrain_ask_query',
    description:
      'Answer a question from project knowledge by retrieving the most relevant passages with citations (local retrieval; no external LLM call). Use it as the evidence step before composing a grounded answer. Read-only, in-process.',
    parameters: object(
      {
        query: string({ minLength: 1, maxLength: 500 }),
        project: optional(project()),
        repoPath: optional(repoPath()),
        limit: optional(integer({ minimum: 1, maximum: 20 })),
      },
      ['query'],
    ),
    meta: READ_META,
    run: (args) => json(askRetrieve(contextOf(args.project, args.repoPath), args.query, args.limit)),
  },
  {
    name: 'terrain_source_slice',
    description:
      'Read a line slice from a live repository source file, as cited by a knowledge document. Read-only; never edits the repository.',
    parameters: object(
      {
        file: string({ minLength: 1, maxLength: 4096 }),
        startLine: lineNumber(),
        endLine: lineNumber(),
        project: optional(project()),
        repoPath: optional(repoPath()),
      },
      ['file', 'startLine', 'endLine'],
    ),
    meta: READ_META,
    run: (args) => json(sourceSlice(contextOf(args.project, args.repoPath), args.file, args.startLine, args.endLine, args.repoPath)),
  },
  {
    name: 'terrain_list_docs',
    description: 'List the knowledge documents of a project with their paths and sizes. Read-only, in-process.',
    parameters: object({ project: optional(project()), repoPath: optional(repoPath()) }),
    meta: READ_META,
    run: (args) => json({ project: contextOf(args.project, args.repoPath).slug, documents: listDocs(contextOf(args.project, args.repoPath)) }),
  },
  {
    name: 'terrain_project_remark',
    description:
      'Save a short project remark into .terrain/project-note.md, which Terrain shows as the project note. Writes inside the project knowledge directory only.',
    parameters: object(
      {
        remark: string({ minLength: 1, maxLength: 4000 }),
        project: optional(project()),
        repoPath: optional(repoPath()),
      },
      ['remark'],
    ),
    meta: WRITE_META,
    run: (args) => json(writeRemark(contextOf(args.project, args.repoPath), args.remark)),
  },
  {
    name: 'terrain_project_remove',
    description:
      'Remove a project from the Terrain registry (~/.terrain/registry.json) without deleting its .terrain knowledge directory. Destructive to the registry entry only.',
    parameters: object({ project: project(), repoPath: optional(repoPath()) }),
    meta: { ...WRITE_META, isDestructive: true },
    run: (args) => json(removeProject(contextOf(args.project, args.repoPath))),
  },
  {
    name: 'terrain_scan',
    description:
      'Scan a local Git repository in-process into a .terrain knowledge index (index.md, .meta/human.json) and register it. Does not run Litho or model-based agent context generation.',
    parameters: object(
      {
        repoPath: repoPath(),
        slug: optional(string({ minLength: 1, maxLength: 200 })),
      },
      ['repoPath'],
    ),
    meta: WRITE_META,
    run: (args) => json(scanProject(args.repoPath, args.slug)),
  },
]

const SKILL_DIRS = [
  'agent-architecture-skill',
  'agent-context-skill',
  'codegraph-skill',
  'graphify-skill',
  'litho-documents-skill',
  'repomix-context-skill',
  'rtk-skill',
  'sdd-workflow-skill',
  'terrain-ask-skill',
  'terrain-knowledge-skill',
  'understand-skill',
]

function loadSkill(name) {
  const raw = readFileSync(new URL(`./skills/${name}/SKILL.md`, import.meta.url), 'utf8')
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw)
  const fields = {}
  if (frontmatter) {
    for (const line of frontmatter[1].split(/\r?\n/)) {
      const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim())
      if (pair) fields[pair[1]] = pair[2].trim()
    }
  }
  return {
    name: fields.name || name,
    description: fields.description || `${name} from the Terrain playbook library.`,
    body: frontmatter ? raw.slice(frontmatter[0].length) : raw,
  }
}

function fail(toolName, error) {
  return {
    content: [
      {
        type: 'text',
        text: `${toolName} failed: ${error && error.message ? error.message : String(error)}`,
      },
    ],
    isError: true,
  }
}

export const main = {
  inject: ['tools', 'skills'],
  apply(ctx) {
    for (const name of SKILL_DIRS) ctx.skills.register(loadSkill(name))
    for (const tool of TOOLS) {
      ctx.tools.register({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        meta: tool.meta,
        async execute(args) {
          try {
            const text = tool.run(args || {})
            if (typeof text !== 'string' || text.trim() === '') return fail(tool.name, new Error('no output produced'))
            return { content: [{ type: 'text', text }] }
          } catch (error) {
            return fail(tool.name, error)
          }
        },
      })
    }
  },
}

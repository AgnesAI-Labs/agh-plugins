import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const MAX_FILE = 2 * 1024 * 1024
const MAX_OUTPUT = 60_000
const MAX_SEARCH_LINES = 4000
const SKIP_DIRS = new Set(['.git', 'node_modules', 'target', 'dist', 'build', '.svelte-kit', '.next', 'env', '.meta', '.litho-agent', '.sdd-agent', '.sdd'])

export const home = () => process.env.HOME || process.env.USERPROFILE || os.homedir() || '.'

export const registryFile = () =>
  process.env.TERRAIN_REGISTRY_FILE || path.join(home(), '.terrain', 'registry.json')

export function readRegistry() {
  try {
    const raw = fs.readFileSync(registryFile(), 'utf8')
    const data = JSON.parse(raw)
    const projects = Array.isArray(data && data.projects) ? data.projects : []
    return projects
      .filter((p) => p && typeof p.slug === 'string' && typeof p.repo_path === 'string')
      .map((p) => ({ slug: p.slug, repo_path: p.repo_path }))
  } catch {
    return []
  }
}

function writeRegistry(projects) {
  const file = registryFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify({ projects }, null, 2)}\n`, 'utf8')
}

const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

const isFile = (p) => {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

export function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function metaOf(root) {
  return readJsonSafe(path.join(root, '.meta', 'human.json')) || {}
}

function fromRepo(repoPath, slug) {
  const repo = path.resolve(repoPath)
  const root = path.join(repo, '.terrain')
  if (!isDir(root)) throw new Error(`No .terrain knowledge directory at ${root}. Run terrain scan first or pass a repoPath that contains .terrain/.`)
  const meta = metaOf(root)
  return { slug: slug || meta.project || path.basename(repo), repoPath: repo, root, meta }
}

function findUp(start) {
  let dir = path.resolve(start)
  for (let i = 0; i < 8; i += 1) {
    if (isDir(path.join(dir, '.terrain'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

export function resolveProject({ project, repoPath, cwd = process.cwd() } = {}) {
  const wanted = typeof project === 'string' ? project.trim() : ''
  if (repoPath && typeof repoPath === 'string') return fromRepo(repoPath, wanted || undefined)
  if (wanted && isDir(wanted) && isDir(path.join(wanted, '.terrain'))) return fromRepo(wanted)
  const registry = readRegistry()
  if (wanted) {
    const hit = registry.find((p) => p.slug.toLowerCase() === wanted.toLowerCase())
    if (hit) {
      const candidates = [hit.repo_path, path.resolve(home(), hit.repo_path), path.resolve(hit.repo_path)]
      for (const candidate of candidates) {
        if (isDir(path.join(candidate, '.terrain'))) return fromRepo(candidate, hit.slug)
      }
      throw new Error(`Project "${wanted}" is registered at ${hit.repo_path} but that path has no .terrain/ directory. Rescan it or pass repoPath.`)
    }
    const cwdRepo = findUp(cwd)
    if (cwdRepo && (metaOf(path.join(cwdRepo, '.terrain')).project || '').toLowerCase() === wanted.toLowerCase()) {
      return fromRepo(cwdRepo)
    }
    throw new Error(`Unknown Terrain project "${wanted}". Registered projects: ${registry.map((p) => p.slug).join(', ') || 'none'}.`)
  }
  const up = findUp(cwd)
  if (up) return fromRepo(up)
  const cwdReal = path.resolve(cwd)
  const hit = registry.find((p) => path.resolve(p.repo_path) === cwdReal)
  if (hit) return fromRepo(hit.repo_path, hit.slug)
  throw new Error(
    registry.length > 0
      ? `No project selected. Registered projects: ${registry.map((p) => p.slug).join(', ')}. Pass project or repoPath.`
      : 'No Terrain project found: the current directory has no .terrain/ directory and the Terrain registry is empty. Pass repoPath of a repository that contains .terrain/.',
  )
}

function walkDocs(root) {
  const docs = []
  const visit = (dir, depth) => {
    if (depth > 12) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) visit(full, depth + 1)
      else if (entry.isFile() && /\.(md|markdown|txt|json)$/i.test(entry.name)) {
        try {
          const stat = fs.statSync(full)
          if (stat.size <= MAX_FILE) docs.push({ rel: path.relative(root, full).split(path.sep).join('/'), full, size: stat.size, mtime: stat.mtimeMs })
        } catch {
          // unreadable entry is skipped
        }
      }
    }
  }
  visit(root, 0)
  return docs.sort((a, b) => a.rel.localeCompare(b.rel))
}

export function listDocs(project) {
  return walkDocs(project.root).map((d) => ({ path: d.rel, bytes: d.size }))
}

function truncate(text) {
  if (text.length <= MAX_OUTPUT) return text
  return `${text.slice(0, MAX_OUTPUT)}\n\n[truncated at ${MAX_OUTPUT} characters]`
}

export function searchDocs(project, query, limit = 10) {
  const terms = String(query).split(/\s+/).filter(Boolean).map((t) => t.toLowerCase())
  if (terms.length === 0) throw new Error('query must contain at least one search term')
  const max = Math.min(Math.max(Number(limit) || 10, 1), 200)
  const hits = []
  for (const doc of walkDocs(project.root)) {
    if (!/\.(md|markdown|txt)$/i.test(doc.rel)) continue
    let content
    try {
      content = fs.readFileSync(doc.full, 'utf8')
    } catch {
      continue
    }
    const lines = content.split(/\r?\n/).slice(0, MAX_SEARCH_LINES)
    let score = 0
    const matches = []
    lines.forEach((line, index) => {
      const lower = line.toLowerCase()
      let lineScore = 0
      for (const term of terms) if (lower.includes(term)) lineScore += 1
      if (lineScore > 0) {
        score += lineScore
        if (matches.length < 5) matches.push({ line: index + 1, text: line.trim().slice(0, 240) })
      }
    })
    if (doc.rel.toLowerCase().includes(terms[0])) score += 2
    if (score > 0) hits.push({ path: doc.rel, score, matches })
  }
  hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
  return hits.slice(0, max)
}

function inside(parent, child) {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export function readDoc(project, docPath) {
  const target = String(docPath || '').trim()
  if (!target) throw new Error('path is required')
  const candidates = [
    path.resolve(project.root, target),
    path.resolve(project.root, 'knowledge', target),
    path.resolve(project.repoPath, target),
  ]
  for (const candidate of candidates) {
    if (!inside(project.root, candidate) && !inside(project.repoPath, candidate)) continue
    if (!isFile(candidate)) continue
    const stat = fs.statSync(candidate)
    if (stat.size > MAX_FILE) throw new Error(`Document is larger than ${MAX_FILE} bytes; read it with the workspace file tools instead.`)
    return { path: path.relative(project.root, candidate).split(path.sep).join('/'), bytes: stat.size, content: truncate(fs.readFileSync(candidate, 'utf8')) }
  }
  const available = listDocs(project).slice(0, 40).map((d) => d.path)
  throw new Error(`Document "${target}" not found in project ${project.slug}. Known documents: ${available.join(', ') || 'none'}`)
}

export function readContext(project, section) {
  const file = path.join(project.root, 'agent', 'context.md')
  const content = isFile(file) ? fs.readFileSync(file, 'utf8') : isFile(path.join(project.root, 'index.md')) ? fs.readFileSync(path.join(project.root, 'index.md'), 'utf8') : null
  if (!content) throw new Error(`Project ${project.slug} has no agent/context.md or index.md yet.`)
  const sections = []
  const lines = content.split(/\r?\n/)
  let current = { title: '(preamble)', lines: [] }
  for (const line of lines) {
    const heading = /^(#{2,6})\s+(.*)$/.exec(line)
    if (heading) {
      sections.push(current)
      current = { title: heading[2].trim(), level: heading[1].length, lines: [line] }
    } else current.lines.push(line)
  }
  sections.push(current)
  const wanted = typeof section === 'string' ? section.trim().toLowerCase() : ''
  if (!wanted) return { mode: 'overview', text: truncate(content), sections: sections.filter((s) => s.title !== '(preamble)').map((s) => s.title) }
  const hit = sections.find((s) => s.title.toLowerCase().includes(wanted))
  if (!hit) throw new Error(`Section "${section}" not found. Available sections: ${sections.filter((s) => s.title !== '(preamble)').map((s) => s.title).join(' | ')}`)
  return { mode: 'section', title: hit.title, text: truncate(hit.lines.join('\n')) }
}

export function grepPack(project, pattern, context = 2, limit = 20) {
  const files = ['agent/repomix.md', 'agent/context.md', 'agent/meta-inputs.md']
    .map((rel) => ({ rel, full: path.join(project.root, rel) }))
    .filter((f) => isFile(f.full))
  if (files.length === 0) throw new Error(`Project ${project.slug} has no packed agent context (agent/repomix.md). Run terrain assets pack-agent first.`)
  const needle = String(pattern).toLowerCase()
  const ctx = Math.min(Math.max(Number(context) || 0, 0), 10)
  const max = Math.min(Math.max(Number(limit) || 20, 1), 200)
  const hits = []
  for (const file of files) {
    const lines = fs.readFileSync(file.full, 'utf8').split(/\r?\n/)
    lines.forEach((line, index) => {
      if (hits.length >= max) return
      if (!line.toLowerCase().includes(needle)) return
      hits.push({
        file: file.rel,
        line: index + 1,
        text: line.trim().slice(0, 300),
        context: lines.slice(Math.max(0, index - ctx), index + ctx + 1).map((l, i) => `${Math.max(0, index - ctx) + i + 1}: ${l}`),
      })
    })
  }
  return { pattern, files: files.map((f) => f.rel), hits }
}

export function packMeta(project) {
  const rel = ['agent/context.md', 'agent/context-meta.json', 'agent/repomix.md', 'agent/meta.json', 'agent/meta-inputs.md', 'index.md', 'project-note.md']
  const files = rel.map((name) => {
    const full = path.join(project.root, name)
    if (!isFile(full)) return { path: name, present: false }
    const stat = fs.statSync(full)
    return { path: name, present: true, bytes: stat.size, modified_at: new Date(stat.mtimeMs).toISOString() }
  })
  return {
    project: project.slug,
    repo_path: project.repoPath,
    context_meta: readJsonSafe(path.join(project.root, 'agent', 'context-meta.json')),
    pack_meta: readJsonSafe(path.join(project.root, 'agent', 'meta.json')),
    doc_count: walkDocs(project.root).length,
    files,
  }
}

export function readPackFile(project, file, startLine, endLine) {
  const target = String(file || '').trim()
  if (!target) throw new Error('file is required')
  const resolved = path.isAbsolute(target) ? path.resolve(target) : path.resolve(project.repoPath, target)
  if (!inside(project.repoPath, resolved)) throw new Error('file must be inside the project repository')
  if (!isFile(resolved)) throw new Error(`File "${target}" does not exist in ${project.repoPath}`)
  const stat = fs.statSync(resolved)
  if (stat.size > MAX_FILE) throw new Error(`File is larger than ${MAX_FILE} bytes; use source slices for big files.`)
  const lines = fs.readFileSync(resolved, 'utf8').split(/\r?\n/)
  const start = Math.max(1, Number(startLine) || 1)
  const end = Math.min(lines.length, Number(endLine) || lines.length)
  if (start > end) throw new Error(`startLine ${start} is after endLine ${end}`)
  return {
    file: path.relative(project.repoPath, resolved).split(path.sep).join('/'),
    start_line: start,
    end_line: end,
    total_lines: lines.length,
    content: truncate(lines.slice(start - 1, end).join('\n')),
  }
}

function git(repo, args) {
  try {
    return execFileSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 8000, maxBuffer: 8 * 1024 * 1024 }).trim()
  } catch {
    return null
  }
}

export function freshness(project) {
  const head = git(project.repoPath, ['rev-parse', 'HEAD'])
  const contextMeta = readJsonSafe(path.join(project.root, 'agent', 'context-meta.json')) || {}
  const human = metaOf(project.root)
  const baseline = human.baseline_git_head || contextMeta.baseline_git_head || null
  const generatedAt = contextMeta.generated_at || human.generated_at || null
  const generatedMs = generatedAt ? Date.parse(generatedAt) : NaN
  const docs = walkDocs(project.root)
  const newer = Number.isFinite(generatedMs) ? docs.filter((d) => d.mtime > generatedMs).map((d) => d.rel) : []
  return {
    project: project.slug,
    repo_path: project.repoPath,
    generated_at: generatedAt,
    baseline_git_head: baseline,
    current_git_head: head,
    git_available: head !== null,
    baseline_matches_head: Boolean(head && baseline && head === baseline),
    doc_count: docs.length,
    docs_modified_after_generation: newer.slice(0, 50),
    doc_drift_count: newer.length,
    note: head && baseline ? (head === baseline ? 'Knowledge baseline matches HEAD.' : 'Repository HEAD moved past the knowledge baseline; regenerate or accept expected drift.') : 'Git metadata unavailable for a precise comparison.',
  }
}

export function codegraphDrift(project) {
  const db = path.join(project.repoPath, '.codegraph', 'codegraph.db')
  if (!isFile(db)) {
    return { project: project.slug, index_present: false, index_synced_at: null, commits_after_index: 0, changed_files: [], likely_stale: false, note: 'CodeGraph index not found at .codegraph/codegraph.db.' }
  }
  const syncedAt = new Date(fs.statSync(db).mtimeMs)
  const since = syncedAt.toISOString()
  const log = git(project.repoPath, ['log', '--since', since, '--pretty=format:%H'])
  const changedRaw = git(project.repoPath, ['log', '--since', since, '--name-only', '--pretty=format:']) || ''
  const commits = log === null ? 0 : log.split('\n').filter((l) => l.trim()).length
  const changed = [...new Set(changedRaw.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('.terrain/') && !l.startsWith('.codegraph/')))].slice(0, 20)
  return {
    project: project.slug,
    index_present: true,
    index_synced_at: since,
    commits_after_index: commits,
    changed_files: changed,
    likely_stale: commits > 0 && changed.length > 0,
  }
}

function findBinary(name, envKey) {
  const explicit = envKey && process.env[envKey] ? process.env[envKey].trim() : ''
  if (explicit && isFile(explicit)) return explicit
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, name)
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {
      // continue searching PATH
    }
  }
  return null
}

export function graphifyStatus(project) {
  const out = path.join(project.root, 'graphify-out')
  const graphJson = path.join(out, 'graph.json')
  const present = isFile(graphJson)
  const info = {
    graph_present: present,
    report_present: isFile(path.join(out, 'GRAPH_REPORT.md')),
    html_present: isFile(path.join(out, 'graph.html')),
    wiki_present: isFile(path.join(out, 'wiki', 'index.md')),
    graph_mtime: present ? new Date(fs.statSync(graphJson).mtimeMs).toISOString() : null,
    nodes: null,
    links: null,
    communities: null,
    built_at_commit: null,
  }
  if (present && fs.statSync(graphJson).size <= 16 * 1024 * 1024) {
    const graph = readJsonSafe(graphJson)
    if (graph && typeof graph === 'object') {
      info.nodes = Array.isArray(graph.nodes) ? graph.nodes.length : Number.isFinite(graph.node_count) ? graph.node_count : null
      info.links = Array.isArray(graph.links) ? graph.links.length : Array.isArray(graph.edges) ? graph.edges.length : Number.isFinite(graph.link_count) ? graph.link_count : null
      info.communities = Array.isArray(graph.communities) ? graph.communities.length : Number.isFinite(graph.community_count) ? graph.community_count : null
      info.built_at_commit = graph.built_at_commit || (graph.built_at && graph.built_at.commit) || null
    }
  }
  return { project: project.slug, repo_path: project.repoPath, binary_available: Boolean(findBinary('graphify', 'GRAPHIFY_BIN')), graph: info }
}

const ENV_SKILLS = ['terrain-knowledge-skill', 'repomix-context-skill', 'codegraph-skill', 'graphify-skill', 'rtk-skill', 'understand-skill']

export function envStatus(project) {
  const hasSkill = (name) => ['skills', path.join('.claude', 'skills'), path.join('.agents', 'skills')].some((base) => isDir(path.join(project.repoPath, base, name)))
  const items = [
    { id: 'agents-md', label: 'AGENTS.md integration', installed: isFile(path.join(project.repoPath, 'AGENTS.md')) },
    { id: 'agent-context', label: 'agent context document', installed: isFile(path.join(project.root, 'agent', 'context.md')) },
    { id: 'repomix-pack', label: 'repomix agent pack', installed: isFile(path.join(project.root, 'agent', 'repomix.md')) },
    { id: 'graphify-graph', label: 'Graphify graph', installed: isFile(path.join(project.root, 'graphify-out', 'graph.json')) },
    { id: 'understand-graph', label: 'Understand-Anything graph', installed: isDir(path.join(project.root, 'understand')) },
    { id: 'env-state', label: 'environment integration state', installed: isDir(path.join(project.root, 'env')) },
    ...ENV_SKILLS.map((name) => ({ id: `skill:${name}`, label: `skill ${name}`, installed: hasSkill(name) })),
  ]
  return { project: project.slug, repo_path: project.repoPath, detected_by: 'local filesystem probe (no terrain binary required)', items }
}

// Output filenames follow Terrain's SddPhase::output_filename contract
// (crates/terrain-core/src/schema/sdd.rs): code generation writes 3.implementation.md.
const SDD_PHASES = [
  { phase: 'requirements', label: 'Requirements', file: '1.requirements.md' },
  { phase: 'tech_design', label: 'Tech Design', file: '2.tech-design.md' },
  { phase: 'code_gen', label: 'Code Generation', file: '3.implementation.md' },
  { phase: 'code_review', label: 'Code Review', file: '4.code-review.md' },
]

const SDD_SKILL_NAME = 'sdd-workflow-skill'

// Mirrors resolve_sdd_skill_dir (crates/terrain-core/src/preset_skills.rs): an
// explicit TERRAIN_SDD_SKILL, then the deployed ~/.terrain/preset_skills root,
// then a dev/source tree, then the skills bundled with this package.
export function resolveSddSkillDir(repoPath) {
  const roots = []
  if (process.env.TERRAIN_SDD_SKILL) roots.push(process.env.TERRAIN_SDD_SKILL)
  roots.push(path.join(home(), '.terrain', 'preset_skills'))
  if (repoPath) roots.push(path.join(repoPath, 'preset_skills'))
  roots.push(path.join(process.cwd(), 'preset_skills'))
  for (const root of roots) {
    const dir = path.join(root, SDD_SKILL_NAME)
    if (isFile(path.join(dir, 'SKILL.md'))) return dir
  }
  try {
    const bundled = fileURLToPath(new URL(`../skills/${SDD_SKILL_NAME}`, import.meta.url))
    if (isFile(path.join(bundled, 'SKILL.md'))) return bundled
  } catch {
    return null
  }
  return null
}

// Terrain stores the active SDD session at <sdd root>/active.json as {"session_id": ...}
// (crates/terrain-core/src/assets/sdd.rs), not as a bare id file.
function readActiveSddSession(root) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(root, 'active.json'), 'utf8'))
    const id = data && typeof data.session_id === 'string' ? data.session_id.trim() : ''
    return id || null
  } catch {
    return null
  }
}

function sddTimestamp(file) {
  try {
    const d = fs.statSync(file).mtime
    const pad = (n) => String(n).padStart(2, '0')
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`
  } catch {
    return null
  }
}

export function sddStatus(project) {
  const root = path.join(home(), '.terrain', 'sdd', project.slug)
  const sessionsDir = path.join(root, 'sessions')
  const sessions = isDir(sessionsDir) ? fs.readdirSync(sessionsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : []
  const skillReady = Boolean(resolveSddSkillDir(project.repoPath))
  const stored = readActiveSddSession(root)
  const active = stored && isDir(path.join(sessionsDir, stored)) ? stored : sessions[0] || null
  if (!active) {
    const phases = SDD_PHASES.map((p) => ({ phase: p.phase, label: p.label, ready: false, output_path: null, updated_at: null }))
    return { project: project.slug, skill_ready: skillReady, local_root: root, workspace_dir: root, output_dir: '', active_session_id: null, sessions, phases, current_phase: phases[0].phase }
  }
  const workspace = path.join(sessionsDir, active)
  const outputs = path.join(workspace, 'outputs')
  const phases = SDD_PHASES.map((p) => {
    const file = path.join(outputs, p.file)
    const ready = isFile(file)
    return { phase: p.phase, label: p.label, ready, output_path: ready ? file : null, updated_at: ready ? sddTimestamp(file) : null }
  })
  const current = phases.find((p) => !p.ready) || phases[phases.length - 1]
  return { project: project.slug, skill_ready: skillReady, local_root: root, workspace_dir: workspace, output_dir: outputs, active_session_id: active, sessions, phases, current_phase: current.phase }
}

export function askRetrieve(project, query, limit = 6) {
  const hits = searchDocs(project, query, limit)
  if (hits.length === 0) throw new Error(`No knowledge passages matched "${query}" in project ${project.slug}.`)
  const passages = []
  for (const hit of hits) {
    const doc = readDoc(project, hit.path)
    const lines = doc.content.split(/\r?\n/)
    const anchor = hit.matches[0] ? hit.matches[0].line : 1
    const start = Math.max(1, anchor - 6)
    const end = Math.min(lines.length, anchor + 18)
    passages.push({ path: hit.path, score: hit.score, start_line: start, end_line: end, excerpt: lines.slice(start - 1, end).join('\n').slice(0, 1800) })
  }
  return { project: project.slug, query, mode: 'local retrieval (no LLM call was made)', passages }
}

export function sourceSlice(project, file, startLine, endLine, repoPath) {
  const repo = repoPath ? path.resolve(repoPath) : project.repoPath
  const resolved = path.isAbsolute(file) ? path.resolve(file) : path.resolve(repo, file)
  if (!inside(repo, resolved)) throw new Error('file must be inside the repository')
  if (!isFile(resolved)) throw new Error(`Source file "${file}" not found in ${repo}`)
  if (fs.statSync(resolved).size > MAX_FILE) throw new Error('Source file is too large to slice safely.')
  const lines = fs.readFileSync(resolved, 'utf8').split(/\r?\n/)
  const start = Math.max(1, Number(startLine) || 1)
  const end = Math.min(lines.length, Number(endLine) || lines.length)
  if (start > end) throw new Error(`startLine ${start} is after endLine ${end}`)
  return { repo_path: repo, file: path.relative(repo, resolved).split(path.sep).join('/'), start_line: start, end_line: end, total_lines: lines.length, content: truncate(lines.slice(start - 1, end).join('\n')) }
}

export function projectOverview(project) {
  const docs = walkDocs(project.root)
  const byArea = {}
  for (const doc of docs) {
    const area = doc.rel.includes('/') ? doc.rel.split('/')[0] : '(root)'
    byArea[area] = (byArea[area] || 0) + 1
  }
  return { project: project.slug, repo_path: project.repoPath, knowledge_root: project.root, meta: metaOf(project.root), doc_count: docs.length, doc_counts_by_area: byArea, freshness: freshness(project) }
}

export function listProjects() {
  const projects = readRegistry().map((entry) => {
    const root = path.join(entry.repo_path, '.terrain')
    const meta = metaOf(root)
    return { slug: entry.slug, repo_path: entry.repo_path, knowledge_present: isDir(root), doc_count: isDir(root) ? walkDocs(root).length : 0, generated_at: meta.generated_at || null, baseline_git_head: meta.baseline_git_head || null }
  })
  const discovered = findUp(process.cwd())
  const local = discovered ? fromRepo(discovered) : null
  if (local && !projects.some((p) => p.slug === local.slug)) {
    projects.push({ slug: local.slug, repo_path: local.repoPath, knowledge_present: true, doc_count: walkDocs(local.root).length, generated_at: local.meta.generated_at || null, baseline_git_head: local.meta.baseline_git_head || null, discovered_from_cwd: true })
  }
  return { registry_file: registryFile(), projects }
}

export function writeRemark(project, remark) {
  const text = String(remark || '').trim()
  if (!text) throw new Error('remark must not be empty')
  const file = path.join(project.root, 'project-note.md')
  fs.writeFileSync(file, `${text}\n`, 'utf8')
  return { project: project.slug, path: path.relative(project.repoPath, file).split(path.sep).join('/'), remark: text }
}

export function removeProject(project) {
  const projects = readRegistry()
  const remaining = projects.filter((p) => p.slug !== project.slug)
  if (remaining.length === projects.length) throw new Error(`Project "${project.slug}" is not in ${registryFile()}`)
  writeRegistry(remaining)
  return { project: project.slug, removed_from_registry: project.repoPath, knowledge_left_on_disk: fs.existsSync(project.root) }
}

function detectStack(repo) {
  const stack = []
  if (isFile(path.join(repo, 'Cargo.toml'))) stack.push('Rust')
  if (isFile(path.join(repo, 'package.json'))) stack.push('Node.js')
  if (isFile(path.join(repo, 'pyproject.toml'))) stack.push('Python')
  if (isFile(path.join(repo, 'go.mod'))) stack.push('Go')
  return stack
}

function structureLines(repo) {
  const out = []
  const skip = new Set(['.git', 'node_modules', 'target', 'dist', 'build', '.terrain', '.svelte-kit', '.next', '.DS_Store'])
  let entries = []
  try {
    entries = fs.readdirSync(repo, { withFileTypes: true }).filter((e) => !skip.has(e.name)).sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    return out
  }
  for (const entry of entries.slice(0, 80)) {
    if (entry.isDirectory()) {
      out.push(`  - ${entry.name}/`)
      try {
        const children = fs.readdirSync(path.join(repo, entry.name), { withFileTypes: true }).filter((e) => !skip.has(e.name)).slice(0, 12)
        for (const child of children) out.push(`    - ${child.name}${child.isDirectory() ? '/' : ''}`)
      } catch {
        // unreadable directory
      }
    } else out.push(`  - ${entry.name}`)
  }
  return out
}

export function scanProject(repoPath, slug) {
  const repo = path.resolve(repoPath)
  if (!isDir(repo)) throw new Error(`Repository path "${repo}" is not a directory.`)
  const root = path.join(repo, '.terrain')
  fs.mkdirSync(path.join(root, '.meta'), { recursive: true })
  fs.mkdirSync(path.join(root, 'knowledge'), { recursive: true })
  const effectiveSlug = slug || path.basename(repo)
  const oldMeta = metaOf(root)
  const docs = walkDocs(root)
  const head = git(repo, ['rev-parse', 'HEAD'])
  const stack = detectStack(repo)
  const index = [
    '---',
    'type: project',
    `project: ${effectiveSlug}`,
    `title: ${effectiveSlug}`,
    'source: .',
    '---',
    '',
    `# ${effectiveSlug}`,
    '',
    '## Repository',
    '',
    '`.`',
    '',
    '## Tech stack',
    '',
    ...(stack.length > 0 ? stack.map((s) => `- ${s}`) : ['- (not detected)']),
    '',
    '## Structure',
    '',
    ...structureLines(repo),
    '',
  ].join('\n')
  fs.writeFileSync(path.join(root, 'index.md'), index, 'utf8')
  const human = {
    project: effectiveSlug,
    repo_path: '.',
    generated_at: new Date().toISOString(),
    doc_count: docs.length,
    baseline_git_head: head,
    last_run_mode: 'scan-local',
    language: oldMeta.language || 'en',
  }
  fs.writeFileSync(path.join(root, '.meta', 'human.json'), `${JSON.stringify(human, null, 2)}\n`, 'utf8')
  const projects = readRegistry().filter((p) => p.slug !== effectiveSlug && path.resolve(p.repo_path) !== repo)
  projects.push({ slug: effectiveSlug, repo_path: repo })
  writeRegistry(projects)
  return { project: effectiveSlug, repo_path: repo, knowledge_root: root, index_bytes: Buffer.byteLength(index), doc_count: docs.length, baseline_git_head: head, tech_stack: stack, note: 'Local scan wrote .terrain/index.md and .meta/human.json. Litho/agent-context generation and the source index pack still need the Terrain CLI or a model run.' }
}

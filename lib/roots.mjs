import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { aghHome, isCategoryEnabled, isSkillEnabled, isSourceEnabled, noteFor, stateKey } from './state.mjs'

// Root discovery. Upstream scanned every agent ecosystem on the machine and let the user register
// extra folders and project workspaces. The same inventory is rebuilt here: AGH roots plus the
// well-known third-party agent directories, all read-only except the AGH-owned roots.

const HOME = () => process.env.HOME || process.env.USERPROFILE || ''

export function builtinRoots(state) {
  const home = HOME()
  const roots = [
    { id: 'global', scope: 'global', kind: 'agh', label: 'AGH global', path: join(aghHome(), 'skills'), writable: true },
    { id: 'project', scope: 'project', kind: 'agh', label: 'AGH project', path: join(process.cwd(), '.agh', 'skills'), writable: true },
  ]
  if (home) {
    const external = [
      ['claude-code', 'Claude Code', '.claude/skills'],
      ['codex', 'Codex', '.codex/skills'],
      ['copilot', 'Copilot', '.copilot/skills'],
      ['cursor', 'Cursor', '.cursor/skills'],
      ['windsurf', 'Windsurf', '.windsurf/skills'],
      ['qoder', 'Qoder', '.qoder/skills'],
      ['trae', 'Trae', '.trae/skills'],
      ['shared-agent', 'Shared Agent', '.agents/skills'],
      ['gemini', 'Gemini CLI', '.gemini/skills'],
    ]
    for (const [id, label, rel] of external) {
      const path = join(home, rel)
      roots.push({ id, scope: 'external', kind: 'third-party', label, path, writable: false })
    }
  }
  for (const source of state.customSources) {
    roots.push({ ...source, kind: source.kind || 'custom', writable: true, scope: source.scope || 'custom' })
  }
  for (const workspace of state.workspaces) {
    roots.push({
      id: `workspace:${workspace.id}`,
      scope: 'workspace',
      kind: 'workspace',
      label: workspace.label || workspace.id,
      path: join(workspace.path, '.agh', 'skills'),
      writable: true,
      workspace: workspace.id,
    })
  }
  return roots
}

export function findRoot(state, idOrScope) {
  const roots = builtinRoots(state)
  if (!idOrScope) return roots.find((root) => root.id === 'global')
  return roots.find((root) => root.id === idOrScope) || roots.find((root) => root.scope === idOrScope)
}

export function slugRe(name) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)
}

export function parseFrontmatter(raw) {
  const normalized = String(raw).replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return { fields: {}, body: normalized }
  const end = normalized.indexOf('\n---', 4)
  if (end === -1) return { fields: {}, body: normalized }
  const header = normalized.slice(4, end)
  const body = normalized.slice(end + 4).replace(/^\n+/, '')
  const fields = {}
  for (const line of header.split('\n')) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim())
    if (!match) continue
    fields[match[1].toLowerCase()] = match[2].replace(/^['"]|['"]$/g, '')
  }
  return { fields, body }
}

export function estimateTokens(value) {
  const source = typeof value === 'string' ? value : ''
  if (!source.trim()) return 0
  const latin = (source.match(/[A-Za-z0-9_]+/g) || []).length
  const cjk = (source.match(/[\u3400-\u9fff\u3040-\u30ff]/g) || []).length
  const other = source.replace(/[A-Za-z0-9_\s\u3400-\u9fff\u3040-\u30ff]/g, '').length
  return Math.max(1, Math.ceil(latin * 1.3 + cjk + other * 0.4))
}

function firstParagraph(body) {
  const line = body
    .split('\n')
    .map((item) => item.trim())
    .find((item) => item && !item.startsWith('#') && !item.startsWith('```'))
  return line ? line.slice(0, 240) : ''
}

export function readSkill(dir) {
  const file = join(dir, 'SKILL.md')
  if (!existsSync(file) || !statSync(file).isFile()) return null
  const { fields, body } = parseFrontmatter(readFileSync(file, 'utf8'))
  const description = fields.description || firstParagraph(body)
  return {
    name: fields.name || basename(dir),
    dir: basename(dir),
    description,
    body,
    fields,
    tokens: { description: estimateTokens(description), body: estimateTokens(body) },
    path: file,
  }
}

export function categoriesFor(state, scope, name) {
  const key = stateKey(scope, name)
  return Object.entries(state.categories)
    .filter(([, category]) => Array.isArray(category.skills) && category.skills.includes(key))
    .map(([id, category]) => ({ id, name: category.name || id, enabled: isCategoryEnabled(state, id) }))
}

export function scanRoot(state, root) {
  const out = { id: root.id, scope: root.scope, kind: root.kind, label: root.label, path: root.path, writable: root.writable, enabled: isSourceEnabled(state, root.path), skills: [] }
  if (!existsSync(root.path)) return out
  let entries = []
  try {
    entries = readdirSync(root.path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    return out
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const skill = readSkill(join(root.path, entry.name))
    if (!skill) continue
    const enabled = isSkillEnabled(state, root.scope, skill.dir) && isSkillEnabled(state, root.scope, skill.name) && out.enabled
    out.skills.push({
      name: skill.name,
      dir: skill.dir,
      description: skill.description,
      enabled,
      categories: categoriesFor(state, root.scope, skill.name),
      note: noteFor(state, root.scope, skill.name),
      tokens: skill.tokens,
      path: skill.path,
      root: root.id,
      scope: root.scope,
      writable: root.writable,
    })
  }
  return out
}

export function resolveSkill(state, name, rootId) {
  const roots = rootId ? [findRoot(state, rootId)].filter(Boolean) : builtinRoots(state)
  for (const root of roots) {
    if (!existsSync(root.path)) continue
    const direct = join(root.path, name)
    if (slugRe(name) && existsSync(join(direct, 'SKILL.md'))) {
      const skill = readSkill(direct)
      if (skill) return { root, skill }
    }
    for (const entry of readdirSync(root.path, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const skill = readSkill(join(root.path, entry.name))
      if (skill && (skill.name === name || skill.dir === name)) return { root, skill }
    }
  }
  return null
}

export function managedRoot(state, id) {
  const root = findRoot(state, id)
  if (!root) throw new Error(`unknown root: ${id}`)
  if (!root.writable) throw new Error(`root is read-only: ${root.path}`)
  return { ...root, path: resolve(root.path) }
}

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import {
  builtinRoots,
  categoriesFor,
  estimateTokens,
  findRoot,
  managedRoot,
  parseFrontmatter,
  readSkill,
  resolveSkill,
  scanRoot,
  slugRe,
} from './lib/roots.mjs'
import {
  aghHome,
  backupsBase,
  isCategoryEnabled,
  isSkillEnabled,
  isSourceEnabled,
  noteFor,
  readState,
  stateKey,
  statePath,
  trashBase,
  updateState,
  writeState,
} from './lib/state.mjs'
import { CATALOGS, fetchCatalogSkill, installCatalogSkill, searchCatalog } from './lib/catalog.mjs'
import { backupSkill, checkUpdates, installFromRepo, parseRepo, repoInfo, rollbackSkill } from './lib/repos.mjs'

// Skills manager for AGH.
//
// The upstream package shipped its capability as a host settings panel backed by host request
// routes and client slot rendering. AGH community plugins have no web slot surface, so the durable
// domain behaviour is exposed here as native tools: inventory across the AGH roots and the
// well-known third-party agent directories (read-only there), categorisation with notes, custom
// source folders, registered workspaces, the ClawHub and skills.sh discover catalogs, GitHub skill
// repositories with batch install, update review, backups and rollback, plus import/trash file
// management with provenance. Mutable state lives in $AGH_HOME/state, never in a skill file.

const Kind = Symbol.for('TypeBox.Kind')
const str = (options = {}) => ({ [Kind]: 'String', type: 'string', ...options })
const num = (options = {}) => ({ [Kind]: 'Number', type: 'number', ...options })
const bool = (options = {}) => ({ [Kind]: 'Boolean', type: 'boolean', ...options })
const arr = (items, options = {}) => ({ [Kind]: 'Array', type: 'array', items, ...options })
const obj = (properties, required = []) => ({ [Kind]: 'Object', type: 'object', properties, required, additionalProperties: false })

const READ_META = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }
const NETWORK_META = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true }
const WRITE_META = { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false }
const NETWORK_WRITE_META = { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true }
const REMOVE_META = { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: false }

const ROOT_SCHEMA = str({ description: 'Root id: global, project, a custom source id, workspace:<id>, or a read-only third-party id. Defaults to every root.' })
const SCOPE_SCHEMA = str({ enum: ['global', 'project', 'external', 'custom', 'workspace'], description: 'Restrict to one root scope. Optional.' })

function text(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] }
}

function failure(message) {
  return { content: [{ type: 'text', text: message }], isError: true }
}

function errorText(tool, error) {
  return failure(`${tool} failed: ${error instanceof Error ? error.message : String(error)}`)
}

function nowId(prefix) {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${prefix}`
}

function ensureDir(path) {
  mkdirSync(path, { recursive: true })
}

function readZip(buffer) {
  const EOCD = 0x06054b50
  let eocd = -1
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 66000); i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD) {
      eocd = i
      break
    }
  }
  if (eocd === -1) throw new Error('not a zip archive: end of central directory not found')
  const total = buffer.readUInt16LE(eocd + 10)
  let offset = buffer.readUInt32LE(eocd + 16)
  const files = []
  for (let index = 0; index < total; index += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('corrupt zip: bad central directory entry')
    const method = buffer.readUInt16LE(offset + 10)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    offset += 46 + nameLength + extraLength + commentLength
    if (name.endsWith('/')) continue
    const localName = buffer.readUInt16LE(localOffset + 26)
    const localExtra = buffer.readUInt16LE(localOffset + 28)
    const start = localOffset + 30 + localName + localExtra
    const raw = buffer.subarray(start, start + compressedSize)
    files.push({ name, data: method === 0 ? Buffer.from(raw) : inflateRawSync(raw) })
  }
  return files
}

function commonTopDir(names) {
  if (!names.length) return ''
  const first = names[0].split('/')[0]
  if (names.every((name) => name.startsWith(`${first}/`))) return `${first}/`
  return ''
}

function listTrash() {
  const base = trashBase()
  if (!existsSync(base)) return []
  const entries = []
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const manifestPath = join(base, entry.name, 'manifest.json')
    let manifest = null
    if (existsSync(manifestPath)) {
      try {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      } catch {
        manifest = null
      }
    }
    entries.push({ id: entry.name, manifest, path: join(base, entry.name) })
  }
  return entries.sort((a, b) => (a.id < b.id ? 1 : -1))
}

function withinRoot(rootPath, candidate) {
  const base = resolve(rootPath)
  const target = resolve(candidate)
  return target === base || target.startsWith(`${base}/`)
}

function sortCategories(state) {
  return Object.entries(state.categories)
    .map(([id, value]) => ({
      id,
      name: value.name || id,
      order: Number(value.order) || 0,
      skills: Array.isArray(value.skills) ? value.skills : [],
      enabled: isCategoryEnabled(state, id),
    }))
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
}

const SKILL_FILE = new URL('./skills/skills-manager/SKILL.md', import.meta.url)
const SKILL_DOC = {
  name: 'skills-manager',
  description:
    'Inventory, categorise, discover, install and maintain agent skills across the AGH roots, third-party agent directories and GitHub skill repositories with the skills_* tools.',
  body: `# Skills manager

Use this skill when a request is about the agent skills on this machine or in the current project:
what exists, what each costs in prompt tokens, which are switched off, how they are grouped and
annotated, where new ones come from, and how to install, update, back up or remove one.

## Roots

- \`global\` — \`$AGH_HOME/skills\`
- \`project\` — \`<cwd>/.agh/skills\`
- custom sources registered with \`skills_sources\`
- workspaces registered with \`skills_workspaces\` (\`<path>/.agh/skills\`)
- read-only third-party agent directories (Claude Code, Codex, Copilot, Cursor, Windsurf, Qoder,
  Trae, Shared Agent, Gemini CLI). Those files are only ever read.

Durable state lives in \`$AGH_HOME/state/skills-manager.json\`; trashed skills go to
\`$AGH_HOME/trash/skills-manager/<id>/\` with provenance, backups to \`$AGH_HOME/backups/skills-manager/\`.

## Workflow

1. \`skills_list\` for the inventory, \`skills_detail\` for one body.
2. \`skills_set_enabled\` on a skill, source or category to switch things off without deleting.
3. \`skills_categories\` and \`skills_note\` to organise and annotate.
4. \`skills_discover\` then \`skills_catalog_install\` for community skills.
5. \`skills_repos\` + \`skills_repo_install\` + \`skills_repo_updates\` for GitHub repositories.
6. \`skills_import\` (folder, single SKILL.md or ZIP), \`skills_create\`, \`skills_trash\`, \`skills_restore\`, \`skills_purge\`.
`,
}

function skillBody() {
  try {
    return readFileSync(SKILL_FILE, 'utf8')
  } catch {
    return SKILL_DOC.body
  }
}

const PLUGIN = {
  name: 'skills-manager',
  inject: ['tools', 'skills'],
  apply(ctx) {
    ctx.skills.register({ name: SKILL_DOC.name, description: SKILL_DOC.description, body: skillBody() })

    ctx.tools.register({
      name: 'skills_list',
      description:
        'List agent skills across the AGH global/project roots, custom sources, workspaces and read-only third-party agent directories, with enabled state, categories, notes and token estimates. / 列出各技能根目录的技能、启用状态、分类、备注与 Token 估算。',
      parameters: obj({
        root: ROOT_SCHEMA,
        scope: SCOPE_SCHEMA,
        query: str({ description: 'Case-insensitive filter on skill name or description.' }),
        enabledOnly: bool({ description: 'Only return skills that are currently enabled.' }),
      }),
      meta: { ...READ_META },
      async execute(args = {}) {
        try {
          const state = readState()
          let roots = builtinRoots(state)
          if (args.root) {
            const root = findRoot(state, args.root)
            if (!root) return failure(`unknown root: ${args.root}`)
            roots = [root]
          } else if (args.scope) {
            roots = roots.filter((root) => root.scope === args.scope)
          }
          const scanned = roots.map((root) => scanRoot(state, root))
          const query = String(args.query || '').toLowerCase()
          const filtered = scanned.map((root) => ({
            ...root,
            skills: root.skills.filter((skill) => {
              if (args.enabledOnly === true && !skill.enabled) return false
              if (!query) return true
              return skill.name.toLowerCase().includes(query) || skill.description.toLowerCase().includes(query)
            }),
          }))
          const totals = filtered.reduce(
            (acc, root) => {
              acc.roots += 1
              acc.skills += root.skills.length
              acc.enabled += root.skills.filter((skill) => skill.enabled).length
              return acc
            },
            { roots: 0, skills: 0, enabled: 0 },
          )
          return text({
            totals,
            roots: filtered,
            categories: sortCategories(state),
            stateFile: statePath(),
            note: 'Third-party agent roots are read-only; their enabled flags reflect manager state only.',
          })
        } catch (error) {
          return errorText('skills_list', error)
        }
      },
    })

    ctx.tools.register({
      name: 'skills_detail',
      description:
        'Read one skill: frontmatter, full SKILL.md body, description and body token split, categories, notes and provenance. / 读取单个技能的元数据、正文与 Token 拆分。',
      parameters: obj(
        {
          name: str({ minLength: 1, description: 'Skill folder name or the name declared in its frontmatter.' }),
          root: ROOT_SCHEMA,
        },
        ['name'],
      ),
      meta: { ...READ_META },
      async execute(args = {}) {
        try {
          const state = readState()
          const found = resolveSkill(state, args.name, args.root)
          if (!found) return failure(`skill not found: ${args.name}`)
          const { root, skill } = found
          return text({
            root: root.id,
            scope: root.scope,
            writable: root.writable,
            name: skill.name,
            dir: skill.dir,
            path: skill.path,
            enabled: isSkillEnabled(state, root.scope, skill.name) && isSkillEnabled(state, root.scope, skill.dir) && isSourceEnabled(state, root.path),
            categories: categoriesFor(state, root.scope, skill.name),
            note: noteFor(state, root.scope, skill.name),
            provenance: state.provenance[stateKey(root.scope, skill.name)] || null,
            description: skill.description,
            fields: skill.fields,
            tokens: skill.tokens,
            body: skill.body,
          })
        } catch (error) {
          return errorText('skills_detail', error)
        }
      },
    })

    ctx.tools.register({
      name: 'skills_set_enabled',
      description:
        'Enable or disable one skill, a whole source root or a whole category by recording manager state only; no skill file is rewritten. / 通过记录管理状态启用或停用技能、来源根或分类，不修改技能文件。',
      parameters: obj(
        {
          target: str({ enum: ['skill', 'source', 'category'], description: 'What to toggle. Defaults to skill.' }),
          name: str({ description: 'Skill name, root id or category id, depending on target.' }),
          enabled: bool({ description: 'true to enable, false to disable.' }),
          root: ROOT_SCHEMA,
        },
        ['name', 'enabled'],
      ),
      meta: { ...WRITE_META },
      async execute(args = {}) {
        try {
          const target = args.target === 'source' || args.target === 'category' ? args.target : 'skill'
          const enabled = args.enabled !== false
          const result = updateState((state) => {
            if (target === 'source') {
              const root = findRoot(state, args.name)
              if (!root) throw new Error(`unknown root: ${args.name}`)
              if (enabled) delete state.disabledSources[root.path]
              else state.disabledSources[root.path] = true
              return { target, root: root.id, path: root.path, enabled }
            }
            if (target === 'category') {
              if (!state.categories[args.name]) throw new Error(`unknown category: ${args.name}`)
              if (enabled) delete state.disabledCategories[args.name]
              else state.disabledCategories[args.name] = true
              return { target, category: args.name, enabled }
            }
            const found = resolveSkill(state, args.name, args.root)
            if (!found) throw new Error(`skill not found: ${args.name}`)
            for (const key of new Set([found.skill.dir, found.skill.name])) {
              const id = stateKey(found.root.scope, key)
              if (enabled) delete state.disabled[id]
              else state.disabled[id] = true
            }
            return { target, name: found.skill.name, root: found.root.id, enabled }
          })
          return text({ ...result.result, stateFile: result.file })
        } catch (error) {
          return errorText('skills_set_enabled', error)
        }
      },
    })

    ctx.tools.register({
      name: 'skills_create',
      description: 'Create a new skill folder with a SKILL.md under a writable root and record its provenance. / 在可写根目录中新建技能目录与 SKILL.md。',
      parameters: obj(
        {
          name: str({ pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$', description: 'Folder-safe skill slug.' }),
          description: str({ minLength: 1, description: 'One-line description written to the frontmatter.' }),
          body: str({ description: 'Optional Markdown body. Defaults to a short scaffold.' }),
          root: ROOT_SCHEMA,
        },
        ['name', 'description'],
      ),
      meta: { ...WRITE_META },
      async execute(args = {}) {
        try {
          if (!slugRe(args.name)) return failure('skill name must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')
          const state = readState()
          const root = managedRoot(state, args.root || 'global')
          ensureDir(root.path)
          const target = join(root.path, args.name)
          if (existsSync(target)) return failure(`skill already exists: ${target}`)
          const body = typeof args.body === 'string' && args.body.trim() ? args.body.trim() : `# ${args.name}\n\nDescribe when this skill applies and how to use it.\n`
          mkdirSync(target, { recursive: false })
          writeFileSync(
            join(target, 'SKILL.md'),
            `---\nname: ${args.name}\ndescription: ${args.description.replace(/\s+/g, ' ').trim()}\n---\n\n${body}`,
            'utf8',
          )
          updateState((next) => {
            next.provenance[stateKey(root.scope, args.name)] = { kind: 'created', at: new Date().toISOString(), root: root.id }
          })
          return text({ created: true, root: root.id, scope: root.scope, path: join(target, 'SKILL.md') })
        } catch (error) {
          return errorText('skills_create', error)
        }
      },
    })

    ctx.tools.register({
      name: 'skills_import',
      description:
        'Import a skill from a folder, a single SKILL.md, or a ZIP archive into a chosen root, refusing to overwrite and recording provenance. / 从目录、单个 SKILL.md 或 ZIP 包导入技能，不覆盖已有技能并记录来源。',
      parameters: obj(
        {
          source: str({ minLength: 1, description: 'Absolute or relative path to a skill folder, SKILL.md, or .zip archive.' }),
          name: str({ pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$', description: 'Optional target folder name.' }),
          root: ROOT_SCHEMA,
        },
        ['source'],
      ),
      meta: { ...WRITE_META },
      async execute(args = {}) {
        try {
          const state = readState()
          const root = managedRoot(state, args.root || 'global')
          ensureDir(root.path)
          const sourcePath = resolve(args.source)
          if (!existsSync(sourcePath)) return failure(`source path does not exist: ${sourcePath}`)
          const stats = statSync(sourcePath)
          if (stats.isFile() && basename(sourcePath).toLowerCase().endsWith('.zip')) {
            const dirName = args.name || basename(sourcePath, basename(sourcePath).slice(-4))
            if (!slugRe(dirName)) return failure(`invalid target folder name: ${dirName}`)
            const target = join(root.path, dirName)
            if (existsSync(target)) return failure(`skill already exists: ${target}`)
            const files = readZip(readFileSync(sourcePath))
            if (!files.some((file) => file.name.toLowerCase().endsWith('skill.md'))) return failure('archive contains no SKILL.md')
            const prefix = commonTopDir(files.map((file) => file.name))
            for (const file of files) {
              const rel = prefix ? file.name.slice(prefix.length) : file.name
              if (!rel || rel.endsWith('/') || rel.split('/').includes('..')) continue
              const dest = join(target, rel)
              ensureDir(dirname(dest))
              writeFileSync(dest, file.data)
            }
            updateState((next) => {
              next.provenance[stateKey(root.scope, dirName)] = { kind: 'import', from: sourcePath, at: new Date().toISOString(), root: root.id }
            })
            return text({ imported: true, from: sourcePath, root: root.id, path: target, files: files.length, name: dirName })
          }
          if (stats.isDirectory()) {
            const dirName = args.name || basename(sourcePath)
            if (!slugRe(dirName)) return failure(`invalid target folder name: ${dirName}`)
            if (!existsSync(join(sourcePath, 'SKILL.md'))) return failure(`folder has no SKILL.md: ${sourcePath}`)
            const target = join(root.path, dirName)
            if (existsSync(target)) return failure(`skill already exists: ${target}`)
            cpSync(sourcePath, target, { recursive: true, errorOnExist: true, force: false })
            const skill = readSkill(target)
            updateState((next) => {
              next.provenance[stateKey(root.scope, dirName)] = { kind: 'import', from: sourcePath, at: new Date().toISOString(), root: root.id }
            })
            return text({ imported: true, from: sourcePath, root: root.id, path: target, name: skill ? skill.name : dirName })
          }
          if (basename(sourcePath).toLowerCase() !== 'skill.md') {
            return failure('import source must be a skill folder, a SKILL.md file, or a .zip archive')
          }
          const dirName = args.name || basename(dirname(sourcePath))
          if (!slugRe(dirName)) return failure(`invalid target folder name: ${dirName}`)
          const target = join(root.path, dirName)
          if (existsSync(target)) return failure(`skill already exists: ${target}`)
          ensureDir(target)
          cpSync(sourcePath, join(target, 'SKILL.md'), { errorOnExist: true, force: false })
          updateState((next) => {
            next.provenance[stateKey(root.scope, dirName)] = { kind: 'import', from: sourcePath, at: new Date().toISOString(), root: root.id }
          })
          return text({ imported: true, from: sourcePath, root: root.id, path: target, name: dirName })
        } catch (error) {
          return errorText('skills_import', error)
        }
      },
    })

    ctx.tools.register({
      name: 'skills_trash',
      description:
        'Move one skill into the manager trash together with its provenance and categories instead of deleting it. / 将技能连同来源与分类信息移入回收站，而不是直接删除。',
      parameters: obj(
        {
          name: str({ minLength: 1, description: 'Skill folder name or frontmatter name.' }),
          root: ROOT_SCHEMA,
        },
        ['name'],
      ),
      meta: { ...REMOVE_META },
      async execute(args = {}) {
        try {
          const state = readState()
          const found = resolveSkill(state, args.name, args.root)
          if (!found) return failure(`skill not found: ${args.name}`)
          if (!found.root.writable) return failure(`root is read-only: ${found.root.path}`)
          const sourceDir = join(found.root.path, found.skill.dir)
          const id = nowId(`${found.root.id}-${found.skill.dir}`)
          const entry = join(trashBase(), id)
          ensureDir(entry)
          const key = stateKey(found.root.scope, found.skill.name)
          const manifest = {
            id,
            root: found.root.id,
            scope: found.root.scope,
            name: found.skill.name,
            dir: found.skill.dir,
            path: sourceDir,
            trashedAt: new Date().toISOString(),
            provenance: state.provenance[key] || null,
            categories: categoriesFor(state, found.root.scope, found.skill.name).map((item) => item.id),
            note: noteFor(state, found.root.scope, found.skill.name),
          }
          // Write the manifest first so a moved skill folder is always restorable, and roll the
          // entry directory back if the rename itself fails.
          writeFileSync(join(entry, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
          try {
            renameSync(sourceDir, join(entry, 'skill'))
          } catch (moveError) {
            rmSync(entry, { recursive: true, force: true })
            throw moveError
          }
          updateState((next) => {
            delete next.provenance[key]
            for (const category of Object.values(next.categories)) {
              if (Array.isArray(category.skills)) category.skills = category.skills.filter((item) => item !== key)
            }
          })
          return text({ trashed: true, id, root: found.root.id, from: sourceDir, restoreWith: { id } })
        } catch (error) {
          return errorText('skills_trash', error)
        }
      },
    })

    ctx.tools.register({
      name: 'skills_restore',
      description:
        'Restore a trashed skill to its recorded root after validating the target still lies under a managed skills root. / 校验目标仍在受管技能根目录后，将回收站技能恢复到原位置。',
      parameters: obj({
        id: str({ description: 'Trash entry id from skills_trash. Omit or pass "list" to list the trash.' }),
      }),
      meta: { ...WRITE_META },
      async execute(args = {}) {
        try {
          const entries = listTrash()
          if (!args.id || args.id === 'list') return text({ entries: entries.map((entry) => ({ id: entry.id, manifest: entry.manifest })) })
          const entry = entries.find((item) => item.id === args.id)
          if (!entry || !entry.manifest) return failure(`trash entry not found: ${args.id}`)
          const manifest = entry.manifest
          if (typeof manifest.path !== 'string' || !isAbsolute(manifest.path)) return failure('trash entry has no absolute original path')
          const state = readState()
          const root = findRoot(state, manifest.root) || findRoot(state, manifest.scope)
          if (!root || !root.writable) return failure(`trash entry points to a root that is no longer managed: ${manifest.root}`)
          ensureDir(root.path)
          if (!withinRoot(root.path, manifest.path)) return failure(`restore target escapes the managed root: ${manifest.path}`)
          if (existsSync(manifest.path)) return failure(`restore target already exists: ${manifest.path}`)
          ensureDir(dirname(manifest.path))
          renameSync(join(entry.path, 'skill'), manifest.path)
          rmSync(entry.path, { recursive: true, force: true })
          updateState((next) => {
            const key = stateKey(manifest.scope, manifest.name)
            if (manifest.provenance) next.provenance[key] = manifest.provenance
            for (const category of manifest.categories || []) {
              if (next.categories[category] && !next.categories[category].skills.includes(key)) next.categories[category].skills.push(key)
            }
          })
          return text({ restored: true, id: entry.id, path: manifest.path, root: root.id, categories: manifest.categories || [] })
        } catch (error) {
          return errorText('skills_restore', error)
        }
      },
    })

    ctx.tools.register({
      name: 'skills_purge',
      description:
        'Permanently delete one trash entry (or every entry older than a given age) without touching live skills. / 永久删除回收站条目，不触碰在用技能。',
      parameters: obj(
        {
          id: str({ description: 'Trash entry id, or "all" to purge every entry. Defaults to listing.' }),
          olderThanDays: num({ description: 'Only purge entries trashed at least this many days ago.' }),
          confirm: bool({ description: 'Must be true to delete anything.' }),
        },
        ['confirm'],
      ),
      meta: { ...REMOVE_META },
      async execute(args = {}) {
        try {
          const entries = listTrash()
          if (!args.id || args.id === 'list') return text({ entries: entries.map((entry) => ({ id: entry.id, manifest: entry.manifest })), purged: [] })
          if (args.confirm !== true) return failure('skills_purge requires confirm: true')
          const cutoff = Number(args.olderThanDays) > 0 ? Date.now() - Number(args.olderThanDays) * 86400000 : null
          const targets =
            args.id === 'all'
              ? entries.filter((entry) => (cutoff === null ? true : Date.parse(entry.manifest?.trashedAt || 0) <= cutoff))
              : entries.filter((entry) => entry.id === args.id)
          const purged = []
          for (const entry of targets) {
            rmSync(entry.path, { recursive: true, force: true })
            purged.push(entry.id)
          }
          return text({ purged, remaining: entries.filter((entry) => !purged.includes(entry.id)).map((entry) => entry.id) })
        } catch (error) {
          return errorText('skills_purge', error)
        }
      },
    })

    ctx.tools.register({
      name: 'skills_discover',
      description:
        'Search the ClawHub and skills.sh community skill catalogs by keyword and show name, author, stars and install count. / 在 ClawHub 与 skills.sh 社区技能目录中按关键词搜索。',
      parameters: obj(
        {
          query: str({ description: 'Search keywords.' }),
          catalog: str({ enum: ['clawhub', 'skills-sh', 'all'], description: 'Catalog to search. Defaults to all.' }),
          limit: num({ description: 'Maximum results per catalog (1-50). Defaults to 20.' }),
        },
        ['query'],
      ),
      meta: { ...NETWORK_META },
      async execute(args = {}) {
        try {
          const catalogs = args.catalog && args.catalog !== 'all' ? [args.catalog] : Object.keys(CATALOGS)
          const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50)
          const results = []
          const errors = []
          for (const catalog of catalogs) {
            try {
              const found = await searchCatalog(catalog, args.query, limit)
              results.push({ catalog, url: found.url, items: found.items })
            } catch (error) {
              errors.push({ catalog, message: error instanceof Error ? error.message : String(error) })
            }
          }
          if (!results.length) return failure(`catalog search failed: ${errors.map((item) => `${item.catalog}: ${item.message}`).join('; ')}`)
          return text({ query: args.query, catalogs: results, errors })
        } catch (error) {
          return errorText('skills_discover', error)
        }
      },
    })

    ctx.tools.register({
      name: 'skills_catalog_install',
      description:
        'Install a community skill from ClawHub or skills.sh into a chosen writable root and record its catalog provenance. / 将社区目录中的技能安装到指定可写根目录并记录来源。',
      parameters: obj(
        {
          catalog: str({ enum: ['clawhub', 'skills-sh'], description: 'Source catalog.' }),
          slug: str({ minLength: 1, description: 'Catalog skill slug from skills_discover.' }),
          name: str({ pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$', description: 'Optional target folder name.' }),
          root: ROOT_SCHEMA,
        },
        ['catalog', 'slug'],
      ),
      meta: { ...NETWORK_WRITE_META },
      async execute(args = {}) {
        try {
          const state = readState()
          const root = managedRoot(state, args.root || 'global')
          ensureDir(root.path)
          const detail = await fetchCatalogSkill(args.catalog, args.slug)
          const installed = installCatalogSkill(detail, root.path, args.name)
          updateState((next) => {
            next.provenance[stateKey(root.scope, args.name || args.slug)] = {
              kind: 'catalog',
              catalog: detail.catalog,
              slug: detail.slug,
              url: detail.url,
              at: new Date().toISOString(),
              root: root.id,
            }
          })
          return text({ installed: true, catalog: detail.catalog, slug: detail.slug, root: root.id, path: installed.target, url: detail.url })
        } catch (error) {
          return errorText('skills_catalog_install', error)
        }
      },
    })

    ctx.tools.register({
      name: 'skills_categories',
      description:
        'List, create, rename, delete and sort skill categories, assign or move skills between them, and toggle a whole category. / 列出、新建、重命名、删除、排序分类，分配或移动技能，并整分类启停。',
      parameters: obj(
        {
          action: str({ enum: ['list', 'create', 'rename', 'delete', 'assign', 'move', 'sort', 'toggle'], description: 'Category operation. Defaults to list.' }),
          category: str({ description: 'Category id (kebab-case slug).' }),
          name: str({ description: 'Display name for create/rename.' }),
          skill: str({ description: 'Skill name for assign/move.' }),
          root: ROOT_SCHEMA,
          position: num({ description: 'Sort position starting at 0.' }),
          enabled: bool({ description: 'Target enabled state for toggle.' }),
        },
        ['action'],
      ),
      meta: { ...WRITE_META },
      async execute(args = {}) {
        try {
          const action = args.action || 'list'
          if (action === 'list') return text({ categories: sortCategories(readState()) })
          if (action === 'create') {
            if (!args.category || !slugRe(args.category)) return failure('category must be a kebab-case slug')
            const result = updateState((state) => {
              if (state.categories[args.category]) throw new Error(`category already exists: ${args.category}`)
              state.categories[args.category] = { name: args.name || args.category, order: Number(args.position) || 0, skills: [] }
              return state.categories[args.category]
            })
            return text({ created: true, category: args.category, value: result.result })
          }
          if (action === 'rename') {
            const result = updateState((state) => {
              const category = state.categories[args.category]
              if (!category) throw new Error(`unknown category: ${args.category}`)
              if (!args.name) throw new Error('rename needs a name')
              category.name = args.name
              return category
            })
            return text({ renamed: true, category: args.category, value: result.result })
          }
          if (action === 'delete') {
            const result = updateState((state) => {
              if (!state.categories[args.category]) throw new Error(`unknown category: ${args.category}`)
              const removed = state.categories[args.category]
              delete state.categories[args.category]
              delete state.disabledCategories[args.category]
              return removed
            })
            return text({ deleted: true, category: args.category, previous: result.result })
          }
          if (action === 'assign') {
            const result = updateState((state) => {
              const category = state.categories[args.category]
              if (!category) throw new Error(`unknown category: ${args.category}`)
              const found = resolveSkill(state, args.skill, args.root)
              if (!found) throw new Error(`skill not found: ${args.skill}`)
              const key = stateKey(found.root.scope, found.skill.name)
              category.skills = Array.isArray(category.skills) ? category.skills : []
              if (!category.skills.includes(key)) category.skills.push(key)
              return category.skills
            })
            return text({ assigned: true, category: args.category, members: result.result })
          }
          if (action === 'move') {
            const result = updateState((state) => {
              const found = resolveSkill(state, args.skill, args.root)
              if (!found) throw new Error(`skill not found: ${args.skill}`)
              const key = stateKey(found.root.scope, found.skill.name)
              for (const [id, category] of Object.entries(state.categories)) {
                if (id === args.category) continue
                if (Array.isArray(category.skills)) category.skills = category.skills.filter((item) => item !== key)
              }
              const target = state.categories[args.category]
              if (!target) throw new Error(`unknown category: ${args.category}`)
              target.skills = Array.isArray(target.skills) ? target.skills : []
              if (!target.skills.includes(key)) target.skills.push(key)
              return { key, category: args.category }
            })
            return text({ moved: true, ...result.result })
          }
          if (action === 'sort') {
            const order = Array.isArray(args.category) ? args.category : String(args.category || '').split(',').filter(Boolean)
            const result = updateState((state) => {
              const ids = order.length ? order : sortCategories(state).map((item) => item.id)
              ids.forEach((id, index) => {
                if (!state.categories[id]) throw new Error(`unknown category: ${id}`)
                state.categories[id].order = index
              })
              return ids
            })
            return text({ sorted: result.result })
          }
          const result = updateState((state) => {
            if (!state.categories[args.category]) throw new Error(`unknown category: ${args.category}`)
            const enabled = args.enabled !== false
            if (enabled) delete state.disabledCategories[args.category]
            else state.disabledCategories[args.category] = true
            return { category: args.category, enabled }
          })
          return text({ toggled: true, ...result.result })
        } catch (error) {
          return errorText('skills_categories', error)
        }
      },
    })

    ctx.tools.register({
      name: 'skills_note',
      description: 'Read, set or clear the manager note attached to one skill without touching its files. / 读取、设置或清除技能的备注，不修改技能文件。',
      parameters: obj(
        {
          name: str({ minLength: 1, description: 'Skill name.' }),
          note: str({ description: 'Note text. Empty string clears the note; omit to read it.' }),
          root: ROOT_SCHEMA,
        },
        ['name'],
      ),
      meta: { ...WRITE_META },
      async execute(args = {}) {
        try {
          const state = readState()
          const found = resolveSkill(state, args.name, args.root)
          if (!found) return failure(`skill not found: ${args.name}`)
          const key = stateKey(found.root.scope, found.skill.name)
          if (typeof args.note !== 'string') return text({ name: found.skill.name, root: found.root.id, note: noteFor(state, found.root.scope, found.skill.name) })
          const value = args.note.trim()
          updateState((next) => {
            if (value) next.notes[key] = value
            else delete next.notes[key]
          })
          return text({ name: found.skill.name, root: found.root.id, note: value, cleared: value === '' })
        } catch (error) {
          return errorText('skills_note', error)
        }
      },
    })

    ctx.tools.register({
      name: 'skills_sources',
      description:
        'List, add, update or remove custom skill source folders (optionally project-scoped) that extend the built-in roots. / 列出、添加、修改或删除自定义技能来源目录。',
      parameters: obj(
        {
          action: str({ enum: ['list', 'add', 'update', 'remove'], description: 'Source operation. Defaults to list.' }),
          id: str({ description: 'Custom source id (kebab-case).' }),
          path: str({ description: 'Absolute folder holding skill directories.' }),
          label: str({ description: 'Human label.' }),
          scope: str({ enum: ['global', 'project', 'custom'], description: 'Source scope. Defaults to custom.' }),
        },
        ['action'],
      ),
      meta: { ...WRITE_META },
      async execute(args = {}) {
        try {
          const action = args.action || 'list'
          if (action === 'list') return text({ sources: readState().customSources })
          if (action === 'add' || action === 'update') {
            if (!args.id || !slugRe(args.id)) return failure('source id must be a kebab-case slug')
            if (!args.path) return failure('source path is required')
            const full = resolve(args.path)
            if (!existsSync(full) || !statSync(full).isDirectory()) return failure(`source folder does not exist: ${full}`)
            const result = updateState((state) => {
              const index = state.customSources.findIndex((item) => item.id === args.id)
              if (action === 'add' && index !== -1) throw new Error(`source already exists: ${args.id}`)
              if (action === 'update' && index === -1) throw new Error(`unknown source: ${args.id}`)
              const value = { id: args.id, path: full, label: args.label || args.id, scope: args.scope || 'custom', kind: 'custom', writable: true }
              if (index === -1) state.customSources.push(value)
              else state.customSources[index] = { ...state.customSources[index], ...value }
              return value
            })
            return text({ saved: true, source: result.result, stateFile: result.file })
          }
          const result = updateState((state) => {
            const index = state.customSources.findIndex((item) => item.id === args.id)
            if (index === -1) throw new Error(`unknown source: ${args.id}`)
            const [removed] = state.customSources.splice(index, 1)
            delete state.disabledSources[removed.path]
            return removed
          })
          return text({ removed: true, source: result.result })
        } catch (error) {
          return errorText('skills_sources', error)
        }
      },
    })

    ctx.tools.register({
      name: 'skills_workspaces',
      description: 'List, register or unregister project workspaces whose .agh/skills folder becomes an install target. / 列出、注册或注销项目工作区，其 .agh/skills 可作为安装目标。',
      parameters: obj(
        {
          action: str({ enum: ['list', 'add', 'remove'], description: 'Workspace operation. Defaults to list.' }),
          id: str({ description: 'Workspace id (kebab-case).' }),
          path: str({ description: 'Absolute workspace directory.' }),
          label: str({ description: 'Human label.' }),
        },
        ['action'],
      ),
      meta: { ...WRITE_META },
      async execute(args = {}) {
        try {
          const action = args.action || 'list'
          if (action === 'list') return text({ workspaces: readState().workspaces })
          if (action === 'add') {
            if (!args.id || !slugRe(args.id)) return failure('workspace id must be a kebab-case slug')
            if (!args.path) return failure('workspace path is required')
            const full = resolve(args.path)
            if (!existsSync(full) || !statSync(full).isDirectory()) return failure(`workspace does not exist: ${full}`)
            const result = updateState((state) => {
              if (state.workspaces.some((item) => item.id === args.id)) throw new Error(`workspace already exists: ${args.id}`)
              const value = { id: args.id, path: full, label: args.label || basename(full) }
              state.workspaces.push(value)
              return value
            })
            return text({ registered: true, workspace: result.result, skillsRoot: join(full, '.agh', 'skills') })
          }
          const result = updateState((state) => {
            const index = state.workspaces.findIndex((item) => item.id === args.id)
            if (index === -1) throw new Error(`unknown workspace: ${args.id}`)
            const [removed] = state.workspaces.splice(index, 1)
            return removed
          })
          return text({ removed: true, workspace: result.result })
        } catch (error) {
          return errorText('skills_workspaces', error)
        }
      },
    })

    ctx.tools.register({
      name: 'skills_repos',
      description:
        'List, subscribe, refresh (star count) or unsubscribe GitHub skill repositories tracked by the manager. / 列出、订阅、刷新星标或取消订阅受管 GitHub 技能仓库。',
      parameters: obj(
        {
          action: str({ enum: ['list', 'add', 'refresh', 'remove'], description: 'Repository operation. Defaults to list.' }),
          repo: str({ description: 'owner/name or GitHub URL.' }),
        },
        ['action'],
      ),
      meta: { ...NETWORK_META },
      async execute(args = {}) {
        try {
          const action = args.action || 'list'
          if (action === 'list') return text({ repositories: readState().repositories })
          const repo = parseRepo(args.repo)
          if (action === 'add') {
            const info = await repoInfo(repo.fullName)
            const result = updateState((state) => {
              if (state.repositories.some((item) => item.fullName === info.fullName)) throw new Error(`repository already subscribed: ${info.fullName}`)
              const value = { id: info.fullName.replace('/', '--').toLowerCase(), ...info, addedAt: new Date().toISOString() }
              state.repositories.push(value)
              return value
            })
            return text({ subscribed: true, repository: result.result })
          }
          if (action === 'refresh') {
            const info = await repoInfo(repo.fullName)
            const result = updateState((state) => {
              const index = state.repositories.findIndex((item) => item.fullName === info.fullName)
              if (index === -1) throw new Error(`repository not subscribed: ${info.fullName}`)
              state.repositories[index] = { ...state.repositories[index], ...info, refreshedAt: new Date().toISOString() }
              return state.repositories[index]
            })
            return text({ refreshed: true, repository: result.result })
          }
          const result = updateState((state) => {
            const index = state.repositories.findIndex((item) => item.fullName === repo.fullName)
            if (index === -1) throw new Error(`repository not subscribed: ${repo.fullName}`)
            const [removed] = state.repositories.splice(index, 1)
            return removed
          })
          return text({ removed: true, repository: result.result })
        } catch (error) {
          return errorText('skills_repos', error)
        }
      },
    })

    ctx.tools.register({
      name: 'skills_repo_install',
      description:
        'Batch install the skill folders of a GitHub repository into a writable root; delta mode skips skills that already exist. / 将 GitHub 仓库中的技能批量安装到可写根目录，增量模式跳过已存在技能。',
      parameters: obj(
        {
          repo: str({ description: 'owner/name or GitHub URL.' }),
          dirs: arr(str(), { description: 'Optional skill folders to install. Defaults to every skill in the repository.' }),
          root: ROOT_SCHEMA,
          delta: bool({ description: 'Skip skill folders that already exist instead of failing.' }),
        },
        ['repo'],
      ),
      meta: { ...NETWORK_WRITE_META },
      async execute(args = {}) {
        try {
          const state = readState()
          const root = managedRoot(state, args.root || 'global')
          ensureDir(root.path)
          const result = await installFromRepo({ input: args.repo, dirs: args.dirs || [], rootPath: root.path, deltaMode: args.delta === true })
          updateState((next) => {
            for (const item of result.installed) {
              next.provenance[stateKey(root.scope, item.name)] = {
                kind: 'repository',
                repo: result.repo,
                branch: result.branch,
                commit: result.commit,
                dir: item.dir,
                at: new Date().toISOString(),
                root: root.id,
              }
            }
            const existing = next.repositories.find((item) => item.fullName === result.repo)
            if (!existing) next.repositories.push({ id: result.repo.replace('/', '--').toLowerCase(), fullName: result.repo, stars: result.stars, addedAt: new Date().toISOString() })
          })
          return text({ root: root.id, ...result })
        } catch (error) {
          return errorText('skills_repo_install', error)
        }
      },
    })

    ctx.tools.register({
      name: 'skills_repo_updates',
      description:
        'Check installed repository skills for updates and show the incremental file diff before anything is written. / 检查仓库技能是否有更新，并在写入前展示增量文件差异。',
      parameters: obj(
        {
          repo: str({ description: 'owner/name or GitHub URL. Defaults to every repository with install records.' }),
          skill: str({ description: 'Restrict to one installed skill name.' }),
        },
      ),
      meta: { ...NETWORK_META },
      async execute(args = {}) {
        try {
          const state = readState()
          const records = Object.entries(state.provenance)
            .filter(([, record]) => record && record.kind === 'repository')
            .filter(([key]) => !args.skill || key.endsWith(`:${args.skill}`))
            .filter(([, record]) => !args.repo || record.repo.toLowerCase() === parseRepo(args.repo).fullName.toLowerCase())
          if (!records.length) return text({ updates: [], note: 'no repository install records' })
          const byRepo = new Map()
          for (const [key, record] of records) {
            if (!byRepo.has(record.repo)) byRepo.set(record.repo, { repo: record.repo, branch: record.branch, commit: record.commit, skills: [] })
            byRepo.get(record.repo).skills.push(key)
          }
          const updates = []
          const errors = []
          for (const record of byRepo.values()) {
            try {
              const update = await checkUpdates(record)
              updates.push({ ...update, skills: record.skills })
            } catch (error) {
              errors.push({ repo: record.repo, message: error instanceof Error ? error.message : String(error) })
            }
          }
          return text({ updates, errors, applyWith: 'skills_repo_install with delta: true, after skills_backup' })
        } catch (error) {
          return errorText('skills_repo_updates', error)
        }
      },
    })

    ctx.tools.register({
      name: 'skills_backup',
      description:
        'Back up one skill folder, list backups, or roll a skill back to a backup before an update. / 备份单个技能目录、列出备份，或在更新前回滚到备份。',
      parameters: obj(
        {
          action: str({ enum: ['list', 'backup', 'rollback'], description: 'Backup operation. Defaults to list.' }),
          name: str({ description: 'Skill name for backup or rollback.' }),
          backupId: str({ description: 'Backup id for rollback.' }),
          root: ROOT_SCHEMA,
        },
        ['action'],
      ),
      meta: { ...REMOVE_META },
      async execute(args = {}) {
        try {
          const action = args.action || 'list'
          const base = backupsBase()
          if (action === 'list') {
            const entries = existsSync(base) ? readdirSync(base, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name) : []
            return text({ backups: entries.sort().reverse(), base })
          }
          if (action === 'backup') {
            const state = readState()
            const found = resolveSkill(state, args.name, args.root)
            if (!found) return failure(`skill not found: ${args.name}`)
            if (!found.root.writable) return failure(`root is read-only: ${found.root.path}`)
            const result = backupSkill(join(found.root.path, found.skill.dir), found.skill.dir)
            return text({ backedUp: true, ...result })
          }
          if (!args.backupId || args.backupId.includes('..') || args.backupId.includes('/')) return failure('rollback needs a plain backupId from skills_backup list')
          const state = readState()
          const found = resolveSkill(state, args.name, args.root)
          if (!found) return failure(`skill not found: ${args.name}`)
          const result = rollbackSkill(join(base, args.backupId), join(found.root.path, found.skill.dir))
          return text({ rolledBack: true, ...result })
        } catch (error) {
          return errorText('skills_backup', error)
        }
      },
    })

    ctx.tools.register({
      name: 'skills_entry',
      description:
        'Read or set where the manager entry appears (settings page or sidebar) and whether a sidebar entry is shown. / 读取或设置管理器入口位置与侧边栏显示。',
      parameters: obj({
        location: str({ enum: ['settings', 'sidebar', 'both', 'hidden'], description: 'Entry location. Omit to read.' }),
        sidebar: bool({ description: 'Whether a sidebar entry is enabled.' }),
      }),
      meta: { ...WRITE_META },
      async execute(args = {}) {
        try {
          if (typeof args.location !== 'string' && typeof args.sidebar !== 'boolean') return text({ entry: readState().entry })
          const result = updateState((state) => {
            if (typeof args.location === 'string') state.entry.location = args.location
            if (typeof args.sidebar === 'boolean') state.entry.sidebar = args.sidebar
            return state.entry
          })
          return text({ entry: result.result, stateFile: result.file })
        } catch (error) {
          return errorText('skills_entry', error)
        }
      },
    })

  },
}

export const main = PLUGIN

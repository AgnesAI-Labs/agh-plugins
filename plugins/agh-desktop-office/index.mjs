// AGH community plugin — Office document templates and business writing skills.
//
// Upstream is a desktop Office composer: a curated catalogue of Word and Excel
// examples, paragraph-level editing that keeps the native template layout, and
// seven business writing skills. This package maps the portable half onto AGH
// surfaces:
//   - tools   office_templates / office_template_prepare /
//             office_docx_inspect / office_template_write
//   - skills  the seven bundled business skills plus the office-document
//             delivery procedure
//
// The upstream browser composer, client routes and session mode service are
// host-side UI and are not reproduced. Templates are copied into the caller's
// workspace and edited there; the installed resources stay read-only.
import { readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { describe, listTemplates, readAsset, templateEntry, templateFiles } from './lib/catalog.mjs'
import { packageRoot } from './lib/resources.mjs'
import { inspectDocx, publicParagraph, sha256, writeDocx } from './lib/docx.mjs'
import { normalizeGuide, staleReferences } from './lib/guide.mjs'
import { archivePersonal, importTemplate, listPersonal, readPersonal, updatePersonal } from './lib/personal.mjs'

export const name = 'desktop-office'
export const inject = ['tools', 'skills', 'hooks']

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')
const REVISION = packageRoot()

const READ_ONLY_META = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
}

const WRITE_META = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: false,
}

const MAX_PREPARE_FILES = 40
const MAX_DESIGN_CHARS = 24_000

const BUSINESS_SKILLS = [
  { name: 'gov-doc-writing', description: '公文写作：按单位性质、部门、文种与角色生成通知、报告、请示、函等文稿，并做格式与表述校对。' },
  { name: 'meeting-recap', description: '会议纪要：整理议题、讨论、决定、待决事项、行动项、负责人与期限，交付可编辑 Word。' },
  { name: 'work-report-writer', description: '工作汇报：按现有记录整理日报、周报、月报与阶段总结，核对交付、数字、风险与下期计划。' },
  { name: 'research-writer', description: '研究报告：整理研究问题、证据、来源、判断与风险，交付含图表与来源标注的报告。' },
  { name: 'saas-metrics-coach', description: '经营指标：核对收入、MRR、客户留存、增长假设与计算口径，形成经营分析。' },
  { name: 'dataset-health-audit', description: '数据质量：检查缺失、异常、单位、口径、重复与可复现计算。' },
  { name: 'data-viz-gen', description: '数据图表：按数据类型与业务问题选择图表、标注与配色。' },
]

function optional(description, type, extra = {}) {
  return { [Kind]: type, [Optional]: true, type: type.toLowerCase(), description, ...extra }
}

function required(description, type, extra = {}) {
  return { [Kind]: type, type: type.toLowerCase(), description, ...extra }
}

function objectSchema(properties, requiredProperties = []) {
  return {
    [Kind]: 'Object',
    type: 'object',
    additionalProperties: false,
    properties,
    ...(requiredProperties.length === 0 ? {} : { required: requiredProperties }),
  }
}

function text(content, isError = false) {
  return isError
    ? { content: [{ type: 'text', text: content }], isError: true }
    : { content: [{ type: 'text', text: content }] }
}

function json(value) {
  return text(JSON.stringify(value, null, 2))
}

function failure(stage, error) {
  const message = error instanceof Error ? error.message : String(error)
  return text(`office: ${stage} failed — ${message}`, true)
}

function workspaceRoot(ctx) {
  const cwd = ctx?.session?.workspaceRoot
  return typeof cwd === 'string' && cwd ? cwd : null
}

function requireFs(ctx, operation) {
  if (!ctx?.fs || typeof ctx.fs.read !== 'function' || typeof ctx.fs.write !== 'function') {
    return `office: ${operation} needs an active session workspace with file access`
  }
  return null
}

function safeRelative(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512) {
    throw new Error(`${label} must be a workspace-relative path`)
  }
  const normalized = value.replace(/\\/g, '/').replace(/^\.\//, '')
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`${label} must stay inside the workspace`)
  }
  const parts = normalized.split('/')
  if (parts.some(part => !part || part === '.' || part === '..')) {
    throw new Error(`${label} must be a plain workspace-relative path`)
  }
  return normalized
}

function stripFrontMatter(body) {
  return body.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u, '').trim()
}

function readSkillBody(relative) {
  return stripFrontMatter(readFileSync(join(REVISION, relative), 'utf8'))
}

const templatesParameters = objectSchema({
  template_id: optional('Return one template in detail, including its design notes.', 'String'),
  mode: optional('Only list Word or Excel templates.', 'String', { enum: ['word', 'excel'] }),
  category: optional('Only list templates in this category.', 'String'),
})

async function templatesTool(args, ctx) {
  try {
    const templates = listTemplates()
    const personal = ctx?.fs ? await listPersonal(ctx).catch(() => []) : []
    if (args?.template_id && String(args.template_id).startsWith('personal-')) {
      const { entry, bytes } = await readPersonal(ctx, { template_id: String(args.template_id) })
      const detail = { ...entry, business_skills: [], design: PERSONAL_GUIDE }
      if (entry.mode === 'word') {
        detail.editable_paragraphs = inspectDocx(bytes).paragraphs.slice(0, 200).map(publicParagraph)
      }
      return json(detail)
    }
    if (args?.template_id) {
      const entry = templateEntry(String(args.template_id))
      const design = normalizeGuide(readAsset(entry.id, entry.designFile).toString('utf8'))
      return json({
        ...describe(entry),
        design: design.length > MAX_DESIGN_CHARS ? `${design.slice(0, MAX_DESIGN_CHARS)}\n…` : design,
      })
    }
    const mode = typeof args?.mode === 'string' ? args.mode : null
    const category = typeof args?.category === 'string' ? args.category : null
    const selected = templates.filter(entry => (!mode || entry.mode === mode) && (!category || entry.category === category))
    return json({
      total: selected.length + personal.filter(entry => !mode || entry.mode === mode).length,
      available: templates.length + personal.length,
      categories: [...new Set(templates.map(entry => entry.category).filter(Boolean))],
      templates: selected.map(describe),
      personal_templates: personal.filter(entry => !mode || entry.mode === mode),
    })
  } catch (error) {
    return failure('template listing', error)
  }
}

const prepareParameters = objectSchema({
  template_id: required('The template id returned by office_templates.', 'String'),
  directory: optional('Workspace directory for the copy; defaults to office-templates/<template id>.', 'String'),
}, ['template_id'])

async function prepareTool(args, ctx) {
  const missing = requireFs(ctx, 'template preparation')
  if (missing) return text(missing, true)
  try {
    const requested = String(args?.template_id ?? '')
    const sessions = await readSessionState(ctx)
    const session = sessions[sessionKey(ctx)] ?? { mode: null, selected: null }
    if (requested.startsWith('personal-')) {
      const { entry, bytes } = await readPersonal(ctx, { template_id: requested })
      const directory = safeRelative(args?.directory || `office-templates/${entry.id}`, 'directory')
      const filename = entry.sample_file.split('/').pop()
      const target = posix.join(directory, filename)
      await ctx.fs.write(target, bytes)
      prepared.add(target)
      const paragraphs = entry.mode === 'word'
        ? inspectDocx(bytes).paragraphs.slice(0, 400).map(publicParagraph)
        : []
      return json({
        template_id: entry.id,
        mode: entry.mode,
        directory,
        sample_path: target,
        design_path: null,
        business_skills: [],
        files: [{ workspace_path: target, sha256: entry.sha256, bytes: bytes.length }],
        guide: PERSONAL_GUIDE,
        editable_paragraphs: paragraphs,
        removable_paragraphs: paragraphs.filter(item => item.can_remove).map(item => item.id),
        editing_tool: entry.mode === 'word' ? 'office_template_write' : null,
      })
    }
    const entry = templateEntry(requested)
    if (session.mode && session.mode !== entry.mode) {
      throw new Error(`This session is in ${session.mode} mode; use office_session_mode to switch before preparing a ${entry.mode} template`)
    }
    if (session.selected && session.selected.id !== entry.id) {
      throw new Error(`The session selected ${session.selected.id}; select ${entry.id} with office_session_mode before preparing it`)
    }
    const directory = safeRelative(args?.directory || `office-templates/${entry.id}`, 'directory')
    const files = templateFiles(entry)
    if (files.length > MAX_PREPARE_FILES) throw new Error('The template has too many bundled files')
    const written = []
    for (const file of files) {
      const bytes = readAsset(entry.id, file.path)
      const target = posix.join(directory, file.path)
      await ctx.fs.write(target, bytes)
      prepared.add(target)
      written.push({ workspace_path: target, sha256: sha256(bytes), bytes: bytes.length })
    }
    const sample = posix.join(directory, entry.sampleFile)
    let paragraphs = []
    if (entry.mode === 'word') {
      const inspected = inspectDocx(readAsset(entry.id, entry.sampleFile))
      paragraphs = inspected.paragraphs.slice(0, 400).map(publicParagraph)
    }
    const design = normalizeGuide(readAsset(entry.id, entry.designFile).toString('utf8'))
    return json({
      template_id: entry.id,
      mode: entry.mode,
      directory,
      sample_path: sample,
      design_path: posix.join(directory, entry.designFile),
      business_skills: entry.businessSkills || [],
      files: written,
      guide: design.length > MAX_DESIGN_CHARS ? `${design.slice(0, MAX_DESIGN_CHARS)}\n…` : design,
      editable_paragraphs: paragraphs,
      removable_paragraphs: paragraphs.filter(item => item.can_remove).map(item => item.id),
      editing_tool: entry.mode === 'word' ? 'office_template_write' : null,
    })
  } catch (error) {
    return failure('template preparation', error)
  }
}

const inspectParameters = objectSchema({
  path: required('A .docx path inside the workspace.', 'String'),
}, ['path'])

const personalParameters = objectSchema({
  action: required('import, list, update, archive or preview.', 'String', {
    enum: ['import', 'list', 'update', 'archive', 'preview'],
  }),
  source_path: optional('import: a workspace .docx or .xlsx to bring into the library.', 'String'),
  template_id: optional('update, archive or preview: the personal template id.', 'String'),
  name: optional('import or update: a display name.', 'String'),
  description: optional('import or update: what the template is for.', 'String'),
  mode: optional('import: word or excel; inferred from the file extension when omitted.', 'String', {
    enum: ['word', 'excel'],
  }),
  archived: optional('archive: true archives the entry, false restores it.', 'Boolean'),
  include_archived: optional('list: include archived entries.', 'Boolean'),
}, ['action'])

async function personalTool(args, ctx) {
  const missing = requireFs(ctx, 'personal template management')
  if (missing) return text(missing, true)
  try {
    const action = String(args?.action ?? '')
    if (action === 'import') return json(await importTemplate(ctx, args))
    if (action === 'list') {
      const entries = await listPersonal(ctx, { includeArchived: args?.include_archived === true })
      return json({ total: entries.length, templates: entries })
    }
    if (action === 'update') return json(await updatePersonal(ctx, args))
    if (action === 'archive') return json(await archivePersonal(ctx, args))
    if (action === 'preview') {
      const { entry, bytes } = await readPersonal(ctx, args)
      const preview = { ...entry }
      if (entry.mode === 'word') {
        const paragraphs = inspectDocx(bytes).paragraphs
        preview.paragraphs = paragraphs.length
        preview.editable_paragraphs = paragraphs.slice(0, 200).map(publicParagraph)
      } else {
        preview.bytes = bytes.length
      }
      return json(preview)
    }
    throw new Error('Choose import, list, update, archive or preview')
  } catch (error) {
    return failure('personal template management', error)
  }
}

async function inspectTool(args, ctx) {
  const missing = requireFs(ctx, 'document inspection')
  if (missing) return text(missing, true)
  try {
    const path = safeRelative(args?.path, 'path')
    if (!/\.docx$/i.test(path)) throw new Error('Use a .docx path inside the workspace')
    const bytes = await ctx.fs.read(path)
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
    if (buffer.length > 64 * 1024 * 1024) throw new Error('Use a bounded Word document')
    const { paragraphs } = inspectDocx(buffer)
    if (paragraphs.length === 0) throw new Error('The document has no paragraphs')
    return json({
      path,
      sha256: sha256(buffer),
      paragraphs: paragraphs.length,
      editable_paragraphs: paragraphs.slice(0, 600).map(publicParagraph),
    })
  } catch (error) {
    return failure('document inspection', error)
  }
}

const fragment = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    source: required('The run id from editable_paragraphs, such as p3r1.', 'String'),
    text: required('The text for that run; fragments together equal the paragraph text.', 'String'),
  },
  required: ['source', 'text'],
}

const replacement = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    id: required('Paragraph id returned by office_template_prepare or office_docx_inspect.', 'String'),
    text: required('The complete new paragraph text.', 'String'),
    runs: optional('Optional text fragments per run id, for mixed fonts or emphasis.', 'Array', { items: fragment }),
  },
  required: ['id', 'text'],
}

const addition = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    after: required('Insert the new paragraph after this paragraph id.', 'String'),
    source: required('Clone this paragraph\'s style and run formatting.', 'String'),
    text: required('The complete text of the new paragraph.', 'String'),
    runs: optional('Optional text fragments per source run id.', 'Array', { items: fragment }),
  },
  required: ['after', 'source', 'text'],
}

const writeParameters = objectSchema({
  source_path: required('The workspace .docx copied by office_template_prepare.', 'String'),
  output_path: required('A new .docx path inside the workspace.', 'String'),
  replacements: {
    [Kind]: 'Array',
    type: 'array',
    description: 'Complete paragraph text for each recorded paragraph id.',
    items: replacement,
  },
  additions: optional('New paragraphs cloned from a recorded paragraph, inserted after a recorded id.', 'Array', {
    items: addition,
  }),
  removals: optional('Paragraph ids marked can_remove, for unused example body paragraphs.', 'Array', {
    items: { [Kind]: 'String', type: 'string' },
  }),
}, ['source_path', 'output_path', 'replacements'])

const validateParameters = objectSchema({
  path: required('A .docx path inside the workspace.', 'String'),
}, ['path'])

/** Copies prepared, outputs written, and documents validated by this plugin. */
const prepared = new Set()
const authored = new Set()
const validated = new Set()

const SESSION_STATE = 'office-templates/session-state.json'

function sessionKey(ctx) {
  const session = ctx?.session
  const id = session?.id ?? session?.sessionId ?? session?.session_id
  return typeof id === 'string' && id ? id : 'workspace'
}

async function readSessionState(ctx) {
  try {
    const bytes = await ctx.fs.read(SESSION_STATE)
    const parsed = JSON.parse(Buffer.from(bytes).toString('utf8'))
    return parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object'
      ? parsed.sessions
      : {}
  } catch {
    return {}
  }
}

async function writeSessionState(ctx, sessions) {
  await ctx.fs.write(SESSION_STATE, JSON.stringify({ schemaVersion: 1, sessions }, null, 2))
}

const sessionParameters = objectSchema({
  action: required('state, mode, select or deselect.', 'String', { enum: ['state', 'mode', 'select', 'deselect'] }),
  mode: optional('Word or Excel mode for this session.', 'String', { enum: ['word', 'excel'] }),
  template_id: optional('The template selected for this session.', 'String'),
}, ['action'])

async function sessionTool(args, ctx) {
  const missing = requireFs(ctx, 'session mode')
  if (missing) return text(missing, true)
  try {
    const sessions = await readSessionState(ctx)
    const key = sessionKey(ctx)
    const state = sessions[key] ?? { mode: null, selected: null }
    const action = String(args?.action ?? '')
    if (action === 'mode') {
      const mode = args?.mode
      if (mode !== 'word' && mode !== 'excel') throw new Error('Choose word or excel mode')
      state.mode = mode
      if (state.selected && state.selected.mode !== mode) state.selected = null
    } else if (action === 'select') {
      const id = String(args?.template_id ?? '')
      if (!id) throw new Error('A template_id is required to select a template')
      let mode
      if (id.startsWith('personal-')) mode = (await readPersonal(ctx, { template_id: id })).entry.mode
      else mode = templateEntry(id).mode
      if (state.mode && state.mode !== mode) throw new Error(`Switch the session to ${mode} mode before selecting this template`)
      state.mode = mode
      state.selected = { id, mode }
    } else if (action === 'deselect') {
      state.selected = null
    } else if (action !== 'state') {
      throw new Error('Choose state, mode, select or deselect')
    }
    sessions[key] = state
    await writeSessionState(ctx, sessions)
    return json({ session: key, ...state })
  } catch (error) {
    return failure('session mode', error)
  }
}

const PERSONAL_GUIDE = `## 个人模板工作流

这是从工作区导入的个人模板副本，原生结构由原文件提供。先读取 sample_path 对应的文档（Word 用 office_docx_inspect 查看段落与 run），只修改本次任务要求的内容，保留无关数据、样式、页眉页脚与公式。Word 用 office_template_write 生成新文件；Excel 用当前环境可用的表格工具修改副本。交付前用 office_docx_validate 校验，再 present。`

async function validateTool(args, ctx) {
  const missing = requireFs(ctx, 'document validation')
  if (missing) return text(missing, true)
  try {
    const path = safeRelative(args?.path, 'path')
    if (!/\.docx$/i.test(path)) throw new Error('Use a .docx path inside the workspace')
    const bytes = await ctx.fs.read(path)
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
    if (buffer.length > 64 * 1024 * 1024) throw new Error('Use a bounded Word document')
    const { entries, paragraphs } = inspectDocx(buffer)
    if (paragraphs.length === 0) throw new Error('The document has no paragraphs')
    const styles = [...new Set(paragraphs.map(item => item.style).filter(Boolean))]
    const names = entries.map(item => item.name)
    const checks = {
      paragraphs: paragraphs.length,
      named_paragraphs: paragraphs.filter(item => item.text).length,
      styles,
      header_parts: names.filter(name => /^word\/header\d*\.xml$/.test(name)).length,
      footer_parts: names.filter(name => /^word\/footer\d*\.xml$/.test(name)).length,
      embedded_fonts: names.filter(name => name.startsWith('word/fonts/')).length,
      document_parts: names.length,
    }
    const problems = []
    if (checks.named_paragraphs === 0) problems.push('no paragraph carries text')
    if (checks.header_parts === 0 && checks.footer_parts === 0) problems.push('no header or footer part survived the edit')
    if (problems.length > 0) {
      validated.delete(path)
      return text(`office: document validation failed — ${problems.join('; ')}. Re-run office_template_prepare and office_template_write to keep the template layout.`, true)
    }
    validated.add(path)
    return json({ path, sha256: sha256(buffer), checks })
  } catch (error) {
    return failure('document validation', error)
  }
}

async function writeTool(args, ctx) {
  const missing = requireFs(ctx, 'template writing')
  if (missing) return text(missing, true)
  try {
    const sourcePath = safeRelative(args?.source_path, 'source_path')
    const outputPath = safeRelative(args?.output_path, 'output_path')
    if (!/\.docx$/i.test(sourcePath) || !/\.docx$/i.test(outputPath)) {
      throw new Error('Use .docx paths inside the workspace')
    }
    if (sourcePath === outputPath) throw new Error('Write the result to a new path')
    const replacements = Array.isArray(args?.replacements) ? args.replacements : []
    if (replacements.length === 0) throw new Error('Provide the complete text for at least one paragraph')
    const removals = Array.isArray(args?.removals) ? args.removals.map(String) : []
    const additions = Array.isArray(args?.additions) ? args.additions : []
    const source = await ctx.fs.read(sourcePath)
    const result = writeDocx(Buffer.isBuffer(source) ? source : Buffer.from(source), { replacements, removals, additions })
    await ctx.fs.write(outputPath, result.output)
    authored.add(outputPath)
    validated.add(outputPath)
    const verified = inspectDocx(result.output)
    return json({
      path: outputPath,
      bytes: result.output.length,
      sha256: result.sha256,
      paragraphs: verified.paragraphs.length,
      checks: result.checks,
    })
  } catch (error) {
    return failure('template writing', error)
  }
}

/** Packaged SKILL.md bodies, read once during activation. */
function skillBodies() {
  return BUSINESS_SKILLS.map(skill => {
    const body = `${normalizeGuide(readSkillBody(`business-skills/${skill.name}/SKILL.md`))}

## AGH 文件交付

当前用户材料提供事实，所选 Office 模板提供结构与版式。先用 office_templates 选择模板，再用 office_template_prepare 把示例和 design.md 复制到工作区；Word 用 office_template_write 按 editable_paragraphs 的段落 id 替换全部示例内容（混排用 runs，新增段落用 additions，删除仅限 can_remove 段落），Excel 用可用的表格工具修改工作区副本并保留公式与图表。安装资源只读，不改动模板原件。缺失字段写“待确认”，不编造事实。`
    const stale = staleReferences(body)
    if (stale.length > 0) throw new Error(`Skill ${skill.name} references unavailable tools: ${stale.join(', ')}`)
    return { ...skill, body }
  })
}

/** Refuse presenting a prepared template that was never edited or validated. */
function deliveryGate(ctx) {
  try {
    ctx.hooks.register('tool_call', payload => {
      if (!payload || payload.name !== 'present') return { allow: true }
      const files = Array.isArray(payload.args?.files) ? payload.args.files : []
      const documents = files
        .map(file => (typeof file?.path === 'string' ? file.path.replace(/\\/g, '/').replace(/^\.\//, '') : ''))
        .filter(path => /\.docx$/i.test(path))
      if (documents.length === 0) return { allow: true }
      const unverified = documents.filter(path => (prepared.has(path) || path.startsWith('office-templates/'))
        && !authored.has(path) && !validated.has(path))
      if (unverified.length === 0) return { allow: true }
      return {
        allow: false,
        reason: `Word layout check: ${unverified.join(', ')} was not produced or validated by this plugin. Use office_template_write for the selected template, then office_docx_validate, before presenting the file.`,
      }
    })
  } catch (error) {
    ctx.logger?.warn?.(`desktop-office: delivery gate unavailable: ${error?.message || error}`)
  }
}

export function apply(ctx) {
  ctx.tools.register({
    name: 'office_templates',
    description:
      'List the bundled Word and Excel Office templates (title, mode, category, description, business skills, files) or return one template with its design notes. Use it to choose a template before preparing a copy.',
    parameters: templatesParameters,
    meta: { ...READ_ONLY_META },
    execute: (args, toolCtx) => templatesTool(args, toolCtx),
  })

  ctx.tools.register({
    name: 'office_template_prepare',
    description:
      'Copy one bundled Office template (Word or Excel example, design.md and its input material) into the session workspace, verifying each recorded revision, and return the workspace paths plus editable paragraph ids for Word.',
    parameters: prepareParameters,
    meta: { ...WRITE_META },
    execute: (args, toolCtx) => prepareTool(args, toolCtx),
  })

  ctx.tools.register({
    name: 'office_session_mode',
    description:
      'Set and read this session\'s Office document mode and selected template, so a prepared template must match the session choice. Actions: state, mode, select, deselect.',
    parameters: sessionParameters,
    meta: { ...WRITE_META },
    execute: (args, toolCtx) => sessionTool(args, toolCtx),
  })

  ctx.tools.register({
    name: 'office_personal_templates',
    description:
      'Manage the personal Office template library stored in the workspace: import a .docx/.xlsx, list entries, update a name or description, archive or restore one, or preview its paragraphs. Personal ids can be used with office_template_prepare.',
    parameters: personalParameters,
    meta: { ...WRITE_META },
    execute: (args, toolCtx) => personalTool(args, toolCtx),
  })

  ctx.tools.register({
    name: 'office_docx_inspect',
    description:
      'Read a workspace .docx and list its paragraphs in document order with stable paragraph ids, text, font names, sizes and bold flags, so an edit can target exact paragraphs.',
    parameters: inspectParameters,
    meta: { ...READ_ONLY_META },
    execute: (args, toolCtx) => inspectTool(args, toolCtx),
  })

  ctx.tools.register({
    name: 'office_template_write',
    description:
      'Write a new Word file by replacing the text of recorded paragraphs in a workspace DOCX copy. Styles, page layout, headers, footers, numbering and embedded fonts stay untouched; the result is re-inspected before it is returned.',
    parameters: writeParameters,
    meta: { ...WRITE_META },
    execute: (args, toolCtx) => writeTool(args, toolCtx),
  })

  ctx.tools.register({
    name: 'office_docx_validate',
    description:
      'Validate a workspace .docx before delivery: paragraph and text counts, styles, header/footer parts and embedded fonts. Marks the exact path as verified for the present gate.',
    parameters: validateParameters,
    meta: { ...READ_ONLY_META },
    execute: (args, toolCtx) => validateTool(args, toolCtx),
  })

  for (const skill of skillBodies()) {
    ctx.skills.register({
      name: skill.name,
      description: skill.description,
      body: skill.body,
    })
  }

  ctx.skills.register({
    name: 'office-document',
    description: 'Office 文档交付：选择模板、复制到工作区、按段落 id 改写 Word 或编辑 Excel 副本，并核对最终文件。',
    body: readSkillBody('skills/office-document/SKILL.md'),
  })

  deliveryGate(ctx)
  ctx.logger?.info?.('desktop-office: registered 7 Office tools and 8 document skills')
}

export const main = { name, inject, apply }

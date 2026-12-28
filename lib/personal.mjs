// Personal Office templates kept in the session workspace.
//
// The desktop composer imported DOCX/XLSX templates into a profile library and
// managed them there. AGH tools have no profile-private binary store, so the
// library lives in the workspace: an index JSON plus the copied files. Every
// entry is revision-checked by sha256 before it is used.
import { createHash } from 'node:crypto'

const LIBRARY_DIR = 'office-templates/personal'
const INDEX_PATH = `${LIBRARY_DIR}/library.json`
const MAX_BYTES = 32 * 1024 * 1024
const MAX_ENTRIES = 50

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function identify(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'template'
}

async function readIndex(ctx) {
  try {
    const bytes = await ctx.fs.read(INDEX_PATH)
    const parsed = JSON.parse(Buffer.from(bytes).toString('utf8'))
    const templates = Array.isArray(parsed?.templates) ? parsed.templates : []
    return templates.filter(item => item && typeof item.id === 'string')
  } catch {
    return []
  }
}

async function writeIndex(ctx, templates) {
  const body = JSON.stringify({ schemaVersion: 1, templates }, null, 2)
  await ctx.fs.write(INDEX_PATH, body)
}

function publicEntry(entry) {
  const { ...rest } = entry
  return rest
}

export async function importTemplate(ctx, args) {
  const source = typeof args?.source_path === 'string' ? args.source_path : ''
  if (!source) throw new Error('source_path is required')
  const mode = args?.mode === 'excel' ? 'excel' : args?.mode === 'word' ? 'word' : null
  const extension = source.toLowerCase().endsWith('.xlsx') ? 'xlsx' : source.toLowerCase().endsWith('.docx') ? 'docx' : null
  if (!extension) throw new Error('Import a .docx or .xlsx template')
  if (mode && mode !== (extension === 'docx' ? 'word' : 'excel')) {
    throw new Error('The declared mode does not match the imported file')
  }
  const bytes = Buffer.from(await ctx.fs.read(source))
  if (bytes.length === 0 || bytes.length > MAX_BYTES) throw new Error('Use a bounded template file')
  const templates = await readIndex(ctx)
  if (templates.length >= MAX_ENTRIES) throw new Error('The personal template library is full')
  const sha = digest(bytes)
  const id = `personal-${identify(args?.name || source.split('/').pop())}-${sha.slice(0, 8)}`
  if (templates.some(item => item.id === id)) throw new Error('This template revision is already in the library')
  const path = `${LIBRARY_DIR}/files/${id}.${extension}`
  await ctx.fs.write(path, bytes)
  const entry = {
    id,
    source: 'personal',
    name: typeof args?.name === 'string' && args.name.trim() ? args.name.trim().slice(0, 120) : source.split('/').pop(),
    description: typeof args?.description === 'string' ? args.description.slice(0, 500) : '',
    mode: extension === 'docx' ? 'word' : 'excel',
    sample_file: path,
    sha256: sha,
    bytes: bytes.length,
    created_at: new Date().toISOString(),
    archived: false,
  }
  templates.push(entry)
  await writeIndex(ctx, templates)
  return publicEntry(entry)
}

export async function listPersonal(ctx, { includeArchived = false } = {}) {
  const templates = await readIndex(ctx)
  return templates
    .filter(item => includeArchived || !item.archived)
    .map(publicEntry)
}

export async function updatePersonal(ctx, args) {
  const id = typeof args?.template_id === 'string' ? args.template_id : ''
  const templates = await readIndex(ctx)
  const entry = templates.find(item => item.id === id)
  if (!entry) throw new Error(`No personal template ${id}`)
  if (typeof args?.name === 'string') entry.name = args.name.trim().slice(0, 120) || entry.name
  if (typeof args?.description === 'string') entry.description = args.description.slice(0, 500)
  await writeIndex(ctx, templates)
  return publicEntry(entry)
}

export async function archivePersonal(ctx, args) {
  const id = typeof args?.template_id === 'string' ? args.template_id : ''
  const templates = await readIndex(ctx)
  const entry = templates.find(item => item.id === id)
  if (!entry) throw new Error(`No personal template ${id}`)
  entry.archived = args?.archived !== false
  await writeIndex(ctx, templates)
  return publicEntry(entry)
}

export async function readPersonal(ctx, args) {
  const id = typeof args?.template_id === 'string' ? args.template_id : ''
  const templates = await readIndex(ctx)
  const entry = templates.find(item => item.id === id)
  if (!entry) throw new Error(`No personal template ${id}`)
  const bytes = Buffer.from(await ctx.fs.read(entry.sample_file))
  if (digest(bytes) !== entry.sha256) throw new Error('The personal template file differs from its recorded revision')
  return { entry: publicEntry(entry), bytes }
}

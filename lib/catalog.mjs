// Bundled Office template catalogue.
//
// Every entry is installation-owned data: the Word or Excel example, the
// design notes that explain its structure and layout, and the supporting input
// material. Nothing here is written by the caller; templates are copied into the
// workspace so a task never edits the installed resource.
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { packageRoot } from './resources.mjs'

const ROOT = join(packageRoot(), 'templates')
const MAX_ASSET_BYTES = 32 * 1024 * 1024

let cached = null

function isSafeRelative(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
    && /^[a-zA-Z0-9._/-]+$/.test(value)
    && value.split('/').every(part => part && part !== '.' && part !== '..')
}

function load() {
  if (cached) return cached
  const catalog = JSON.parse(readFileSync(join(ROOT, 'catalog.json'), 'utf8'))
  if (!Array.isArray(catalog) || catalog.length === 0 || catalog.length > 50) {
    throw new Error('The bundled Office template catalogue is invalid')
  }
  const entries = new Map()
  for (const item of catalog) {
    if (!/^[a-z0-9-]{1,96}$/.test(item?.id) || entries.has(item.id)) {
      throw new Error('The bundled Office template catalogue has an invalid id')
    }
    if (!['word', 'excel'].includes(item.mode) || typeof item.title !== 'string' || !item.title.trim()) {
      throw new Error(`Office template ${item.id} is invalid`)
    }
    if (!isSafeRelative(item.sampleFile) || !Array.isArray(item.files) || item.files.length === 0) {
      throw new Error(`Office template ${item.id} has no sample file`)
    }
    for (const file of item.files) {
      if (!isSafeRelative(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256)) {
        throw new Error(`Office template ${item.id} lists an invalid resource`)
      }
    }
    entries.set(item.id, item)
  }
  cached = entries
  return entries
}

export function listTemplates() {
  return [...load().values()]
}

export function templateEntry(id) {
  const entry = load().get(id)
  if (!entry) throw new Error(`Choose a listed Office template; "${id}" is not bundled`)
  return entry
}

/** Read one recorded template resource and verify its revision. */
export function readAsset(id, file) {
  const entry = templateEntry(id)
  const record = entry.files.find(item => item.path === file)
  if (!record) throw new Error('Choose a resource registered for this Office template')
  const base = resolve(ROOT, id)
  const path = resolve(base, file)
  if (!path.startsWith(base + sep)) throw new Error('Invalid Office template resource path')
  const info = statSync(path)
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_ASSET_BYTES) {
    throw new Error('Invalid Office template resource file')
  }
  const bytes = readFileSync(path)
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (digest !== record.sha256) {
    throw new Error(`Office template resource ${id}/${file} differs from its recorded revision`)
  }
  return bytes
}

/** Recorded resources as workspace-relative names, sample file first. */
export function templateFiles(entry) {
  return [...entry.files].sort((left, right) => {
    if (left.path === entry.sampleFile) return -1
    if (right.path === entry.sampleFile) return 1
    return left.path.localeCompare(right.path)
  })
}

export function describe(entry) {
  return {
    template_id: entry.id,
    title: entry.title,
    title_en: entry.titleEn || '',
    mode: entry.mode,
    category: entry.category || '',
    description: entry.description || '',
    prompt: entry.prompt || '',
    business_skills: entry.businessSkills || [],
    sample_file: entry.sampleFile,
    files: entry.files.map(file => ({ path: file.path, bytes: file.bytes })),
  }
}

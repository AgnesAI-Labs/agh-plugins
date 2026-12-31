// Local half of upstream src/plugin-pack.ts: the deterministic marketplace ZIP
// builder, the package allowlist and packPluginFolder. Upstream's publish flow
// (Studio token, HTTP submit) is deliberately absent — it needs a credential.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { deflateRawSync } from 'node:zlib'

import { validatePluginFolder } from './validate.mjs'

export const MAX_PLUGIN_ARCHIVE_FILES = 170
export const MAX_PLUGIN_UNPACKED_BYTES = 32 * 1024 * 1024
export const MAX_PLUGIN_ZIP_BYTES = 16 * 1024 * 1024
const LICENSE_CANDIDATES = ['LICENSE', 'LICENSE.md', 'LICENSE.txt']

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/** Deterministic ZIP writer (deflate, fixed DOS timestamp) so identical inputs hash identically. */
export function buildDeterministicZip(entries) {
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name))
  const localParts = []
  const centralParts = []
  let offset = 0
  const dosTime = 0
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1

  for (const entry of sorted) {
    const nameBytes = Buffer.from(entry.name, 'utf8')
    const checksum = crc32(entry.data)
    const deflated = deflateRawSync(entry.data, { level: 9 })
    const useDeflate = deflated.length < entry.data.length
    const payload = useDeflate ? deflated : entry.data
    const method = useDeflate ? 8 : 0

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(0x0800, 6)
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(dosTime, 10)
    localHeader.writeUInt16LE(dosDate, 12)
    localHeader.writeUInt32LE(checksum, 14)
    localHeader.writeUInt32LE(payload.length, 18)
    localHeader.writeUInt32LE(entry.data.length, 22)
    localHeader.writeUInt16LE(nameBytes.length, 26)
    localHeader.writeUInt16LE(0, 28)
    localParts.push(localHeader, nameBytes, payload)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(0x0800, 8)
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt16LE(dosTime, 12)
    centralHeader.writeUInt16LE(dosDate, 14)
    centralHeader.writeUInt32LE(checksum, 16)
    centralHeader.writeUInt32LE(payload.length, 20)
    centralHeader.writeUInt32LE(entry.data.length, 24)
    centralHeader.writeUInt16LE(nameBytes.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(0, 38)
    centralHeader.writeUInt32LE(offset, 42)
    centralParts.push(centralHeader, nameBytes)

    offset += localHeader.length + nameBytes.length + payload.length
  }

  const centralDirectory = Buffer.concat(centralParts)
  const endRecord = Buffer.alloc(22)
  endRecord.writeUInt32LE(0x06054b50, 0)
  endRecord.writeUInt16LE(0, 4)
  endRecord.writeUInt16LE(0, 6)
  endRecord.writeUInt16LE(sorted.length, 8)
  endRecord.writeUInt16LE(sorted.length, 10)
  endRecord.writeUInt32LE(centralDirectory.length, 12)
  endRecord.writeUInt32LE(offset, 16)
  endRecord.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralDirectory, endRecord])
}

function normalizeRelativeZipPath(rawPath) {
  const cleaned = String(rawPath).replace(/\\/g, '/').replace(/^\.\//, '')
  if (!cleaned || cleaned.startsWith('/') || cleaned.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`Invalid plugin relative path: ${rawPath}`)
  }
  return cleaned
}

function flattenLocaleStrings(value, prefix = '', out = {}) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return out
  for (const [key, item] of Object.entries(value)) {
    const full = prefix ? `${prefix}.${key}` : key
    if (typeof item === 'string') out[full] = item
    else if (typeof item === 'object' && item !== null && !Array.isArray(item)) flattenLocaleStrings(item, full, out)
  }
  return out
}

function resolveManifestText(raw, enLocale) {
  if (!raw) return ''
  if (!raw.startsWith('$t:')) return raw
  const key = raw.slice(3)
  return enLocale[key] ?? key
}

/** Strict allowlist: manifest, entry, declared assets/panels, locales/*.json, root LICENSE. */
export function collectAllowedPluginFiles(targetDir) {
  const dir = resolve(targetDir)
  const manifest = JSON.parse(readFileSync(join(dir, 'openpets.plugin.json'), 'utf8'))
  const relFiles = new Set(['openpets.plugin.json'])
  if (typeof manifest.entry === 'string') relFiles.add(normalizeRelativeZipPath(manifest.entry))

  const assets = manifest.assets
  if (typeof assets === 'object' && assets !== null && !Array.isArray(assets)) {
    for (const bucket of Object.values(assets)) {
      if (typeof bucket !== 'object' || bucket === null || Array.isArray(bucket)) continue
      for (const spec of Object.values(bucket)) {
        if (typeof spec === 'string') relFiles.add(normalizeRelativeZipPath(spec))
        else if (typeof spec === 'object' && spec !== null && typeof spec.path === 'string') relFiles.add(normalizeRelativeZipPath(spec.path))
      }
    }
  }

  const panels = manifest.panels
  if (typeof panels === 'object' && panels !== null && !Array.isArray(panels)) {
    for (const spec of Object.values(panels)) {
      if (typeof spec === 'string') relFiles.add(normalizeRelativeZipPath(spec))
      else if (typeof spec === 'object' && spec !== null && typeof spec.entry === 'string') relFiles.add(normalizeRelativeZipPath(spec.entry))
    }
  }

  const localesDir = join(dir, 'locales')
  let enLocale = {}
  if (existsSync(localesDir) && lstatSync(localesDir).isDirectory()) {
    for (const entry of readdirSync(localesDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      relFiles.add(`locales/${entry.name}`)
      if (entry.name === 'en.json') {
        try {
          enLocale = flattenLocaleStrings(JSON.parse(readFileSync(join(localesDir, entry.name), 'utf8')))
        } catch {
          enLocale = {}
        }
      }
    }
  }

  for (const licenseFile of LICENSE_CANDIDATES) {
    const candidate = join(dir, licenseFile)
    if (existsSync(candidate) && lstatSync(candidate).isFile()) {
      relFiles.add(licenseFile)
      break
    }
  }

  const files = [...relFiles].sort((a, b) => a.localeCompare(b))
  for (const rel of files) {
    const stat = lstatSync(join(dir, rel))
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Plugin package file must be a regular file (no symlinks): ${rel}`)
  }

  return {
    manifest,
    files,
    resolvedName: resolveManifestText(typeof manifest.name === 'string' ? manifest.name : undefined, enLocale),
    resolvedDescription: resolveManifestText(typeof manifest.description === 'string' ? manifest.description : undefined, enLocale),
  }
}

/** Validate against the marketplace profile, then write the deterministic ZIP. */
export function packPluginFolder(targetDir, options = {}) {
  const dir = resolve(targetDir)
  const validation = validatePluginFolder(dir, { profile: 'marketplace' })
  if (!validation.ok) {
    const details = validation.issues.map((issue) => `  ${issue.path}: ${issue.message}`).join('\n')
    throw new Error(`Plugin marketplace validation failed (${validation.issues.length} issue${validation.issues.length === 1 ? '' : 's'}):\n${details}`)
  }

  const { manifest, files, resolvedName, resolvedDescription } = collectAllowedPluginFiles(dir)
  if (files.length > MAX_PLUGIN_ARCHIVE_FILES) {
    throw new Error(`Plugin package contains too many files (${files.length}; maximum is ${MAX_PLUGIN_ARCHIVE_FILES}).`)
  }
  const id = String(manifest.id ?? '')
  const version = String(manifest.version ?? '')
  let unpackedBytes = 0
  const zipEntries = files.map((name) => {
    const data = readFileSync(join(dir, name))
    unpackedBytes += data.length
    if (unpackedBytes > MAX_PLUGIN_UNPACKED_BYTES) throw new Error(`Plugin package unpacked size exceeds ${MAX_PLUGIN_UNPACKED_BYTES} bytes.`)
    return { name, data }
  })
  const archiveBytes = buildDeterministicZip(zipEntries)
  if (archiveBytes.length > MAX_PLUGIN_ZIP_BYTES) {
    throw new Error(`Plugin package ZIP size (${archiveBytes.length} bytes) exceeds ${MAX_PLUGIN_ZIP_BYTES} bytes.`)
  }
  const sha256 = createHash('sha256').update(archiveBytes).digest('hex')
  const outputPath = resolve(options.outPath ?? join(dir, `${id}-${version}.zip`))
  mkdirSync(dirname(outputPath), { recursive: true })
  const tempPath = `${outputPath}.${process.pid}.tmp`
  writeFileSync(tempPath, archiveBytes)
  renameSync(tempPath, outputPath)

  return { outputPath, sha256, bytes: archiveBytes.length, id, version, files, resolvedName, resolvedDescription }
}

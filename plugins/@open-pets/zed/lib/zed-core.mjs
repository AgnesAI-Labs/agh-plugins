// Zed global settings core for the OpenPets MCP entry.
//
// Ported from @open-pets/zed 5.0.0 (src/zed-mcp.ts and src/zed-status.ts) into plain ESM.
// Behaviour kept from upstream:
//   - platform settings locations (macOS, Linux/FreeBSD with Flatpak/XDG overrides, Windows);
//   - published (npx), local and bundled (node) entry builders with pet-id and semver validation;
//   - JSONC parsing that accepts comments and trailing commas and keeps them on targeted edits;
//   - status classes missing / installed / disabled / needs-update / conflict / invalid / error;
//   - 256 KiB cap, symlink, non-regular-file and unsafe-path rejection;
//   - exclusive hard-link backup, temp file in the settings directory, atomic rename publish,
//     and a post-write re-read that compares content with the plan.
// Deliberately not ported (see README): the multi-artifact claim/withdrawal journal, the sibling
// writer lock and interrupted-write recovery. A single backup is kept while a write runs and is
// removed only after the published file re-reads as the planned content.

import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

export const zedMcpServerName = 'openpets'
export const openPetsMcpPackageName = '@open-pets/mcp'
export const maxZedSettingsBytes = 256 * 1024

const commandModes = ['published', 'local', 'bundled']

export function isValidPetId(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value)
}

export function validatePetId(value) {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (trimmed !== value || trimmed.length < 1 || !isValidPetId(trimmed)) {
    throw new Error('Invalid OpenPets pet id: use lowercase letters, digits, "-" or "_" (max 64 characters).')
  }
  return trimmed
}

export function isValidPackageVersion(value) {
  if (typeof value !== 'string') return false
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(value)
  if (!match) return false
  const prerelease = match[4]
  return prerelease === undefined || prerelease.split('.').every((identifier) => !/^0\d+$/u.test(identifier))
}

export function validatePackageVersion(value) {
  if (!isValidPackageVersion(value)) throw new Error('Invalid OpenPets MCP package version: expected a semver release such as 1.2.3.')
  return value
}

export function isValidNodeCommand(value) {
  return value === 'node' || (isAbsolute(value) && value.trim() === value && value.length <= 4096 && !/[\0\r\n]/u.test(value))
}

export function isValidMcpScriptPath(value) {
  if (typeof value !== 'string' || !isAbsolute(value) || value.length > 4096 || /[\0\r\n]/u.test(value) || hasParentTraversal(value)) return false
  return /(?:^|[\\/])node_modules[\\/]@open-pets[\\/]mcp[\\/]dist[\\/]index\.js$/u.test(value)
    || /(?:^|[\\/])packages[\\/]mcp[\\/]dist[\\/]index\.js$/u.test(value)
}

export function buildZedMcpEntry({ mcpVersion, petId, commandMode = 'published', mcpEntryPath, nodeCommand } = {}) {
  if (!commandModes.includes(commandMode)) throw new Error(`Unknown command mode "${commandMode}": use published, local or bundled.`)
  const petArgs = petId === undefined || petId === null || petId === '' ? [] : ['--pet', validatePetId(petId)]

  if (commandMode === 'local' || commandMode === 'bundled') {
    if (!isValidMcpScriptPath(mcpEntryPath)) {
      throw new Error('Local and bundled entries require an absolute path to the OpenPets MCP script (node_modules/@open-pets/mcp/dist/index.js or packages/mcp/dist/index.js).')
    }
    const command = nodeCommand === undefined ? 'node' : nodeCommand
    if (!isValidNodeCommand(command)) throw new Error('Invalid Zed Node.js command: use "node" or an absolute executable path.')
    return { command, args: [mcpEntryPath, ...petArgs] }
  }

  validatePackageVersion(mcpVersion)
  return { command: 'npx', args: ['-y', `${openPetsMcpPackageName}@${mcpVersion}`, ...petArgs] }
}

export function formatZedMcpConfig(options) {
  return { context_servers: { [zedMcpServerName]: buildZedMcpEntry(options) } }
}

export function getZedGlobalSettingsDir(env = process.env, homeDir = homedir(), platform = process.platform) {
  if (platform === 'win32') return join(env.APPDATA || join(homeDir, 'AppData', 'Roaming'), 'Zed')
  if (platform === 'darwin') return join(homeDir, '.config', 'zed')
  return join(env.FLATPAK_XDG_CONFIG_HOME || env.XDG_CONFIG_HOME || join(homeDir, '.config'), 'zed')
}

export function getZedGlobalSettingsPath(env = process.env, homeDir = homedir(), platform = process.platform) {
  return join(getZedGlobalSettingsDir(env, homeDir, platform), 'settings.json')
}

// ---------------------------------------------------------------------------
// JSONC parsing with node offsets, so edits stay targeted and comments survive.
// ---------------------------------------------------------------------------

function parseJsoncTree(text) {
  let index = 0
  const length = text.length

  const skip = () => {
    while (index < length) {
      const char = text[index]
      if (char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\uFEFF') { index += 1; continue }
      if (char === '/' && text[index + 1] === '/') { while (index < length && text[index] !== '\n') index += 1; continue }
      if (char === '/' && text[index + 1] === '*') {
        const end = text.indexOf('*/', index + 2)
        if (end < 0) throw new Error('unterminated block comment')
        index = end + 2
        continue
      }
      break
    }
  }

  const parseString = () => {
    const start = index
    if (text[index] !== '"') throw new Error('expected a string')
    index += 1
    while (index < length) {
      const char = text[index]
      if (char === '\\') { index += 2; continue }
      if (char === '"') {
        index += 1
        let value
        try { value = JSON.parse(text.slice(start, index)) } catch { throw new Error('invalid string escape') }
        return { type: 'string', start, end: index, value }
      }
      index += 1
    }
    throw new Error('unterminated string')
  }

  const parseValue = () => {
    skip()
    const char = text[index]
    if (char === '{') return parseObject()
    if (char === '[') return parseArray()
    if (char === '"') return parseString()
    const start = index
    while (index < length && !/[\s,\]}/]/.test(text[index])) index += 1
    const raw = text.slice(start, index)
    if (!raw) throw new Error('unexpected end of input')
    if (raw === 'true') return { type: 'boolean', start, end: index, value: true }
    if (raw === 'false') return { type: 'boolean', start, end: index, value: false }
    if (raw === 'null') return { type: 'null', start, end: index, value: null }
    if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)) throw new Error(`invalid literal ${raw.slice(0, 24)}`)
    return { type: 'number', start, end: index, value: Number(raw) }
  }

  const parseObject = () => {
    const start = index
    index += 1
    const members = []
    skip()
    if (text[index] === '}') { index += 1; return { type: 'object', start, end: index, members } }
    for (;;) {
      skip()
      const key = parseString()
      skip()
      if (text[index] !== ':') throw new Error('expected ":"')
      index += 1
      const value = parseValue()
      members.push({ key: key.value, keyStart: key.start, keyEnd: key.end, value })
      skip()
      if (text[index] === ',') {
        index += 1
        skip()
        if (text[index] === '}') { index += 1; break }
        continue
      }
      if (text[index] === '}') { index += 1; break }
      throw new Error('expected "," or "}"')
    }
    return { type: 'object', start, end: index, members }
  }

  const parseArray = () => {
    const start = index
    index += 1
    const items = []
    skip()
    if (text[index] === ']') { index += 1; return { type: 'array', start, end: index, items } }
    for (;;) {
      items.push(parseValue())
      skip()
      if (text[index] === ',') {
        index += 1
        skip()
        if (text[index] === ']') { index += 1; break }
        continue
      }
      if (text[index] === ']') { index += 1; break }
      throw new Error('expected "," or "]"')
    }
    return { type: 'array', start, end: index, items }
  }

  const root = parseValue()
  skip()
  if (index !== length) throw new Error('unexpected trailing content')
  return root
}

export function parseZedSettings(text) {
  if (typeof text !== 'string') return { ok: false, message: 'Zed settings content must be text.', reason: 'parse' }
  if (Buffer.byteLength(text, 'utf8') > maxZedSettingsBytes) return { ok: false, message: 'Zed settings exceed 256 KiB.', reason: 'size' }
  const source = text.trim() ? text : '{}'
  let tree
  try {
    tree = parseJsoncTree(source)
  } catch (error) {
    return { ok: false, message: `Zed settings JSONC is invalid: ${error.message}.`, reason: 'parse' }
  }
  if (tree.type !== 'object') return { ok: false, message: 'Zed settings must be a JSON object.', reason: 'invalid-schema' }
  const value = toPlain(tree)
  if (value.context_servers !== undefined && !isRecord(value.context_servers)) {
    return { ok: false, message: 'Zed settings context_servers must be an object.', reason: 'invalid-schema' }
  }
  return { ok: true, value, tree, source }
}

function toPlain(node) {
  if (node.type === 'object') {
    const out = {}
    for (const member of node.members) out[member.key] = toPlain(member.value)
    return out
  }
  if (node.type === 'array') return node.items.map(toPlain)
  return node.value
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function lineIndent(text, offset) {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1
  const prefix = text.slice(lineStart, offset)
  const match = /^[ \t]*/.exec(prefix)
  return match ? match[0] : ''
}

function renderValue(value, indent) {
  const body = JSON.stringify(value, null, 2)
  if (body === undefined) throw new Error('Cannot render an undefined settings value.')
  return body.split('\n').map((line, position) => (position === 0 ? line : indent + line)).join('\n')
}

function splice(text, start, deleteCount, insert) {
  return text.slice(0, start) + insert + text.slice(start + deleteCount)
}

function objectClosingIndent(text, node) {
  const closeOffset = node.end - 1
  const lineStart = text.lastIndexOf('\n', closeOffset - 1) + 1
  if (lineStart > node.start && /^[ \t]*$/.test(text.slice(lineStart, closeOffset))) return text.slice(lineStart, closeOffset)
  return lineIndent(text, node.start)
}

function insertMember(text, node, memberSource) {
  const closingIndent = objectClosingIndent(text, node)
  const innerIndent = `${closingIndent}  `
  const multiline = text.slice(node.start, node.end).includes('\n')
  const last = node.members[node.members.length - 1]
  if (!last) {
    const insertAt = node.start + 1
    return splice(text, insertAt, 0, `\n${innerIndent}${memberSource}\n${closingIndent}`)
  }
  const separator = multiline ? `,\n${innerIndent}` : ', '
  return splice(text, last.value.end, 0, `${separator}${memberSource}`)
}

function removeMemberSource(text, node, member) {
  const position = node.members.indexOf(member)
  const previous = node.members[position - 1]
  const next = node.members[position + 1]
  if (next) return splice(text, member.keyStart, next.keyStart - member.keyStart, '')
  if (previous) return splice(text, previous.value.end, member.value.end - previous.value.end, '')
  return splice(text, member.keyStart, member.value.end - member.keyStart, '')
}

function findMember(node, key) {
  return node.members.find((member) => member.key === key)
}

export function setZedMcpEntryText(text, entry) {
  const parsed = parseZedSettings(text)
  if (!parsed.ok) return parsed
  const { tree, source } = parsed
  const servers = findMember(tree, 'context_servers')
  if (!servers) {
    const closingIndent = objectClosingIndent(source, tree)
    const innerIndent = `${closingIndent}  `
    const keyIndent = `${innerIndent}  `
    const member = `"context_servers": {\n${keyIndent}"${zedMcpServerName}": ${renderValue(entry, keyIndent)}\n${innerIndent}}`
    return finishEdit(insertMember(source, tree, member))
  }
  if (servers.value.type !== 'object') {
    return { ok: false, message: 'Zed settings context_servers must be an object.', reason: 'invalid-schema' }
  }
  const existing = findMember(servers.value, zedMcpServerName)
  if (existing) {
    const indent = lineIndent(source, existing.keyStart)
    return finishEdit(splice(source, existing.value.start, existing.value.end - existing.value.start, renderValue(entry, indent)))
  }
  const innerIndent = `${objectClosingIndent(source, servers.value)}  `
  return finishEdit(insertMember(source, servers.value, `"${zedMcpServerName}": ${renderValue(entry, innerIndent)}`))
}

export function removeZedMcpEntryText(text) {
  const parsed = parseZedSettings(text)
  if (!parsed.ok) return parsed
  const { tree, source } = parsed
  const servers = findMember(tree, 'context_servers')
  if (!servers) return { ok: false, message: 'OpenPets MCP is not configured in Zed settings.', reason: 'invalid-schema' }
  if (servers.value.type !== 'object') {
    return { ok: false, message: 'Zed settings context_servers must be an object.', reason: 'invalid-schema' }
  }
  const existing = findMember(servers.value, zedMcpServerName)
  if (!existing) return { ok: false, message: 'OpenPets MCP is not configured in Zed settings.', reason: 'invalid-schema' }
  return finishEdit(removeMemberSource(source, servers.value, existing))
}

function finishEdit(text) {
  const next = text.endsWith('\n') ? text : `${text}\n`
  const parsed = parseZedSettings(next)
  if (!parsed.ok) return parsed
  return { ok: true, text: next }
}

// ---------------------------------------------------------------------------
// Reading, classifying and writing the settings file.
// ---------------------------------------------------------------------------

function hasParentTraversal(path) {
  return path.split(/[\\/]+/u).includes('..')
}

function assertSafeParentDirectory(path) {
  if (!isAbsolute(path) || path.includes('\0') || hasParentTraversal(path)) {
    return { ok: false, message: 'Zed settings parent path is unsafe.', reason: 'unsafe-path' }
  }
  const absolute = resolve(path)
  const root = absolute.indexOf('/') === 0 ? '/' : ''
  const parts = absolute.slice(root.length).split(/[\\/]+/u).filter(Boolean)
  let current = root
  for (const part of parts) {
    current = join(current, part)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (!stat) break
    if (stat.isSymbolicLink()) return { ok: false, message: 'Zed settings parent must not contain symlink segments.', reason: 'symlink' }
    if (!stat.isDirectory()) return { ok: false, message: 'Zed settings parent path segment must be a directory.', reason: 'unsafe-path' }
  }
  return { ok: true }
}

function assertSafeConfigPath(settingsPath) {
  if (!isAbsolute(settingsPath) || settingsPath.includes('\0')) {
    return { ok: false, message: 'Zed settings path must be an absolute safe path.', reason: 'unsafe-path' }
  }
  if (hasParentTraversal(settingsPath)) {
    return { ok: false, message: 'Zed settings path must not contain parent traversal segments.', reason: 'unsafe-path' }
  }
  return assertSafeParentDirectory(dirname(settingsPath))
}

function inspectTargetFile(settingsPath, allowMissing) {
  let stat
  try {
    stat = lstatSync(settingsPath, { throwIfNoEntry: false })
  } catch (error) {
    return { ok: false, message: `IO error: ${error.message}`, reason: 'io' }
  }
  if (!stat) {
    return allowMissing ? { ok: true, exists: false } : { ok: false, message: 'Zed settings file does not exist.', reason: 'io' }
  }
  if (stat.isSymbolicLink()) return { ok: false, message: 'Zed settings file is a symlink.', reason: 'symlink' }
  if (!stat.isFile()) return { ok: false, message: 'Zed settings path is not a regular file.', reason: 'not-regular' }
  if (stat.size > maxZedSettingsBytes) return { ok: false, message: 'Zed settings exceed 256 KiB.', reason: 'size' }
  return { ok: true, exists: true }
}

export function readZedSettings(settingsPath) {
  try {
    const pathSafety = assertSafeConfigPath(settingsPath)
    if (!pathSafety.ok) return pathSafety
    const target = inspectTargetFile(settingsPath, true)
    if (!target.ok) return target
    if (!target.exists) return { ok: true, config: {}, content: '', exists: false }
    const content = readFileSync(settingsPath, 'utf8')
    const parsed = parseZedSettings(content)
    if (!parsed.ok) return parsed
    return { ok: true, config: parsed.value, content, exists: true }
  } catch (error) {
    return { ok: false, message: `IO error: ${error instanceof Error ? error.message : String(error)}`, reason: 'io' }
  }
}

const reasonMessages = {
  parse: 'Zed settings JSONC is invalid.',
  size: 'Zed settings are too large.',
  symlink: 'Zed settings path is a symlink or crosses a symlink.',
  'not-regular': 'Zed settings path is not a regular file.',
  'unsafe-path': 'Zed settings path is unsafe.',
  'invalid-schema': 'Zed settings have an invalid schema.',
  io: 'Failed to read Zed settings.',
}

export function classifyZedMcpStatus(readResult, settingsPath, expected) {
  if (!readResult.ok) {
    const status = readResult.reason === 'io' ? 'error' : 'invalid'
    return {
      status,
      message: reasonMessages[readResult.reason] || 'Zed settings could not be read.',
      settingsPath,
      canInstall: false,
      canReplace: false,
      canRemove: false,
      details: readResult.message,
    }
  }

  const expectedEntry = buildZedMcpEntry(expected)
  const base = { settingsPath, canInstall: false, canReplace: false, canRemove: false, previewEntry: expectedEntry }

  if (!readResult.exists) {
    return { ...base, status: 'missing', message: 'Zed settings do not exist; install creates the file with only the OpenPets entry.', canInstall: true }
  }

  const servers = isRecord(readResult.config.context_servers) ? readResult.config.context_servers : undefined
  if (!servers || servers[zedMcpServerName] === undefined) {
    return { ...base, status: 'missing', message: 'OpenPets MCP is not configured in Zed settings.', canInstall: true }
  }

  const entry = servers[zedMcpServerName]
  const shape = inspectEntry(entry)
  if (shape === 'invalid') {
    return { ...base, status: 'invalid', message: 'Zed openpets MCP entry has an invalid schema (allowed fields: command, args, enabled, remote, env, timeout).', details: 'context_servers.openpets is malformed' }
  }
  if (shape === 'conflict') {
    return { ...base, status: 'conflict', message: 'Zed already has a non-OpenPets context server under the openpets key.', canReplace: true, details: 'Existing context_servers.openpets entry is not managed by OpenPets' }
  }
  if (entry.remote === true) {
    const disabled = entry.enabled === false
    return {
      ...base,
      status: 'needs-update',
      message: disabled
        ? 'OpenPets MCP is configured for remote execution and disabled in Zed; local execution is required. Use replace to re-enable it.'
        : 'OpenPets MCP is configured for remote execution in Zed; local execution is required.',
      canInstall: !disabled,
      canReplace: true,
      canRemove: true,
    }
  }
  if (shape === 'disabled') {
    return { ...base, status: 'disabled', message: 'OpenPets MCP is configured in Zed but disabled; replace re-enables it explicitly.', canReplace: true, canRemove: true }
  }
  if (isSameEntry(entry, expectedEntry)) {
    return { ...base, status: 'installed', message: 'OpenPets MCP is installed in Zed and up to date.', canRemove: true }
  }
  return { ...base, status: 'needs-update', message: 'OpenPets MCP in Zed needs an update (version, pet or command differs).', canInstall: true, canReplace: true, canRemove: true }
}

function inspectEntry(value) {
  if (!isRecord(value)) return 'invalid'
  const commandLooksManaged = looksLikeOpenPetsCommand(value.command, value.args)
  if (!isValidEntryShape(value)) return commandLooksManaged ? 'invalid' : 'conflict'
  if (!commandLooksManaged) return 'conflict'
  return value.enabled === false ? 'disabled' : 'managed'
}

function isValidEntryShape(value) {
  const allowed = new Set(['command', 'args', 'enabled', 'remote', 'env', 'timeout'])
  if (Object.keys(value).some((key) => !allowed.has(key))) return false
  if (typeof value.command !== 'string' || !Array.isArray(value.args) || !value.args.every((arg) => typeof arg === 'string')) return false
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') return false
  if (value.remote !== undefined && typeof value.remote !== 'boolean') return false
  if (value.env !== undefined && (!isRecord(value.env) || !Object.values(value.env).every((entry) => typeof entry === 'string'))) return false
  if (value.timeout !== undefined && (typeof value.timeout !== 'number' || !Number.isSafeInteger(value.timeout) || value.timeout < 0)) return false
  return true
}

function looksLikeOpenPetsCommand(command, args) {
  if (typeof command !== 'string' || !Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) return false
  if (command === 'npx') {
    if (args.length < 2 || args[0] !== '-y') return false
    const packageArg = args[1] || ''
    if (!packageArg.startsWith(`${openPetsMcpPackageName}@`)) return false
    return isValidPackageVersion(packageArg.slice(openPetsMcpPackageName.length + 1)) && hasValidPetArgs(args.slice(2))
  }
  return isValidNodeCommand(command) && isValidMcpScriptPath(args[0] || '') && hasValidPetArgs(args.slice(1))
}

function hasValidPetArgs(args) {
  if (args.length === 0) return true
  return args.length === 2 && args[0] === '--pet' && isValidPetId(args[1] || '')
}

function isSameEntry(value, expected) {
  if (!isRecord(value) || value.command !== expected.command || !Array.isArray(value.args)) return false
  return value.args.length === expected.args.length && value.args.every((part, position) => part === expected.args[position])
}

function preserveManagedFields(existing, entry, reenable = false) {
  if (!isRecord(existing)) return entry
  return {
    ...entry,
    ...(existing.enabled === true && !reenable ? { enabled: true } : {}),
    ...(isRecord(existing.env) && Object.values(existing.env).every((item) => typeof item === 'string') ? { env: { ...existing.env } } : {}),
    ...(typeof existing.timeout === 'number' && Number.isSafeInteger(existing.timeout) && existing.timeout >= 0 ? { timeout: existing.timeout } : {}),
    ...(reenable ? { enabled: true } : {}),
  }
}

function currentEntry(config) {
  return isRecord(config.context_servers) ? config.context_servers[zedMcpServerName] : undefined
}

export function planZedMcpChange(settingsPath, options, operation) {
  const existing = readZedSettings(settingsPath)
  if (!existing.ok) return existing
  const status = classifyZedMcpStatus(existing, settingsPath, options)

  if (status.status === 'invalid' || status.status === 'error') {
    return { ok: false, message: status.message, reason: 'invalid-schema' }
  }
  if (operation === 'install') {
    if (status.status === 'disabled' || (status.status === 'needs-update' && !status.canInstall)) {
      return { ok: false, message: 'Cannot install: OpenPets MCP is disabled in Zed settings. Use replace to re-enable it explicitly.', reason: 'invalid-schema' }
    }
    if (status.status === 'conflict') {
      return { ok: false, message: 'Cannot install: Zed has a conflicting openpets context server. Use replace instead.', reason: 'invalid-schema' }
    }
    if (status.status === 'installed') {
      return { ok: false, message: 'OpenPets MCP is already installed in Zed.', reason: 'invalid-schema' }
    }
  }
  if (operation === 'replace') {
    if (status.status === 'missing') {
      return { ok: false, message: 'Cannot replace: OpenPets MCP is not configured in Zed settings. Use install instead.', reason: 'invalid-schema' }
    }
    if (status.status === 'installed') {
      return { ok: false, message: 'Cannot replace: OpenPets MCP is already installed in Zed.', reason: 'invalid-schema' }
    }
  }
  if (operation === 'remove') {
    if (status.status === 'missing') {
      return { ok: false, message: 'OpenPets MCP is not installed in Zed settings.', reason: 'invalid-schema' }
    }
    if (status.status === 'conflict') {
      return { ok: false, message: "Cannot remove: Zed's openpets context server is not managed by OpenPets.", reason: 'invalid-schema' }
    }
    const edited = removeZedMcpEntryText(existing.content)
    if (!edited.ok) return edited
    return buildWritePlan(settingsPath, edited.text, existing.content, existing.exists, status)
  }

  const current = currentEntry(existing.config)
  const nextEntry = status.status === 'conflict'
    ? buildZedMcpEntry(options)
    : preserveManagedFields(current, buildZedMcpEntry(options), status.status === 'disabled' || (isRecord(current) && current.enabled === false))
  const edited = setZedMcpEntryText(existing.content, nextEntry)
  if (!edited.ok) return edited
  return buildWritePlan(settingsPath, edited.text, existing.content, existing.exists, status)
}

function buildWritePlan(settingsPath, content, sourceContent, sourceExists, status) {
  const pathSafety = assertSafeConfigPath(settingsPath)
  if (!pathSafety.ok) return pathSafety
  const target = inspectTargetFile(settingsPath, true)
  if (!target.ok) return target
  const parent = dirname(settingsPath)
  const stamp = `${process.pid}-${Date.now()}-${randomUUID()}`
  return {
    ok: true,
    plan: {
      targetPath: settingsPath,
      backupPath: target.exists ? join(parent, `${basename(settingsPath)}.openpets-backup-${stamp}`) : undefined,
      tempPath: join(parent, `.openpets-${stamp}.tmp`),
      sourceExists: target.exists,
      sourceContent,
      content,
      previousStatus: status.status,
      previousMessage: status.message,
    },
  }
}

export function executeZedMcpWrite(plan) {
  const pathSafety = assertSafeConfigPath(plan.targetPath)
  if (!pathSafety.ok) throw new Error(pathSafety.message)
  const parentSafety = assertSafeParentDirectory(dirname(plan.targetPath))
  if (!parentSafety.ok) throw new Error(parentSafety.message)
  const parsed = parseZedSettings(plan.content)
  if (!parsed.ok) throw new Error(parsed.message)

  const before = inspectTargetFile(plan.targetPath, true)
  if (!before.ok) throw new Error(before.message)
  const beforeContent = before.exists ? readFileSync(plan.targetPath, 'utf8') : ''
  if (before.exists !== plan.sourceExists || beforeContent !== plan.sourceContent) {
    throw new Error('Zed settings changed since this operation was planned. Read the status again and retry.')
  }
  if (before.exists && !plan.backupPath) throw new Error('Zed writes require a backup path for existing settings.')

  mkdirSync(dirname(plan.targetPath), { recursive: true, mode: 0o700 })

  let tempCreated = false
  let backupCreated = false
  try {
    const fd = openSync(plan.tempPath, 'wx', 0o600)
    tempCreated = true
    try {
      writeFileSync(fd, plan.content, 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }

    if (before.exists) {
      try {
        linkSync(plan.targetPath, plan.backupPath)
      } catch (error) {
        if (error && error.code === 'EEXIST') throw new Error('Zed settings changed while this operation was preparing a backup. Retry.')
        throw error
      }
      backupCreated = true
      const backupContent = readFileSync(plan.backupPath, 'utf8')
      if (backupContent !== plan.sourceContent) throw new Error('Zed settings changed while this operation was preparing a backup. Retry.')
    }

    renameSync(plan.tempPath, plan.targetPath)
    tempCreated = false
    try { chmodSync(plan.targetPath, 0o600) } catch { /* best effort */ }

    const published = readFileSync(plan.targetPath, 'utf8')
    if (published !== plan.content) throw new Error('Zed settings did not match the planned content after the write.')
    if (backupCreated) {
      rmSync(plan.backupPath, { force: true })
      backupCreated = false
    }
    return { targetPath: plan.targetPath, content: plan.content }
  } catch (error) {
    if (backupCreated) {
      try {
        if (!lstatSync(plan.backupPath, { throwIfNoEntry: false })) {
          backupCreated = false
        } else if (!lstatSync(plan.targetPath, { throwIfNoEntry: false })) {
          linkSync(plan.backupPath, plan.targetPath)
          rmSync(plan.backupPath, { force: true })
          backupCreated = false
        }
      } catch {
        // A retained backup stays next to the settings file for manual recovery.
      }
    }
    throw error
  } finally {
    if (tempCreated) {
      try { rmSync(plan.tempPath, { force: true }) } catch { /* best effort */ }
    }
  }
}

export function hashSettingsContent(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

export { commandModes }

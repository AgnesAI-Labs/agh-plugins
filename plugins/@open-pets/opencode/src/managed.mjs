import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { ensureTrailingNewline, parseJsonc, setTopLevelValue } from './jsonc.mjs'

export const mcpServerName = 'openpets'
export const cliPackageName = '@open-pets/cli'
export const pluginPackageName = '@open-pets/opencode'
export const instructionRelPath = '.opencode/openpets.md'
export const startMarker = '<!-- OPENPETS:START -->'
export const endMarker = '<!-- OPENPETS:END -->'
const maxInstructionBytes = 1024 * 1024

export class OpenCodeError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

export function validatePetId(value) {
  if (typeof value !== 'string') throw new OpenCodeError('invalid_pet', 'Invalid OpenPets pet id.')
  const trimmed = value.trim()
  if (trimmed !== value || trimmed.length < 1 || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(trimmed)) {
    throw new OpenCodeError('invalid_pet', 'Invalid OpenPets pet id: use lowercase letters, digits, "-" or "_" (max 64 characters).')
  }
  return trimmed
}

export function buildMcpEntry({ cliVersion, petId, commandMode = 'published', cliEntryPath }) {
  const petArgs = petId === undefined ? [] : ['--pet', validatePetId(petId)]
  if (commandMode === 'local' || commandMode === 'bundled') {
    if (!cliEntryPath || !isAbsolute(cliEntryPath)) {
      throw new OpenCodeError('invalid_cli_entry', 'OpenCode local MCP preview requires an absolute CLI entry path.')
    }
    return { type: 'local', command: ['node', cliEntryPath, 'mcp', ...petArgs], enabled: true }
  }
  return { type: 'local', command: ['npx', '-y', `${cliPackageName}@${cliVersion}`, 'mcp', ...petArgs], enabled: true }
}

export function buildPluginSpec({ petId, packageVersion, excludeReactions } = {}) {
  const spec = packageVersion ? `${pluginPackageName}@${packageVersion}` : pluginPackageName
  const pet = petId === undefined ? undefined : validatePetId(petId)
  const exclusions = sanitizeExcludedReactions(excludeReactions)
  if (pet === undefined && exclusions.length === 0) return spec
  return [spec, { ...(pet === undefined ? {} : { pet }), ...(exclusions.length === 0 ? {} : { excludeReactions: exclusions }) }]
}

export function sanitizeExcludedReactions(values) {
  if (!Array.isArray(values)) return []
  const seen = new Set()
  for (const value of values) {
    if (typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value)) seen.add(value)
  }
  return [...seen]
}

export function buildInstructionPath(scope, configDir) {
  if (scope === 'project') return instructionRelPath
  if (!configDir) throw new OpenCodeError('missing_config_dir', 'Global OpenCode instruction path requires a config directory.')
  return join(configDir, 'openpets.md')
}

export function createInstructionBlock() {
  return `${startMarker}\n## OpenPets\n\nOpenPets MCP tools may be available.\n\nUse OpenPets as a short visible status channel for meaningful coding progress:\n- Use \`openpets_say\` when starting, completing, blocking, or needing review on non-trivial work.\n- Keep messages brief, user-facing, and non-sensitive.\n- Do not include code, logs, secrets, URLs, or file paths.\n- Use \`openpets_react\` for small visual or emotional feedback.\n- Use \`openpets_status\` only when checking availability or the targeted pet.\n- Do not spam every internal step.\n${endMarker}\n`
}

export function upsertInstructionBlock(existing) {
  const text = typeof existing === 'string' ? existing : ''
  const block = createInstructionBlock()
  const start = text.indexOf(startMarker)
  const end = text.indexOf(endMarker, start === -1 ? 0 : start)
  if (start !== -1 && end !== -1) return text.slice(0, start) + block.trimEnd() + text.slice(end + endMarker.length)
  if (text.trim() === '') return block
  return `${text.trimEnd()}\n\n${block}`
}

export function removeInstructionBlock(existing) {
  const text = typeof existing === 'string' ? existing : ''
  const start = text.indexOf(startMarker)
  const end = text.indexOf(endMarker, start === -1 ? 0 : start)
  if (start === -1 || end === -1) return text
  return `${(text.slice(0, start) + text.slice(end + endMarker.length)).replace(/\n{3,}/g, '\n\n').trimEnd()}\n`
}

// ---- paths -------------------------------------------------------------

export function projectConfigPaths(projectDir) {
  const root = assertProjectRoot(projectDir)
  return {
    root,
    candidates: [join(root, 'opencode.json'), join(root, 'opencode.jsonc'), join(root, '.opencode', 'opencode.json'), join(root, '.opencode', 'opencode.jsonc')],
    defaultCreatePath: join(root, '.opencode', 'opencode.jsonc'),
    instructionPath: join(root, instructionRelPath),
  }
}

export function globalConfigDir(env = process.env, homeDir = homedir()) {
  if (env.OPENCODE_CONFIG_DIR) return env.OPENCODE_CONFIG_DIR
  return join(env.XDG_CONFIG_HOME || join(homeDir, '.config'), 'opencode')
}

export function globalConfigPaths(env = process.env, homeDir = homedir()) {
  const dir = globalConfigDir(env, homeDir)
  return {
    root: dir,
    candidates: [join(dir, 'config.json'), join(dir, 'opencode.json'), join(dir, 'opencode.jsonc')],
    defaultCreatePath: join(dir, 'opencode.jsonc'),
    instructionPath: buildInstructionPath('global', dir),
  }
}

export function assertProjectRoot(projectDir) {
  if (typeof projectDir !== 'string' || projectDir.trim() === '') {
    throw new OpenCodeError('invalid_project_dir', 'OpenCode project path is required and was not modified.')
  }
  if (!isAbsolute(projectDir)) {
    throw new OpenCodeError('relative_project_dir', `OpenCode project path ${projectDir} must be absolute and was not modified.`)
  }
  const stat = lstatIfExists(projectDir)
  if (!stat) throw new OpenCodeError('missing_project_dir', `OpenCode project path ${projectDir} does not exist and was not modified.`)
  if (stat.isSymbolicLink()) throw new OpenCodeError('symlink_project_dir', `OpenCode project path ${projectDir} is a symbolic link and was not modified.`)
  if (!stat.isDirectory()) throw new OpenCodeError('not_a_directory', `OpenCode project path ${projectDir} is not a directory and was not modified.`)
  return projectDir
}

export function lstatIfExists(path) {
  try {
    return lstatSync(path)
  } catch {
    return undefined
  }
}

export function pathHasEntry(path) {
  return Boolean(lstatIfExists(path))
}

function assertFileSafety(path, label, scope) {
  const stat = lstatIfExists(path)
  if (!stat) return undefined
  if (stat.isSymbolicLink()) {
    throw new OpenCodeError('symlink_rejected', `${label} ${path} is a symbolic link; ${scope} setup leaves it untouched. Remove the link or point it at a real file, then rerun.`)
  }
  if (!stat.isFile()) {
    throw new OpenCodeError('not_a_file', `${label} ${path} is not a regular file and was not modified.`)
  }
  return stat
}

function assertNoSymlinkAncestor(targetPath, label) {
  const existing = nearestExistingAncestor(targetPath)
  let current = existing
  while (current !== dirname(current)) {
    const stat = lstatIfExists(current)
    if (stat?.isSymbolicLink()) {
      throw new OpenCodeError('symlink_parent', `${label} ${current} on the path to ${targetPath} is a symbolic link; nothing was modified.`)
    }
    current = dirname(current)
  }
}

function nearestExistingAncestor(path) {
  let current = path
  while (!pathHasEntry(current) && dirname(current) !== current) current = dirname(current)
  return current
}

export function readConfigs(paths) {
  const configs = []
  for (const candidate of paths.candidates) {
    const stat = lstatIfExists(candidate)
    if (!stat) continue
    assertFileSafety(candidate, 'OpenCode config', 'OpenCode')
    const text = readFileSync(candidate, 'utf8')
    const parsed = parseJsonc(text)
    if (!parsed.ok) throw new OpenCodeError('invalid_config', `${candidate}: ${parsed.message}`)
    configs.push({ path: candidate, text, config: parsed.value })
  }
  return configs
}

export function readInstruction(path) {
  const stat = assertFileSafety(path, 'OpenCode instruction', 'OpenCode')
  if (!stat) return ''
  if (stat.size > maxInstructionBytes) throw new OpenCodeError('instruction_too_large', `OpenCode instruction ${path} is too large and was not modified.`)
  return readFileSync(path, 'utf8')
}

// ---- classifiers -------------------------------------------------------

const installed = (message, matches) => ({ status: 'installed', message, matches })
const notInstalled = (message) => ({ status: 'not_installed', message, matches: [] })
const conflict = (message, matches) => ({ status: 'conflict', message, matches })
const needsUpdate = (message, matches) => ({ status: 'needs_update', message, matches })
const custom = (message, matches) => ({ status: 'custom', message, matches })

export function classifyMcp(configs, expectedOptions) {
  const entries = configs.flatMap((entry, index) => {
    const mcp = isRecord(entry.config.mcp) ? entry.config.mcp : undefined
    const value = mcp?.[mcpServerName]
    return value === undefined ? [] : [{ source: String(index), path: entry.path, value }]
  })
  if (entries.length === 0) return notInstalled('OpenCode OpenPets MCP is not installed.')
  const expected = buildMcpEntry(expectedOptions)
  const current = entries.filter(({ value }) => isSameMcpEntry(value, expected))
  const managed = entries.filter(({ value }) => isManagedMcpEntry(value))
  if (current.length === 1 && entries.length === 1) return installed('OpenCode OpenPets MCP is installed.', [entries[0].path])
  if (current.length > 0 || managed.length > 0) {
    return entries.length > 1
      ? conflict('OpenCode has OpenPets MCP entries in multiple config files.', entries.map((e) => e.path))
      : needsUpdate('OpenCode OpenPets MCP needs update.', entries.map((e) => e.path))
  }
  return custom('OpenCode has a custom openpets MCP entry.', entries.map((e) => e.path))
}

export function classifyInstructions(configs, scope, configDir, instructionText) {
  const expected = buildInstructionPath(scope, configDir)
  const entries = configs.flatMap((entry) => (Array.isArray(entry.config.instructions) ? entry.config.instructions : [])
    .filter((value) => typeof value === 'string' && isOpenPetsLikeInstruction(value))
    .map((value) => ({ path: entry.path, value })))
  const managedEntries = entries.filter(({ value }) => value === expected)
  if (entries.length === 0) return notInstalled('OpenCode OpenPets instructions are not installed.')
  if (managedEntries.length > 1 || (managedEntries.length > 0 && managedEntries.length !== entries.length)) {
    return conflict('OpenCode has conflicting OpenPets instruction entries.', entries.map((e) => e.path))
  }
  if (managedEntries.length === 1 && hasManagedInstructionBlock(instructionText)) {
    return installed('OpenCode OpenPets instructions are installed.', managedEntries.map((e) => e.path))
  }
  if (managedEntries.length === 1) return needsUpdate('OpenCode OpenPets instruction file needs the managed block.', managedEntries.map((e) => e.path))
  return custom('OpenCode has custom OpenPets-like instruction entries.', entries.map((e) => e.path))
}

export function classifyPlugin(configs, { petId, packageVersion, excludeReactions } = {}) {
  const expected = buildPluginSpec({ petId, packageVersion, excludeReactions })
  const entries = configs.flatMap((entry) => (Array.isArray(entry.config.plugin) ? entry.config.plugin : [])
    .map((value) => ({ path: entry.path, value })))
  const current = entries.filter(({ value }) => isExpectedPlugin(value, expected))
  const managed = entries.filter(({ value }) => isManagedPluginEntry(value))
  const like = entries.filter(({ value }) => !isManagedPluginEntry(value) && isOpenPetsLikePluginEntry(value))
  const paths = (list) => [...new Set(list.map((entry) => entry.path))]
  if (current.length === 1 && managed.length === 1 && like.length === 0) return installed('OpenCode OpenPets plugin is installed.', paths(current))
  if (managed.length > 0 && like.length > 0) return conflict('OpenCode has conflicting OpenPets plugin entries.', paths([...managed, ...like]))
  if (managed.length > 0) {
    return managed.length > 1
      ? conflict('OpenCode has OpenPets plugin entries in multiple files.', paths(managed))
      : needsUpdate('OpenCode OpenPets plugin needs update.', paths(managed))
  }
  if (like.length > 0) return custom('OpenCode has custom OpenPets-like plugin entries.', paths(like))
  return notInstalled('OpenCode OpenPets plugin is not installed.')
}

function isSameMcpEntry(value, expected) {
  if (!isRecord(value) || value.type !== 'local' || value.enabled !== true || !Array.isArray(value.command)) return false
  const keys = Object.keys(value).sort().join(',')
  if (keys !== 'command,enabled,type' && keys !== 'command,enabled,environment,type') return false
  return value.command.length === expected.command.length && value.command.every((part, index) => part === expected.command[index])
}

export function isManagedMcpEntry(value) {
  if (!isRecord(value) || value.type !== 'local' || value.enabled !== true || !Array.isArray(value.command)) return false
  const keys = Object.keys(value).sort().join(',')
  if (keys !== 'command,enabled,type' && keys !== 'command,enabled,environment,type') return false
  return isManagedMcpCommand(value.command)
}

function isManagedMcpCommand(command) {
  if (!command.every((part) => typeof part === 'string')) return false
  if (command.length >= 4 && command[0] === 'npx' && command[1] === '-y') {
    return /^@open-pets\/cli@\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(command[2]) && command[3] === 'mcp' && hasValidPetArgs(command.slice(4))
  }
  if (command.length >= 3 && command[0] === 'node' && command[2] === 'mcp') {
    return /(?:^|[\\/])(?:node_modules[\\/]@open-pets[\\/]cli[\\/]dist[\\/]index\.js|packages[\\/]cli[\\/]dist[\\/]index\.js)$/.test(command[1]) && hasValidPetArgs(command.slice(3))
  }
  return false
}

function hasValidPetArgs(args) {
  if (args.length === 0) return true
  return args.length === 2 && args[0] === '--pet' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(args[1])
}

function isExpectedPlugin(value, expected) {
  if (typeof expected === 'string') return value === expected
  return Array.isArray(value) && value.length === 2 && value[0] === expected[0] && samePluginOptions(value[1], expected[1])
}

export function isManagedPluginEntry(value) {
  if (typeof value === 'string') return /^@open-pets\/opencode(?:@[^/]+)?$/.test(value)
  return Array.isArray(value) && value.length === 2 && typeof value[0] === 'string'
    && /^@open-pets\/opencode(?:@[^/]+)?$/.test(value[0]) && isPluginOptions(value[1])
}

export function isOpenPetsLikePluginEntry(value) {
  if (typeof value === 'string') return /openpets|open-pets/i.test(value)
  if (Array.isArray(value)) return value.some(isOpenPetsLikePluginEntry)
  return false
}

function isPluginOptions(value) {
  if (!isRecord(value)) return false
  const keys = Object.keys(value).sort()
  const hasPet = keys.includes('pet')
  const hasExclusions = keys.includes('excludeReactions')
  if (!hasPet && !hasExclusions) return false
  if (keys.length !== (hasPet ? 1 : 0) + (hasExclusions ? 1 : 0)) return false
  if (hasPet && (typeof value.pet !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value.pet))) return false
  if (!hasExclusions) return true
  return Array.isArray(value.excludeReactions) && value.excludeReactions.length > 0 && value.excludeReactions.every((item) => typeof item === 'string')
}

function samePluginOptions(value, expected) {
  if (!isPluginOptions(value)) return false
  if (value.pet !== expected.pet) return false
  const left = new Set(value.excludeReactions ?? [])
  const right = new Set(expected.excludeReactions ?? [])
  return left.size === right.size && [...right].every((item) => left.has(item))
}

function isOpenPetsLikeInstruction(value) {
  return /openpets\.md$/i.test(value) || /@open-pets\/opencode/i.test(value)
}

export function hasManagedInstructionBlock(value) {
  return typeof value === 'string' && /<!-- OPENPETS:START -->[\s\S]*?<!-- OPENPETS:END -->/.test(value)
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// ---- planning and writing ---------------------------------------------

export function planSetup({ scope, projectDir, configDir = globalConfigDir(), petId, cliVersion, commandMode, cliEntryPath, excludeReactions }) {
  if (!scope || (scope !== 'project' && scope !== 'global')) throw new OpenCodeError('invalid_scope', 'scope must be "project" or "global".')
  const paths = scope === 'project' ? projectConfigPaths(projectDir) : globalConfigPaths({ OPENCODE_CONFIG_DIR: configDir }, homedir())
  const configs = readConfigs(paths)
  const instructionText = readInstruction(paths.instructionPath)
  const mcpOptions = { cliVersion, petId, commandMode, cliEntryPath }
  const mcp = classifyMcp(configs, mcpOptions)
  const instructions = classifyInstructions(configs, scope, configDir, instructionText)
  const plugin = classifyPlugin(configs, { petId, packageVersion: cliVersion, excludeReactions })
  for (const status of [mcp, instructions, plugin]) {
    if (status.status === 'custom' || status.status === 'conflict') {
      throw new OpenCodeError(status.status, `${status.message} Edit or remove the custom OpenPets OpenCode entry, then rerun setup.`)
    }
  }
  const target = selectConfigTarget({ scope, configDir, paths, configs })
  const targetText = configs.find((entry) => entry.path === target)?.text ?? '{}\n'
  const parsed = parseJsonc(targetText)
  if (!parsed.ok) throw new OpenCodeError('invalid_config', `${target}: ${parsed.message}`)
  const nextConfig = nextConfigFor(parsed.value, { scope, configDir, petId, cliVersion, commandMode, cliEntryPath, excludeReactions })
  let nextText = targetText
  for (const key of ['mcp', 'instructions', 'plugin']) {
    const updated = setTopLevelValue(nextText, key, nextConfig[key])
    if (updated === null) throw new OpenCodeError('unsupported_config', `OpenCode config ${target} could not be updated safely; edit it manually.`)
    nextText = updated
  }
  nextText = ensureTrailingNewline(nextText)
  const check = parseJsonc(nextText)
  if (!check.ok) throw new OpenCodeError('invalid_result', `OpenCode config ${target} update produced invalid JSONC; nothing was written.`)
  return {
    scope,
    petId,
    configPath: target,
    instructionPath: paths.instructionPath,
    instructionText: upsertInstructionBlock(instructionText),
    configText: nextText,
    cleanupWrites: planCleanupWrites({ scope, configDir, configs, selected: target }),
    statuses: { mcp, instructions, plugin },
  }
}

function hasManagedEntry(config, managedPath) {
  const entry = isRecord(config.mcp) ? config.mcp[mcpServerName] : undefined
  if (entry !== undefined && isManagedMcpEntry(entry)) return true
  if (Array.isArray(config.instructions) && config.instructions.includes(managedPath)) return true
  return Array.isArray(config.plugin) && config.plugin.some((value) => isManagedPluginEntry(value))
}

function selectConfigTarget({ scope, configDir, paths, configs }) {
  const managedPath = buildInstructionPath(scope, configDir)
  const owners = [...new Set(configs.filter((entry) => hasManagedEntry(entry.config, managedPath)).map((entry) => entry.path))]
  if (owners.length > 1) {
    throw new OpenCodeError('conflict', `OpenCode has OpenPets entries in multiple config files (${owners.join(', ')}). Remove duplicates, then rerun setup.`)
  }
  const arrayOwner = scope === 'global' ? selectArrayFieldOwner(paths, configs, managedPath) : undefined
  if (arrayOwner) return arrayOwner
  if (owners.length === 1) return owners[0]
  const existing = configs.map((entry) => entry.path)
  // Global precedence: opencode.jsonc overrides opencode.json, which overrides config.json.
  const ordered = scope === 'global' ? [...paths.candidates].reverse() : paths.candidates
  return ordered.find((candidate) => existing.includes(candidate)) ?? paths.defaultCreatePath
}

// Picks the file that actually owns the plugin/instruction arrays, honouring precedence.
function selectArrayFieldOwner(paths, configs, managedPath) {
  const byPath = new Map(configs.map((entry) => [entry.path, entry.config]))
  const find = (field, isManaged) => {
    const ordered = [...paths.candidates].reverse().flatMap((candidate) => {
      const config = byPath.get(candidate)
      const values = config?.[field]
      return Array.isArray(values) ? [{ path: candidate, values }] : []
    })
    for (let index = 0; index < ordered.length; index += 1) {
      const entry = ordered[index]
      const isUser = (value) => !isManaged(value)
      if (entry.values.some(isUser)) return entry.path
      const lowerUser = ordered.slice(index + 1).find((item) => item.values.some(isUser))?.path
      if (entry.values.some(isManaged)) return lowerUser ?? entry.path
      if (lowerUser) {
        throw new OpenCodeError('shadowed_arrays', `OpenCode global ${field} array in a higher-precedence config shadows user ${field} entries in a lower-precedence config. Consolidate them before installing OpenPets.`)
      }
      return entry.path
    }
    return undefined
  }
  const pluginOwner = find('plugin', (value) => isManagedPluginEntry(value))
  const instructionOwner = find('instructions', (value) => value === managedPath)
  const owners = [...new Set([pluginOwner, instructionOwner].filter((value) => typeof value === 'string'))]
  if (owners.length > 1) {
    throw new OpenCodeError('split_arrays', 'OpenCode global plugin and instruction arrays live in different config files. Consolidate them before installing OpenPets.')
  }
  return owners[0]
}

function planCleanupWrites({ scope, configDir, configs, selected }) {
  const managedPath = buildInstructionPath(scope, configDir)
  const writes = []
  for (const entry of configs) {
    if (entry.path === selected || !hasManagedEntry(entry.config, managedPath)) continue
    const content = removalTextFor(entry, managedPath)
    if (content !== null) writes.push({ targetPath: entry.path, content })
  }
  return writes
}

function nextConfigFor(config, options) {
  const mcp = isRecord(config.mcp) ? { ...config.mcp } : {}
  mcp[mcpServerName] = buildMcpEntry(options)
  const relPath = buildInstructionPath(options.scope, options.configDir)
  const previousInstructions = Array.isArray(config.instructions) ? config.instructions.filter((entry) => typeof entry === 'string') : []
  const instructions = [...new Set([...previousInstructions, relPath])]
  const previousPlugin = Array.isArray(config.plugin) ? config.plugin.filter((entry) => !isManagedPluginEntry(entry)) : []
  const plugin = [...previousPlugin, buildPluginSpec({ petId: options.petId, packageVersion: options.cliVersion, excludeReactions: options.excludeReactions })]
  return { mcp, instructions, plugin }
}

export function planRemoval({ scope, projectDir, configDir = globalConfigDir() }) {
  if (!scope || (scope !== 'project' && scope !== 'global')) throw new OpenCodeError('invalid_scope', 'scope must be "project" or "global".')
  const paths = scope === 'project' ? projectConfigPaths(projectDir) : globalConfigPaths({ OPENCODE_CONFIG_DIR: configDir }, homedir())
  const configs = readConfigs(paths)
  const instructionText = readInstruction(paths.instructionPath)
  const managedPath = buildInstructionPath(scope, configDir)
  const writes = []
  for (const entry of configs) {
    const content = removalTextFor(entry, managedPath)
    if (content !== null) writes.push({ targetPath: entry.path, content })
  }
  if (hasManagedInstructionBlock(instructionText)) {
    writes.push({ targetPath: paths.instructionPath, content: removeInstructionBlock(instructionText) })
  }
  return { scope, writes }
}

// Removes only entries this plugin recognizes as managed; custom entries stay untouched.
function removalTextFor(entry, managedPath) {
  const config = entry.config
  const next = {}
  if (isRecord(config.mcp) && isManagedMcpEntry(config.mcp[mcpServerName])) {
    const mcp = { ...config.mcp }
    delete mcp[mcpServerName]
    next.mcp = mcp
  }
  if (Array.isArray(config.instructions)) {
    const instructions = config.instructions.filter((value) => value !== managedPath)
    if (instructions.length !== config.instructions.length) next.instructions = instructions
  }
  if (Array.isArray(config.plugin)) {
    const plugin = config.plugin.filter((value) => !isManagedPluginEntry(value))
    if (plugin.length !== config.plugin.length) next.plugin = plugin
  }
  const keys = Object.keys(next)
  if (keys.length === 0) return null
  let text = entry.text
  for (const key of keys) {
    const updated = setTopLevelValue(text, key, next[key])
    if (updated === null) throw new OpenCodeError('unsupported_config', `OpenCode config ${entry.path} could not be updated safely; edit it manually.`)
    text = updated
  }
  return ensureTrailingNewline(text)
}

export function applyWrites(writes, rootPath) {
  const written = []
  for (const write of writes) {
    written.push(safeWrite(write.targetPath, write.content, rootPath))
  }
  return written
}

export function safeWrite(targetPath, content, rootPath) {
  if (rootPath) {
    const rel = relative(rootPath, targetPath)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new OpenCodeError('escapes_root', `Refusing to write ${targetPath}: it is outside ${rootPath}.`)
    }
  }
  assertNoSymlinkAncestor(dirname(targetPath), 'OpenCode write path')
  const existing = assertFileSafety(targetPath, 'OpenCode write target', 'OpenCode')
  const parent = dirname(targetPath)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const stamp = `${process.pid}-${Date.now()}-${randomUUID()}`
  const tempPath = join(parent, `.openpets-${stamp}.tmp`)
  let backupPath
  if (existing) {
    backupPath = allocateBackup(targetPath, stamp)
    const backupFd = openSync(backupPath, 'wx', 0o600)
    try {
      writeFileSync(backupFd, readFileSync(targetPath))
    } finally {
      closeSync(backupFd)
    }
  }
  const fd = openSync(tempPath, 'wx', 0o600)
  try {
    writeFileSync(fd, content, 'utf8')
  } finally {
    closeSync(fd)
  }
  renameSync(tempPath, targetPath)
  try {
    chmodSync(targetPath, 0o600)
  } catch {}
  return { path: targetPath, backupPath }
}

function allocateBackup(targetPath, stamp) {
  let candidate = `${targetPath}.openpets-backup-${stamp}.json`
  if (!pathHasEntry(candidate)) return candidate
  for (let index = 1; index < 1000; index += 1) {
    candidate = `${targetPath}.openpets-backup-${stamp}.${index}.json`
    if (!pathHasEntry(candidate)) return candidate
  }
  throw new OpenCodeError('backup_collision', `Unable to allocate a backup path next to ${targetPath}.`)
}

export function listManagedFiles(rootPath) {
  try {
    return readdirSync(rootPath).filter((name) => /\.openpets-backup-/.test(name)).sort()
  } catch {
    return []
  }
}

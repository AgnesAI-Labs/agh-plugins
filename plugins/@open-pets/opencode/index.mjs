import fs from 'node:fs'
import {
  OpenCodeError,
  applyWrites,
  buildMcpEntry,
  buildPluginSpec,
  classifyInstructions,
  classifyMcp,
  classifyPlugin,
  createInstructionBlock,
  globalConfigDir,
  globalConfigPaths,
  listManagedFiles,
  planRemoval,
  planSetup,
  projectConfigPaths,
  readConfigs,
  readInstruction,
} from './src/managed.mjs'
import { array, boolean, enumeration, object, optional, string } from './src/schema.mjs'

const SKILL_URL = new URL('./skills/opencode-setup/SKILL.md', import.meta.url)
const TypeBoxKind = Symbol.for('TypeBox.Kind')

function assertTypeBoxSchema(name, schema) {
  if (schema === null || typeof schema !== 'object' || schema[TypeBoxKind] !== 'Object') {
    throw new Error(name + ' parameters must be a TypeBox object schema carrying TypeBox.Kind')
  }
  return schema
}

const ok = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], structured: value })
const failed = (error) => ({
  isError: true,
  content: [{
    type: 'text',
    text: JSON.stringify({
      ok: false,
      code: error instanceof OpenCodeError ? error.code : 'opencode_failed',
      message: error instanceof Error ? error.message : String(error),
    }, null, 2),
  }],
})

// The Host validates meta strictly: these four booleans and nothing else.
const readonlyMeta = () => ({ isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false })
const writeMeta = (destructive) => ({ isReadOnly: false, isDestructive: destructive === true, isConcurrencySafe: false, isOpenWorld: false })

const scopeParam = optional(enumeration(['project', 'global'], 'Which OpenCode config scope to inspect or change.'))
const projectDirParam = optional(string({ description: 'Absolute path of the OpenCode project directory. Required when scope is project.' }))
const configDirParam = optional(string({ description: 'Absolute global OpenCode config directory. Defaults to $OPENCODE_CONFIG_DIR, then $XDG_CONFIG_HOME/opencode.' }))
const petIdParam = optional(string({ pattern: '^[a-z0-9][a-z0-9_-]{0,63}$', description: 'OpenPets pet id to pass to the MCP server with --pet.' }))
const cliVersionParam = optional(string({ description: 'Published @open-pets/cli version used in the npx MCP command, for example 5.0.0.' }))
const commandModeParam = optional(enumeration(['published', 'local', 'bundled'], 'published uses npx @open-pets/cli; local and bundled use node <cliEntryPath>.'))
const cliEntryPathParam = optional(string({ description: 'Absolute path to the CLI entry file, required for local and bundled command modes.' }))
const excludeReactionsParam = optional(array(string({ maxLength: 32 }), { maxItems: 24 }))

function scopeOf(args) {
  return args?.scope === 'global' ? 'global' : 'project'
}

function resolveDirs(args) {
  const scope = scopeOf(args)
  const configDir = args?.configDir || globalConfigDir()
  if (scope === 'project') return { scope, configDir, paths: projectConfigPaths(args?.projectDir) }
  return { scope, configDir, paths: globalConfigPaths({ OPENCODE_CONFIG_DIR: configDir }) }
}

function summarizeStatus({ scope, paths, mcp, instructions, plugin, configs }) {
  return {
    ok: true,
    scope,
    configDir: paths.root,
    instructionPath: paths.instructionPath,
    existingConfigs: configs.map((entry) => entry.path),
    mcp,
    instructions,
    plugin,
    installed: mcp.status === 'installed' && instructions.status === 'installed' && plugin.status === 'installed',
  }
}

const statusParameters = object({
  scope: scopeParam,
  projectDir: projectDirParam,
  configDir: configDirParam,
  petId: petIdParam,
  cliVersion: cliVersionParam,
})

const setupParameters = object({
  scope: scopeParam,
  projectDir: projectDirParam,
  configDir: configDirParam,
  petId: petIdParam,
  cliVersion: cliVersionParam,
  commandMode: commandModeParam,
  cliEntryPath: cliEntryPathParam,
  excludeReactions: excludeReactionsParam,
})

const removeParameters = object({
  scope: scopeParam,
  projectDir: projectDirParam,
  configDir: configDirParam,
})

const previewParameters = object({
  petId: petIdParam,
  cliVersion: cliVersionParam,
  commandMode: commandModeParam,
  cliEntryPath: cliEntryPathParam,
  excludeReactions: excludeReactionsParam,
  withPlugin: optional(boolean('Include the OpenCode plugin array entry for @open-pets/opencode in the preview.')),
})

export const tools = {
  status: {
    name: 'opencode_status',
    description:
      'Read-only OpenCode/OpenPets installation report: resolves the project or global OpenCode config paths, parses the JSONC config files, and classifies the managed openpets MCP entry, instruction entry and plugin entry as installed, needs_update, custom, conflict or not_installed. Never writes.',
    parameters: statusParameters,
    meta: readonlyMeta(),
    async execute(args) {
      try {
        const { scope, configDir, paths } = resolveDirs(args)
        const configs = readConfigs(paths)
        const instructionText = readInstruction(paths.instructionPath)
        const mcp = classifyMcp(configs, { cliVersion: args?.cliVersion || '0.0.0', petId: args?.petId })
        const instructions = classifyInstructions(configs, scope, configDir, instructionText)
        const plugin = classifyPlugin(configs, { petId: args?.petId, packageVersion: args?.cliVersion })
        return ok(summarizeStatus({ scope, paths, mcp, instructions, plugin, configs }))
      } catch (error) {
        return failed(error)
      }
    },
  },
  preview: {
    name: 'opencode_entry_preview',
    description:
      'Read-only builder for the exact OpenCode fragments OpenPets writes: the local MCP server entry (npx published mode or node local/bundled mode), the @open-pets/opencode plugin array entry, the instruction file path and the managed instruction block text. Nothing is written.',
    parameters: previewParameters,
    meta: readonlyMeta(),
    async execute(args) {
      try {
        const cliVersion = args?.cliVersion || '0.0.0'
        const entry = buildMcpEntry({ cliVersion, petId: args?.petId, commandMode: args?.commandMode, cliEntryPath: args?.cliEntryPath })
        return ok({
          ok: true,
          mcp: { openpets: entry },
          plugin: args?.withPlugin === true ? [buildPluginSpec({ petId: args?.petId, packageVersion: cliVersion, excludeReactions: args?.excludeReactions })] : undefined,
          instructionPath: { project: '.opencode/openpets.md', global: '<configDir>/openpets.md' },
          instructionBlock: createInstructionBlock(),
        })
      } catch (error) {
        return failed(error)
      }
    },
  },
  setupPreview: {
    name: 'opencode_setup_preview',
    description:
      'Read-only setup plan for OpenCode: resolves the effective config file, classifies the current openpets MCP, instruction and plugin entries, and returns the exact JSONC text and instruction file text that setup would write, plus the current statuses. Rejects custom or conflicting entries and refuses symlinked paths. Nothing is written.',
    parameters: setupParameters,
    meta: readonlyMeta(),
    async execute(args) {
      try {
        const plan = planSetup({
          scope: scopeOf(args),
          projectDir: args?.projectDir,
          configDir: args?.configDir || globalConfigDir(),
          petId: args?.petId,
          cliVersion: args?.cliVersion || '0.0.0',
          commandMode: args?.commandMode,
          cliEntryPath: args?.cliEntryPath,
          excludeReactions: args?.excludeReactions,
        })
        return ok({
          ok: true,
          scope: plan.scope,
          wouldWrite: [plan.configPath, plan.instructionPath, ...(plan.cleanupWrites ?? []).map((write) => write.targetPath)],
          cleanupWrites: plan.cleanupWrites ?? [],
          statuses: plan.statuses,
          configText: plan.configText,
          instructionText: plan.instructionText,
        })
      } catch (error) {
        return failed(error)
      }
    },
  },
  setupApply: {
    name: 'opencode_setup_apply',
    description:
      'Apply the OpenCode/OpenPets setup: writes the openpets MCP entry, the instruction entry and the @open-pets/opencode plugin entry into the effective JSONC config, and upserts the managed instruction block in the instruction file. Every existing file is backed up next to the target, writes are atomic with mode 0600, path escapes and symlinks are refused, and custom or conflicting entries stop the run before any write.',
    parameters: setupParameters,
    meta: writeMeta(false),
    async execute(args) {
      try {
        const scope = scopeOf(args)
        const configDir = args?.configDir || globalConfigDir()
        const plan = planSetup({
          scope,
          projectDir: args?.projectDir,
          configDir,
          petId: args?.petId,
          cliVersion: args?.cliVersion || '0.0.0',
          commandMode: args?.commandMode,
          cliEntryPath: args?.cliEntryPath,
          excludeReactions: args?.excludeReactions,
        })
        const root = scope === 'project' ? projectConfigPaths(args?.projectDir).root : configDir
        const written = applyWrites([
          ...(plan.cleanupWrites ?? []),
          { targetPath: plan.configPath, content: plan.configText },
          { targetPath: plan.instructionPath, content: plan.instructionText },
        ], root)
        return ok({ ok: true, scope, configPath: plan.configPath, written, statuses: plan.statuses, backups: written.map((entry) => entry.backupPath).filter(Boolean), leftoverBackups: listManagedFiles(root) })
      } catch (error) {
        return failed(error)
      }
    },
  },
  remove: {
    name: 'opencode_remove',
    description:
      'Remove every OpenPets-managed OpenCode entry: the openpets MCP server entry, managed instruction entries and the managed instruction block, and the @open-pets/opencode plugin entries. Only entries this plugin recognizes as managed are removed; custom entries are left in place. Existing files are backed up first and writes are atomic.',
    parameters: removeParameters,
    meta: writeMeta(true),
    async execute(args) {
      try {
        const scope = scopeOf(args)
        const configDir = args?.configDir || globalConfigDir()
        const plan = planRemoval({ scope, projectDir: args?.projectDir, configDir })
        if (plan.writes.length === 0) {
          return ok({ ok: true, scope, written: [], note: 'No managed OpenPets OpenCode entries were found; nothing was changed.' })
        }
        const root = scope === 'project' ? projectConfigPaths(args?.projectDir).root : configDir
        const written = applyWrites(plan.writes, root)
        return ok({ ok: true, scope, written, backups: written.map((entry) => entry.backupPath).filter(Boolean) })
      } catch (error) {
        return failed(error)
      }
    },
  },
}

export const openPetsOpenCode = {
  inject: ['tools', 'skills'],
  apply(ctx) {
    for (const definition of Object.values(tools)) {
      assertTypeBoxSchema(definition.name, definition.parameters)
      ctx.tools.register(definition)
    }
    if (typeof ctx.skills?.register === 'function') {
      let body
      try {
        body = fs.readFileSync(SKILL_URL, 'utf8')
      } catch {
        body = undefined
      }
      if (typeof body === 'string' && body.trim() !== '') {
        ctx.skills.register({
          name: 'opencode-setup',
          description: 'Configure, inspect and remove the OpenPets entry in an OpenCode project or global config: MCP server entry, instruction file and @open-pets/opencode plugin.',
          body,
        })
      }
    }
  },
}

export { openPetsOpenCode as main }
export default openPetsOpenCode

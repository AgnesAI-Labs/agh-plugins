// AGH community plugin: OpenPets for Zed (@open-pets/zed 5.0.0).
//
// Surface mapping (upstream package -> this plugin):
//   - The pure library API in src/zed-mcp.ts and src/zed-status.ts (entry builders, JSONC
//     read/classify/plan/atomic write)  ->  lib/zed-core.mjs, called by the tools below.
//   - The CLI / desktop Control Center that composed that API  ->  four explicit tools:
//     zed_mcp_status (read-only), zed_mcp_preview (read-only), zed_mcp_install (install or
//     replace, writes the settings file) and zed_mcp_remove.
//   - Upstream's "you must not silently re-enable a disabled entry" rule is kept: install
//     refuses a disabled entry and replace is the explicit re-enable operation.
//
// All writes stay inside the Zed settings directory, keep JSONC comments and unrelated
// settings, and take an exclusive hard-link backup before the atomic rename.
//
// Tool parameters are TypeBox shapes (lib/typebox.mjs): the host only interprets schemas whose
// nodes carry Symbol.for("TypeBox.Kind"), plain JSON Schema is rejected as uninterpretable.

import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  classifyZedMcpStatus,
  executeZedMcpWrite,
  formatZedMcpConfig,
  getZedGlobalSettingsPath,
  planZedMcpChange,
  readZedSettings,
} from './lib/zed-core.mjs'
import { Type } from './lib/typebox.mjs'

const DEFAULT_MCP_VERSION = '5.0.0'
const here = dirname(fileURLToPath(import.meta.url))
const skillPath = join(here, 'skills', 'zed-mcp-setup', 'SKILL.md')

const text = (value) => ({ content: [{ type: 'text', text: value }] })
const failure = (message) => ({ content: [{ type: 'text', text: message }], isError: true })

const settingsPathParam = Type.Optional(Type.String({
  description: 'Absolute path of the Zed settings file. Defaults to the platform global settings.json.',
}))
const versionParam = Type.Optional(Type.String({
  default: DEFAULT_MCP_VERSION,
  description: 'Version of the @open-pets/mcp package used by the published npx entry, for example 5.0.0.',
}))
const petParam = Type.Optional(Type.String({
  description: 'Optional OpenPets pet id passed to the MCP server as --pet; lowercase letters, digits, - or _.',
}))
const modeParam = Type.Optional(Type.Union([
  Type.Literal('published'),
  Type.Literal('local'),
  Type.Literal('bundled'),
], {
  default: 'published',
  description: 'Entry shape: published (npx), local or bundled (node).',
}))
const entryPathParam = Type.Optional(Type.String({
  description: 'Absolute OpenPets MCP script path for local or bundled mode.',
}))
const nodeCommandParam = Type.Optional(Type.String({
  description: 'Node.js command for local or bundled mode; defaults to "node".',
}))
const replaceParam = Type.Optional(Type.Boolean({
  default: false,
  description: 'Use replace semantics: explicit re-enable and overwrite of a disabled or conflicting openpets entry.',
}))

function resolveSettingsPath(settingsPath) {
  if (typeof settingsPath === 'string' && settingsPath.trim() !== '') {
    if (!isAbsolute(settingsPath)) throw new Error('settingsPath must be an absolute path, for example /home/me/.config/zed/settings.json.')
    return settingsPath
  }
  return getZedGlobalSettingsPath()
}

function optionsFrom(args) {
  return {
    mcpVersion: args.mcpVersion || DEFAULT_MCP_VERSION,
    petId: args.petId,
    commandMode: args.commandMode || 'published',
    mcpEntryPath: args.mcpEntryPath,
    nodeCommand: args.nodeCommand,
  }
}

function entryLine(entry) {
  return `${entry.command} ${entry.args.join(' ')}`.trim()
}

function renderStatus(status) {
  const rows = [
    ['status', status.status],
    ['installed', status.status === 'installed' ? 'yes' : 'no'],
    ['settings file', status.settingsPath],
    ['can install', String(status.canInstall)],
    ['can replace', String(status.canReplace)],
    ['can remove', String(status.canRemove)],
  ]
  if (status.previewEntry) rows.push(['preview command', entryLine(status.previewEntry)])
  const width = rows.reduce((max, row) => Math.max(max, row[0].length), 0)
  const lines = rows.map((row) => `${row[0].padEnd(width)} : ${row[1]}`)
  lines.push('', status.message)
  if (status.details) lines.push(`Details: ${status.details}`)
  if (status.status === 'installed' || status.status === 'needs-update') lines.push('No file was changed by this status check.')
  return lines.join('\n')
}

export const main = {
  name: 'openpets-zed',
  apply(ctx) {
    const body = readFileSync(skillPath, 'utf8')

    ctx.skills.register({
      name: 'zed-mcp-setup',
      description: 'Install, repair or remove the OpenPets MCP server entry in Zed global settings.json, keeping JSONC comments and unrelated settings intact.',
      body,
    })

    ctx.tools.register({
      name: 'zed_mcp_status',
      description:
        'Classify the OpenPets MCP entry in the Zed global settings.json: missing, installed, disabled, needs-update, conflict, invalid or error. Read-only.',
      parameters: Type.Object({
        settingsPath: settingsPathParam,
        mcpVersion: versionParam,
        petId: petParam,
        commandMode: modeParam,
        mcpEntryPath: entryPathParam,
        nodeCommand: nodeCommandParam,
      }),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      async execute(args = {}) {
        try {
          const settingsPath = resolveSettingsPath(args.settingsPath)
          const options = optionsFrom(args)
          const status = classifyZedMcpStatus(readZedSettings(settingsPath), settingsPath, options)
          return text(renderStatus(status))
        } catch (error) {
          return failure(`zed_mcp_status failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'zed_mcp_preview',
      description: 'Build the context_servers.openpets JSON object for Zed without touching any file. Read-only.',
      parameters: Type.Object({
        mcpVersion: versionParam,
        petId: petParam,
        commandMode: modeParam,
        mcpEntryPath: entryPathParam,
        nodeCommand: nodeCommandParam,
      }),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      async execute(args = {}) {
        try {
          const config = formatZedMcpConfig(optionsFrom(args))
          const entry = config.context_servers.openpets
          return text([
            'Zed context server entry for openpets:',
            JSON.stringify(config, null, 2),
            '',
            `Command: ${entryLine(entry)}`,
            'Merge this object into context_servers instead of replacing the whole settings file.',
          ].join('\n'))
        } catch (error) {
          return failure(`zed_mcp_preview failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'zed_mcp_install',
      description:
        'Install the OpenPets MCP entry into the Zed settings file, or replace a disabled, conflicting or outdated one when replace=true. Preserves JSONC comments and unrelated settings, writes atomically after an exclusive backup.',
      parameters: Type.Object({
        settingsPath: settingsPathParam,
        mcpVersion: versionParam,
        petId: petParam,
        commandMode: modeParam,
        mcpEntryPath: entryPathParam,
        nodeCommand: nodeCommandParam,
        replace: replaceParam,
      }),
      meta: {
        isReadOnly: false,
        isDestructive: true,
        isConcurrencySafe: false,
        isOpenWorld: false,
      },
      async execute(args = {}) {
        try {
          const settingsPath = resolveSettingsPath(args.settingsPath)
          const options = optionsFrom(args)
          const operation = args.replace === true ? 'replace' : 'install'
          const planned = planZedMcpChange(settingsPath, options, operation)
          if (!planned.ok) return failure(`zed_mcp_install could not plan the change: ${planned.message}`)
          executeZedMcpWrite(planned.plan)
          const after = classifyZedMcpStatus(readZedSettings(settingsPath), settingsPath, options)
          return text([
            `OpenPets MCP ${operation === 'replace' ? 'replaced' : 'installed'} in ${settingsPath}.`,
            `Status after the write: ${after.status}.`,
            `Entry: ${entryLine(after.previewEntry)}`,
            'Only context_servers.openpets was changed; a backup of the previous file was removed after the write was verified.',
          ].join('\n'))
        } catch (error) {
          return failure(`zed_mcp_install failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'zed_mcp_remove',
      description:
        'Remove the managed OpenPets MCP entry from the Zed settings file, leaving every other setting and comment untouched. Refuses unmanaged or invalid entries.',
      parameters: Type.Object({
        settingsPath: settingsPathParam,
        mcpVersion: versionParam,
      }),
      meta: {
        isReadOnly: false,
        isDestructive: true,
        isConcurrencySafe: false,
        isOpenWorld: false,
      },
      async execute(args = {}) {
        try {
          const settingsPath = resolveSettingsPath(args.settingsPath)
          const options = optionsFrom(args)
          const planned = planZedMcpChange(settingsPath, options, 'remove')
          if (!planned.ok) return failure(`zed_mcp_remove could not plan the change: ${planned.message}`)
          executeZedMcpWrite(planned.plan)
          return text(`OpenPets MCP entry removed from ${settingsPath}. Other context servers and settings are unchanged.`)
        } catch (error) {
          return failure(`zed_mcp_remove failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
    })
  },
}

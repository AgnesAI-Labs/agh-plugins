// Agnes community plugin: OpenPets plugin authoring CLI, ported from
// @open-pets/cli 5.0.0 (packages/cli).
//
// The upstream package is a command-line front end for the OpenPets desktop
// app: most of its commands (pet, plugin install, settings, provider, status,
// say, react, configure, mcp, hook) drive the desktop app over IPC or rewrite
// editor configuration files on the local machine. Those flows need the
// running desktop app, its daemon and the `claude` / `openclaw` binaries, so
// they are out of scope here.
//
// What survives the move to Agnes Harness is the author-time half of the CLI,
// which is pure local filesystem work:
//   * `openpets plugin validate <dir>` — the full manifest/asset/panel/locale
//     validator from src/plugin-validate.ts, unchanged in behaviour;
//   * `openpets plugin new <name> --template <t>` — the SDK4 plugin scaffolder
//     from src/plugin-templates.ts + scaffoldPlugin() in src/index.ts, which
//     writes openpets.plugin.json, index.js, test.js, package.json, README.md
//     and locales/en.json.
//
// Both surfaces keep upstream rules: same permissions lists, same manifest
// shape, same template bodies. The desktop app stays the source of truth at
// install time.

import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { validatePluginFolder } from './lib/validate.mjs'
import { packPluginFolder } from './lib/pack.mjs'
import { pluginTemplateNames, pluginTemplates } from './lib/templates.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const Kind = Symbol.for('TypeBox.Kind')
const TypeBoxOptional = Symbol.for('TypeBox.Optional')

export const cliPackageName = '@open-pets/cli'

// ---------------------------------------------------------------------------
// Tool parameter schemas (TypeBox object schemas carry TypeBox.Kind).
// ---------------------------------------------------------------------------

const validateParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    dir: {
      [Kind]: 'String',
      type: 'string',
      description: 'Plugin folder to validate, resolved against the current working directory.',
    },
    profile: {
      [Kind]: 'String',
      [TypeBoxOptional]: 'Optional',
      type: 'string',
      enum: ['local', 'marketplace'],
      description: 'Validation profile. "marketplace" also requires a description and an en locale for official ids. Default "local".',
    },
  },
  required: ['dir'],
  additionalProperties: false,
}

const scaffoldParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    name: {
      [Kind]: 'String',
      type: 'string',
      description: 'Human readable plugin name, 1-60 printable characters.',
    },
    template: {
      [Kind]: 'String',
      [TypeBoxOptional]: 'Optional',
      type: 'string',
      enum: [...pluginTemplateNames],
      description: 'SDK4 starter template. Default "blank".',
    },
    id: {
      [Kind]: 'String',
      [TypeBoxOptional]: 'Optional',
      type: 'string',
      description: 'Reverse-DNS plugin id, 3-64 lowercase characters. Default "local.<slugified name>".',
    },
    dir: {
      [Kind]: 'String',
      [TypeBoxOptional]: 'Optional',
      type: 'string',
      description: 'Target folder, resolved against the current working directory. Default is the slugified name.',
    },
    author: {
      [Kind]: 'String',
      [TypeBoxOptional]: 'Optional',
      type: 'string',
      description: 'Optional author line for the generated README.',
    },
  },
  required: ['name'],
  additionalProperties: false,
}

const packParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    dir: {
      [Kind]: 'String',
      type: 'string',
      description: 'Plugin folder to pack, resolved against the current working directory.',
    },
    out: {
      [Kind]: 'String',
      [TypeBoxOptional]: 'Optional',
      type: 'string',
      description: 'Output .zip path. Default "<id>-<version>.zip" inside the plugin folder.',
    },
  },
  required: ['dir'],
  additionalProperties: false,
}

const readOnlyMeta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
}

const writeMeta = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: false,
}

// ---------------------------------------------------------------------------
// plugin validate
// ---------------------------------------------------------------------------

function describeIssues(result) {
  if (result.ok) return 'Manifest is valid: no issues found.'
  const lines = result.issues.map((issue, index) => `${index + 1}. ${issue.path}: ${issue.message}`)
  return `${result.issues.length} issue${result.issues.length === 1 ? '' : 's'} found:\n${lines.join('\n')}`
}

function validateReport(args) {
  const dir = resolve(String(args?.dir ?? '').trim() || '.')
  const profile = args?.profile === 'marketplace' ? 'marketplace' : 'local'
  const result = validatePluginFolder(dir, { profile })
  return {
    dir,
    profile,
    ok: result.ok,
    issues: result.issues,
    summary: describeIssues(result),
  }
}

// ---------------------------------------------------------------------------
// plugin new (upstream parsePluginNewArgs + scaffoldPlugin)
// ---------------------------------------------------------------------------

function slugifyPluginName(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

function isValidPluginId(id) {
  return /^[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$/.test(id)
}

function readmeTemplate(options, targetDir) {
  const authorLine = options.author ? `\nAuthor: ${options.author}\n` : ''
  return `# ${options.name}

An OpenPets v5 SDK4 plugin (\`${options.id}\`).${authorLine}

## Develop

\`\`\`bash
# install types and the deterministic test harness
npm install
npm test

# validate your manifest and declared assets
openpets plugin validate .
\`\`\`

To run it live with hot reload in OpenPets:
1. Open **Control Center → Plugins → Build**.
2. Click **Load a plugin folder** and select \`${targetDir}\`.
3. Save changes in \`index.js\` or \`openpets.plugin.json\` to hot-reload automatically.
4. Right-click your pet to run your plugin's commands.

## Learn more

- SDK4 guide: https://openpets.dev/sdk
- Plugin platform: https://docs.openpets.dev/plugins
`
}

function normalizeNewArgs(args) {
  const rawName = String(args?.name ?? '').trim()
  if (!rawName) throw new Error('name is required.')
  if (rawName.length > 60 || /[\x00-\x1F\x7F]/.test(rawName)) throw new Error('Plugin name must be 1-60 printable characters.')
  const slug = slugifyPluginName(rawName)
  if (!slug) throw new Error('Plugin name must contain at least one letter or number.')
  const finalId = String(args?.id ?? `local.${slug}`).trim()
  if (!isValidPluginId(finalId)) throw new Error('Plugin id must be 3-64 lowercase chars (a-z, 0-9, dot, dash, underscore) starting and ending with a letter or digit.')
  const template = String(args?.template ?? 'blank').trim()
  if (!pluginTemplateNames.includes(template)) {
    throw new Error(`Unknown plugin template: ${template}. Templates: ${pluginTemplateNames.join(', ')}.`)
  }
  const author = String(args?.author ?? '').trim() || undefined
  return { name: rawName, id: finalId, dir: String(args?.dir ?? slug).trim() || slug, author, template }
}

function scaffoldPlugin(options) {
  const targetDir = resolve(options.dir)
  const manifestPath = join(targetDir, 'openpets.plugin.json')
  const entryPath = join(targetDir, 'index.js')
  if (existsSync(manifestPath) || existsSync(entryPath)) {
    throw new Error(`A plugin already exists at ${targetDir}. Choose another dir.`)
  }
  mkdirSync(targetDir, { recursive: true })
  const dirStats = lstatSync(targetDir)
  if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) throw new Error('Target plugin path must be a directory.')

  const template = pluginTemplates[options.template]
  const manifest = {
    $schema: 'https://openpets.dev/schemas/openpets.plugin.schema.json',
    manifestVersion: 3,
    id: options.id,
    name: options.name,
    version: '1.0.0',
    description: `${options.name} — ${template.description}`,
    runtime: 'javascript',
    entry: 'index.js',
    sdkVersion: '4.0.0',
    minOpenPetsVersion: '5.0.0',
    permissions: template.permissions,
    configSchema: template.configSchema,
  }
  const context = { id: options.id, name: options.name }
  const written = []
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
  written.push('openpets.plugin.json')
  writeFileSync(entryPath, template.entry(context), { encoding: 'utf8', flag: 'wx' })
  written.push('index.js')
  writeFileSync(join(targetDir, 'test.js'), template.test(context), { encoding: 'utf8', flag: 'wx' })
  written.push('test.js')
  if (template.locales) {
    const localesDir = join(targetDir, 'locales')
    mkdirSync(localesDir, { recursive: true })
    writeFileSync(join(localesDir, 'en.json'), `${JSON.stringify(template.locales(context), null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
    written.push('locales/en.json')
  }
  const packageJsonPath = join(targetDir, 'package.json')
  if (!existsSync(packageJsonPath)) {
    writeFileSync(
      packageJsonPath,
      `${JSON.stringify({ name: slugifyPluginName(options.name) || 'openpets-plugin', private: true, type: 'module', scripts: { test: 'node test.js' }, devDependencies: { '@open-pets/plugin-sdk': '^5.0.0' } }, null, 2)}\n`,
      { encoding: 'utf8' },
    )
    written.push('package.json')
  }
  const readmePath = join(targetDir, 'README.md')
  if (!existsSync(readmePath)) {
    writeFileSync(readmePath, readmeTemplate(options, targetDir), { encoding: 'utf8' })
    written.push('README.md')
  }
  const validation = validatePluginFolder(targetDir, { profile: 'local' })
  return { dir: targetDir, template: options.template, id: options.id, files: written, validation }
}

function scaffoldReport(args) {
  const options = normalizeNewArgs(args)
  const result = scaffoldPlugin(options)
  return {
    ...result,
    summary:
      `Created OpenPets plugin "${options.name}" (${options.id}) from the ${options.template} template\n` +
      `  ${result.dir}\n` +
      `Files: ${result.files.join(', ')}\n` +
      `Manifest check: ${result.validation.ok ? 'valid' : describeIssues(result.validation)}\n\n` +
      'Next steps:\n' +
      '  npm install / npm test inside the folder, then load it in OpenPets Control Center → Plugins → Build.',
  }
}

// ---------------------------------------------------------------------------
// Plugin entry
// ---------------------------------------------------------------------------

export const main = {
  apply(ctx) {
    registerSurfaces(ctx)
  },
}

export function registerSurfaces(ctx) {
  const skillBody = readFileSync(join(here, 'skills', 'openpets-plugin-author', 'SKILL.md'), 'utf8')

  ctx.skills.register({
    name: 'openpets-plugin-author',
    description:
      'Author, validate and scaffold OpenPets v5 SDK4 plugins: manifestVersion 3 fields, permission list, config schema, assets, panels, locales and the validate-then-load loop.',
    body: skillBody,
  })

  ctx.tools.register({
    name: 'openpets_plugin_validate',
    description:
      'Validate an OpenPets plugin folder against the author-time manifest rules from the OpenPets CLI: manifestVersion 1/2/3 fields, reverse-DNS id, semver, SDK protocol 4, permissions, network hosts, OAuth scopes, config schema types, assets, panels and locale keys. Read-only; reports every issue with its manifest path.',
    parameters: validateParameters,
    meta: readOnlyMeta,
    async execute(args) {
      try {
        const report = validateReport(args)
        return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }] }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { content: [{ type: 'text', text: `Validation failed: ${message}` }], isError: true }
      }
    },
  })

  ctx.tools.register({
    name: 'openpets_plugin_scaffold',
    description:
      'Scaffold an OpenPets v5 SDK4 plugin folder from a starter template (blank, reminder, ambient, ai-chat, tamagotchi, calendar): writes openpets.plugin.json, index.js, test.js, package.json, README.md and locales/en.json, then validates the generated manifest.',
    parameters: scaffoldParameters,
    meta: writeMeta,
    async execute(args) {
      try {
        const report = scaffoldReport(args)
        return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }] }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { content: [{ type: 'text', text: `Scaffold failed: ${message}` }], isError: true }
      }
    },
  })

  ctx.tools.register({
    name: 'openpets_plugin_pack',
    description:
      'Pack an OpenPets plugin folder into the deterministic marketplace ZIP: validates it with the marketplace profile, collects only the manifest, entry, declared assets and panels, locales and root LICENSE, then writes a fixed-timestamp ZIP and reports its SHA-256. Publishing (Studio token) is not included.',
    parameters: packParameters,
    meta: writeMeta,
    async execute(args) {
      try {
        const dir = resolve(String(args?.dir ?? '').trim() || '.')
        const out = args?.out ? resolve(String(args.out)) : undefined
        const result = packPluginFolder(dir, out ? { outPath: out } : {})
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { content: [{ type: 'text', text: `Pack failed: ${message}` }], isError: true }
      }
    },
  })
}

export default main

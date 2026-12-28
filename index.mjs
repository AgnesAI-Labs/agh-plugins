// AGH community plugin main - Wallpaper Engine "Composer Roof Mascots".
//
// Upstream this package is the host half of the composer roof mascot stage: four
// HTTP routes that a browser half consumes:
//
//   GET       <base>/composer-mascots-row-state  row survival signal
//   GET/PUT   <base>/composer-mascots/config     whitelisted persisted settings
//   GET       <base>/composer-mascots/manifest   catalog + atlas availability
//   GET/HEAD  <base>/composer-mascots/atlas      PNG atlas by harnessId + pack
//
// AGH has no route surface, so the same four pieces of host-side behaviour are
// exposed as AGH tools that keep the upstream invariants instead of a listener:
//
//   tool wallpaper_engine_mascot_state      row state + persisted configuration
//   tool wallpaper_engine_mascot_configure  whitelisted, atomic config update
//   tool wallpaper_engine_mascot_manifest   catalog with atlas availability
//   tool wallpaper_engine_mascot_atlas      one PNG atlas (metadata, or bytes)
//   skill wallpaper-engine-composer-mascots when and how to use them
//
// Invariants kept from the source:
//   * config writes go through the same whitelist (mode, size, clamped and
//     rounded position ratio, ^[a-z0-9-]{2,32}$ harness id) and land through a
//     same-directory temporary file plus rename;
//   * a corrupt config file reads back as the defaults instead of failing;
//   * an atlas request is answered only for an id that exists in catalog.json,
//     and every resolved path is re-checked to stay inside the assets tree;
//   * a missing atlas is reported as missing, never replaced by a placeholder.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  MASCOT_DEFAULT_CONFIG,
  MASCOT_CONFIG_FILENAME,
  MASCOT_MODES,
  MASCOT_SIZES,
  readMascotConfig,
  resolveMascotDataDir,
  updateMascotConfig,
} from './lib/mascot-config.mjs'
import { MAX_INLINE_BYTES, loadMascotCatalog, resolveMascotAtlas } from './lib/mascot-catalog.mjs'

export const name = 'wallpaper-engine-composer-mascots'
export const inject = ['tools', 'skills', 'slots']

const PLUGIN_NAME = 'agh-plugin-wallpaper-engine-composer-mascots'
const PLUGIN_VERSION = '1.5.6'
const PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url))

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const optional = (schema) => ({ ...schema, [Optional]: 'Optional' })
const string = (description, extra = {}) => ({ [Kind]: 'String', type: 'string', description, ...extra })
const boolean = (description) => ({ [Kind]: 'Boolean', type: 'boolean', description })
const number = (description, extra = {}) => ({ [Kind]: 'Number', type: 'number', description, ...extra })
const enumeration = (...values) => ({
  [Kind]: 'Union',
  anyOf: values.map((value) => ({ [Kind]: 'Literal', type: typeof value, const: value })),
})
const objectSchema = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties,
  ...(required.length === 0 ? {} : { required }),
})

// Local file reads only: the mascot stage never leaves this machine.
const READ_META = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }
// One small, merge-write JSON file in the plugin data directory.
const WRITE_META = { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false }

function ok(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] }
}

function fail(code, message, extra = {}) {
  return {
    content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code, message, ...extra } }, null, 2) }],
    isError: true,
  }
}

function messageOf(error) {
  return error && error.message ? String(error.message) : String(error)
}

function pickString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

function normalizeSettings(raw) {
  const config = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    assetsDir: pickString(config.assetsDir),
    dataDir: pickString(config.dataDir),
  }
}

function resolveAssetsDir(settings) {
  if (settings.assetsDir) return { dir: path.resolve(settings.assetsDir), source: 'config' }
  const fromEnv = pickString(process.env.WALLPAPER_ENGINE_MASCOTS_ASSETS_DIR)
  if (fromEnv) return { dir: path.resolve(fromEnv), source: 'env' }
  return { dir: path.join(PACKAGE_ROOT, 'client', 'assets'), source: 'package' }
}

const SKILL_NAME = 'wallpaper-engine-composer-mascots'

const SKILL_DESCRIPTION =
  'Use when reading or changing anything about the Wallpaper Engine composer roof mascots: the persisted mascot settings, the 12 persona catalog, or one atlas PNG of the pixel animation frames.'

const SKILL_FALLBACK_BODY = `# Wallpaper Engine: Composer Roof Mascots

Use this skill when the user asks about the roof mascots of the Wallpaper
Engine composer: which persona is active, how the stage is configured, what
animations exist in the atlas, or where the atlas image is.

## Tools

- \`wallpaper_engine_mascot_state\` - row survival signal plus the persisted
  configuration (with the file path and whether the file or the defaults are
  in effect).
- \`wallpaper_engine_mascot_configure\` - merge-write the configuration through
  the whitelist and return the stored result and any ignored keys.
- \`wallpaper_engine_mascot_manifest\` - the 12 persona catalog, the base and
  seasonal atlas specs, and per-persona atlas availability.
- \`wallpaper_engine_mascot_atlas\` - one atlas PNG: metadata by default, bytes
  as base64 with \`inline: true\`.

## Rules

- Only four modes and sizes exist: \`peek-first\` or \`full\`, 48, 64 or 80 px.
  The horizontal position is clamped to 0.04-0.84.
- A persona is addressed by its catalog \`harnessId\`; any other id is refused
  before a path is built. Never guess a file name.
- A missing atlas is reported as missing. Do not stand in a placeholder image.
- The rendered stage itself is a browser surface; these tools only carry the
  same host-side data the stage consumes.
`

function loadSkillBody() {
  try {
    const text = readFileSync(path.join(PACKAGE_ROOT, 'SKILL.md'), 'utf8')
    if (text.trim()) return text
  } catch {
    /* packaged without the markdown file: use the embedded copy */
  }
  return SKILL_FALLBACK_BODY
}

export function apply(ctx, config) {
  const settings = normalizeSettings(config)
  const assets = resolveAssetsDir(settings)
  const dataDir = resolveMascotDataDir({ dataDir: settings.dataDir })
  const configFile = path.join(dataDir.dir, MASCOT_CONFIG_FILENAME)
  const configDirSource = dataDir.source
  // The upstream row signal was the survival of a mounted route (404 once the
  // row was pruned). Here the row is this plugin instance, so the signal is
  // derived from what the stage is actually doing: the persisted `enabled`
  // flag and whether the atlas tree it needs is present.
  const rowStateFor = (currentConfig, assetsReady) => ({
    row: 'composer-mascots',
    enabled: currentConfig.enabled === true,
    mounted: true,
    stage: 'client-descriptor',
    assetsReady,
    signal: 'plugin-instance',
  })
  const routeNames = {
    rowState: '/composer-mascots-row-state',
    config: '/composer-mascots/config',
    manifest: '/composer-mascots/manifest',
    atlas: '/composer-mascots/atlas',
  }

  ctx.tools.register({
    name: 'wallpaper_engine_mascot_state',
    description:
      'Read the composer roof mascot state: the row signal (row id, whether the stage is enabled, and whether its atlas tree is present, derived from the loaded plugin rather than a fixed constant) plus the persisted configuration (enabled, mode, sizePx, positionXRatio, overrideHarnessId, seasonalInteractionEnabled), the configuration file path, and whether that file or the built-in defaults are in effect. A corrupt configuration file is reported as defaults with the parse error, never as a failure.',
    parameters: objectSchema({}),
    meta: READ_META,
    async execute(_args = {}, context) {
      try {
        if (context?.signal?.throwIfAborted) context.signal.throwIfAborted()
        const current = readMascotConfig(configFile)
        const catalog = loadMascotCatalog(assets.dir)
        const assetsReady = catalog.ok && catalog.mascots.some((row) => row.hasAtlas)
        return ok({
          ok: true,
          plugin: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          rowState: rowStateFor(current.config, assetsReady),
          config: current.config,
          configSource: current.source,
          configDirSource,
          configFile,
          configError: current.error,
          defaults: { ...MASCOT_DEFAULT_CONFIG },
          legacyRoutes: routeNames,
        })
      } catch (error) {
        return fail('MASCOT_STATE_FAILED', messageOf(error))
      }
    },
  })

  ctx.tools.register({
    name: 'wallpaper_engine_mascot_configure',
    description:
      'Update the composer roof mascot configuration. Every field is optional and merged onto the stored configuration; values outside the whitelist are ignored and listed in `ignored` instead of being stored. Set reset=true to store the defaults. The file is written atomically with a same-directory temporary file and rename. Returns the stored configuration and the previous one.',
    parameters: objectSchema({
      enabled: optional(boolean('Show the roof mascot stage.')),
      mode: optional(enumeration(...MASCOT_MODES)),
      sizePx: optional(enumeration(...MASCOT_SIZES)),
      positionXRatio: optional(
        number('Horizontal stage position as a ratio of the composer width; clamped to 0.04-0.84.', {
          minimum: 0,
          maximum: 1,
        }),
      ),
      overrideHarnessId: optional(
        string('Force one catalog persona by harnessId; an empty string clears the override.', {
          maxLength: 32,
          pattern: '^([a-z0-9-]{2,32})?$',
        }),
      ),
      seasonalInteractionEnabled: optional(boolean('Let the mascot interact with the seasonal scene props.')),
      reset: optional(boolean('Store the built-in defaults instead of merging a patch.')),
    }),
    meta: WRITE_META,
    async execute(args = {}, context) {
      try {
        if (context?.signal?.throwIfAborted) context.signal.throwIfAborted()
        const { reset, ...patch } = args && typeof args === 'object' ? args : {}
        const result = updateMascotConfig(configFile, patch, { reset: reset === true })
        return ok({
          ok: true,
          plugin: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          config: result.config,
          previous: result.previous,
          ignored: result.ignored,
          configFile: result.path,
          reset: reset === true,
        })
      } catch (error) {
        return fail('MASCOT_CONFIGURE_FAILED', messageOf(error), { configFile })
      }
    },
  })

  ctx.tools.register({
    name: 'wallpaper_engine_mascot_manifest',
    description:
      'Read the composer roof mascot catalog: schema version, default persona, the base atlas spec (6x9 rows by state) and the seasonal atlas spec (6x17 rows by activity), and all 12 persona entries with harnessId, display name, accent colour, atlas file name and whether the base and seasonal PNG files are actually installed.',
    parameters: objectSchema({}),
    meta: READ_META,
    async execute(_args = {}, context) {
      try {
        if (context?.signal?.throwIfAborted) context.signal.throwIfAborted()
        const catalog = loadMascotCatalog(assets.dir)
        if (!catalog.ok) {
          return fail(catalog.code, catalog.message, { assetsDir: assets.dir, assetsDirSource: assets.source })
        }
        return ok({
          ok: true,
          plugin: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          assetsDir: assets.dir,
          assetsDirSource: assets.source,
          manifest: catalog.manifest,
          installed: {
            base: catalog.mascots.filter((row) => row.hasAtlas).length,
            seasonal: catalog.mascots.filter((row) => row.hasSeasonalAtlas).length,
            total: catalog.mascots.length,
          },
        })
      } catch (error) {
        return fail('MASCOT_MANIFEST_FAILED', messageOf(error), { assetsDir: assets.dir })
      }
    },
  })

  ctx.tools.register({
    name: 'wallpaper_engine_mascot_atlas',
    description:
      'Return one composer roof mascot atlas PNG: absolute path, size, modification time and the frame spec it must be drawn with. `pack` selects the 6x9 base sheet or the 6x17 seasonal sheet. With inline=true the bytes are returned as base64 (images above 4 MiB are refused). A harnessId that is not in the catalog is refused before any path is built, so arbitrary file names cannot be read.',
    parameters: objectSchema(
      {
        harnessId: string('Catalog persona id, for example "claude" or "deepseek".', {
          maxLength: 32,
          pattern: '^[a-z0-9-]{2,32}$',
        }),
        pack: optional(enumeration('base', 'seasonal')),
        inline: optional(boolean('Also return the PNG bytes as base64 (maximum 4 MiB).')),
      },
      ['harnessId'],
    ),
    meta: READ_META,
    async execute(args = {}, context) {
      try {
        if (context?.signal?.throwIfAborted) context.signal.throwIfAborted()
        const resolved = resolveMascotAtlas(assets.dir, args.harnessId, args.pack || 'base')
        if (!resolved.ok) {
          return fail(resolved.code, resolved.message, {
            ...(resolved.allowed ? { allowed: resolved.allowed } : {}),
            ...(resolved.harnessId ? { harnessId: resolved.harnessId, pack: resolved.pack } : {}),
            assetsDir: assets.dir,
          })
        }
        const meta = {
          ok: true,
          plugin: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          harnessId: resolved.harnessId,
          pack: resolved.pack,
          path: resolved.path,
          relativePath: resolved.relativePath,
          bytes: resolved.bytes,
          modifiedAt: resolved.modifiedAt,
          mimeType: 'image/png',
          frameSpec: resolved.spec,
          displayName: resolved.entry.displayName || null,
          accentColor: resolved.entry.accentColor || null,
          assetsDir: assets.dir,
        }
        if (args.inline !== true) return ok(meta)
        if (resolved.bytes > MAX_INLINE_BYTES) {
          return fail('TOO_LARGE', `atlas is ${resolved.bytes} bytes; inline output is limited to ${MAX_INLINE_BYTES} bytes`, meta)
        }
        const bytes = readFileSync(resolved.path)
        return ok({ ...meta, inline: { encoding: 'base64', data: bytes.toString('base64') } })
      } catch (error) {
        return fail('MASCOT_ATLAS_FAILED', messageOf(error), { assetsDir: assets.dir })
      }
    },
  })

  ctx.skills.register({
    name: SKILL_NAME,
    description: SKILL_DESCRIPTION,
    body: loadSkillBody(),
  })
}

export const main = { name, inject, apply }

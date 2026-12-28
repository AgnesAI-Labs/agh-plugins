// AGH community plugin main - Wallpaper Engine "About & Update Notice".
//
// Upstream this package is the host half of the About tab of a desktop shell:
// two HTTP routes, `GET <base>/star-count` and `GET/HEAD <base>/about-qr/<name>`.
// AGH has no HTTP route surface, so the same two pieces of behaviour are exposed
// as AGH tools that keep the original invariants instead of a web server:
//
//   tool wallpaper_engine_about        About-tab payload (star count + image inventory)
//   tool wallpaper_engine_about_asset  whitelisted About image metadata / bytes
//   skill wallpaper-engine-about-notice  when and how to use the two tools
//
// Invariants kept from the source:
//   * star count is read-only, cached in memory for 10 minutes, mirrored to an
//     atomic on-disk cache, and a failed fetch falls back to the last known
//     value with `stale: true` instead of surfacing an error to the user;
//   * concurrent star reads collapse into one outbound request, authenticated
//     with nothing (no token, no credentials);
//   * About images are addressed by a fixed whitelist only - a name that is not
//     in the table never becomes a path;
//   * the About payload never fails because the network is down.
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ABOUT_ASSET_NAMES, aboutInventory, mimeTypeOf, resolveAboutAsset, statAboutAsset } from './lib/about-assets.mjs'
import { repoSlugFromPackage } from './lib/repo-slug.mjs'
import { STAR_FETCH_TIMEOUT_MS, STAR_TTL_MS, StarCountCache } from './lib/star-cache.mjs'

export const name = 'wallpaper-engine-about-notice'
export const inject = ['tools', 'skills']

const PLUGIN_NAME = 'agh-plugin-wallpaper-engine-about-notice'
const PLUGIN_VERSION = '1.5.6'

const MAX_INLINE_BYTES = 4 * 1024 * 1024
const REPO_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/

const PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url))

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const optional = (schema) => ({ ...schema, [Optional]: 'Optional' })
const boolean = (description) => ({ [Kind]: 'Boolean', type: 'boolean', description })
const string = (description, extra = {}) => ({ [Kind]: 'String', type: 'string', description, ...extra })
const enumeration = (...values) => ({
  [Kind]: 'Union',
  anyOf: values.map((value) => ({ [Kind]: 'Literal', type: 'string', const: value })),
})
const objectSchema = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties,
  ...(required.length === 0 ? {} : { required }),
})

// The About payload reads a public API, so results come from an external system.
const ABOUT_META = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true }
// Asset reads are local file reads only.
const ASSET_META = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }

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

function pickPositive(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function normalizeSettings(raw) {
  const config = raw && typeof raw === 'object' ? raw : {}
  return {
    aboutDir: pickString(config.aboutDir),
    cacheDir: pickString(config.cacheDir),
    repo: pickString(config.repo),
    ttlMs: Number.isFinite(config.ttlMs) && config.ttlMs >= 0 ? config.ttlMs : STAR_TTL_MS,
    timeoutMs: pickPositive(config.timeoutMs, STAR_FETCH_TIMEOUT_MS),
  }
}

function resolveAboutDir(settings) {
  if (settings.aboutDir) return { dir: path.resolve(settings.aboutDir), source: 'config' }
  const fromEnv = pickString(process.env.WALLPAPER_ENGINE_ABOUT_DIR)
  if (fromEnv) return { dir: path.resolve(fromEnv), source: 'env' }
  return { dir: path.join(PACKAGE_ROOT, 'assets', 'about'), source: 'package' }
}

function resolveCacheDir(settings) {
  if (settings.cacheDir) return path.resolve(settings.cacheDir)
  const fromEnv = pickString(process.env.WALLPAPER_ENGINE_CACHE_DIR)
  if (fromEnv) return path.resolve(fromEnv)
  const aghHome = pickString(process.env.AGH_HOME)
  if (aghHome) return path.join(path.resolve(aghHome), 'cache', 'wallpaper-engine-about-notice')
  return path.join(os.tmpdir(), 'agh-wallpaper-engine-about-notice')
}

const SKILL_NAME = 'wallpaper-engine-about-notice'

const SKILL_DESCRIPTION =
  'Use when reporting or refreshing anything the Wallpaper Engine About tab shows: repository star count, the two contact QR images, or the update-notice image.'

const SKILL_FALLBACK_BODY = `# Wallpaper Engine: About & Update Notice

Use this skill when the user asks what the About tab shows, wants the current
repository star count, or needs one of the contact/update images.

## Tools

- \`wallpaper_engine_about\` - the About payload: star count block plus the image
  inventory for the configured About directory. Never fails because the network
  is down.
- \`wallpaper_engine_about_asset\` - one whitelisted image: absolute path, size,
  modification time, and (with \`inline: true\`) its bytes as base64.

## Rules

- Report the star count with its freshness: \`stale: true\` means the last known
  value, not the current one; \`ok: false\` means no value at all.
- Only three names exist: \`qq-group.png\`, \`douyin-group.png\`,
  \`update-notice.jpg\`. Do not invent other names, and do not read arbitrary
  files for this feature.
- A missing image is reported as missing; never stand in a placeholder image.
- Starring the repository is a user action in the browser: this plugin is
  read-only and stores no credentials.
`

function loadSkillBody() {
  try {
    const text = readFileSync(path.join(PACKAGE_ROOT, 'SKILL.md'), 'utf8')
    if (text.trim()) return text
  } catch {
    /* packaged without the markdown file: fall back to the embedded copy */
  }
  return SKILL_FALLBACK_BODY
}

export function apply(ctx, config) {
  const settings = normalizeSettings(config)
  const about = resolveAboutDir(settings)
  const repoSlug = settings.repo || pickString(process.env.WALLPAPER_ENGINE_REPO) || repoSlugFromPackage(PACKAGE_ROOT)

  const stars = new StarCountCache({
    cacheFile: path.join(resolveCacheDir(settings), 'star-count.json'),
    ttlMs: settings.ttlMs,
    timeoutMs: settings.timeoutMs,
    log: (message) => {
      try {
        ctx.logger?.warn?.(message)
      } catch {
        /* logging must never break a tool call */
      }
    },
  })

  const aboutParameters = objectSchema(
    {
      repository: optional(
        string(
          'Repository whose star count should be read, as "owner/name". Defaults to the repository this plugin was installed from.',
          { maxLength: 140, pattern: '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$' },
        ),
      ),
      refresh: optional(boolean('Bypass the 10 minute cache and read the star count again.')),
    },
    [],
  )

  ctx.tools.register({
    name: 'wallpaper_engine_about',
    description:
      'Read the Wallpaper Engine About tab payload: the GitHub star count of the repository this plugin was installed from (read-only and unauthenticated, cached for 10 minutes, last known value kept when the network fails) and the inventory of the About images (two contact QR codes and the update-notice image). Never returns an error because the network is unreachable: the star block reports ok=false or stale=true instead. Use wallpaper_engine_about_asset to obtain image bytes.',
    parameters: aboutParameters,
    meta: ABOUT_META,
    async execute(args = {}, context) {
      try {
        if (context?.signal?.throwIfAborted) context.signal.throwIfAborted()
        const override = pickString(args.repository)
        if (override && !REPO_SLUG_RE.test(override)) {
          return fail('INVALID_REPOSITORY', 'repository must look like "owner/name"', { repository: override })
        }
        const repository = override || repoSlug || null
        const starBlock = await stars.read(repository, { refresh: args.refresh === true })
        if (context?.signal?.throwIfAborted) context.signal.throwIfAborted()
        return ok({
          ok: true,
          plugin: { name: PLUGIN_NAME, version: PLUGIN_VERSION, aboutDir: about.dir, aboutDirSource: about.source },
          repository,
          stars: starBlock,
          assets: aboutInventory(about.dir),
        })
      } catch (error) {
        return fail('ABOUT_READ_FAILED', messageOf(error))
      }
    },
  })

  ctx.tools.register({
    name: 'wallpaper_engine_about_asset',
    description:
      'Return one whitelisted About image (contact QR code or update-notice image) from the configured About directory: absolute path, size and modification time, plus its bytes as base64 when inline=true (images above 4 MiB are refused inline). Any other name is rejected before the filesystem is touched, and a missing image is reported as missing rather than replaced by a placeholder.',
    parameters: objectSchema(
      {
        name: enumeration(...ABOUT_ASSET_NAMES),
        inline: optional(boolean('Also return the image bytes as base64 (maximum 4 MiB).')),
      },
      ['name'],
    ),
    meta: ASSET_META,
    async execute(args = {}, context) {
      try {
        if (context?.signal?.throwIfAborted) context.signal.throwIfAborted()
        const resolved = resolveAboutAsset(args.name, about.dir)
        if (!resolved.ok) {
          return fail(resolved.code, resolved.message, { allowed: ABOUT_ASSET_NAMES.slice(), aboutDir: about.dir })
        }
        const stat = statAboutAsset(resolved)
        if (!stat) {
          return fail('NOT_FOUND', `About image "${resolved.name}" is not installed in the About directory`, {
            name: resolved.name,
            originalUrl: `/about-qr/${resolved.name}`,
            aboutDir: about.dir,
            allowed: ABOUT_ASSET_NAMES.slice(),
          })
        }
        const meta = {
          name: resolved.name,
          path: resolved.path,
          mimeType: mimeTypeOf(resolved.name),
          bytes: stat.bytes,
          modifiedAt: stat.modifiedAt,
          aboutDir: about.dir,
        }
        if (args.inline !== true) return ok({ ok: true, ...meta })
        if (stat.bytes > MAX_INLINE_BYTES) {
          return fail('TOO_LARGE', `image is ${stat.bytes} bytes; inline output is limited to ${MAX_INLINE_BYTES} bytes`, meta)
        }
        const bytes = readFileSync(resolved.path)
        return ok({ ok: true, ...meta, inline: { encoding: 'base64', data: bytes.toString('base64') } })
      } catch (error) {
        return fail('ASSET_READ_FAILED', messageOf(error))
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

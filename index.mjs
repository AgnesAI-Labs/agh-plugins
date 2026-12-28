// AGH community plugin main - Wallpaper Engine "Mascot & Avatar".
//
// Upstream this package is the host half of two image families served over the
// desktop shell's web server:
//
//   <base>/mascot                      POST raw image / GET / HEAD / DELETE
//   <base>/avatar/<side>               same four verbs, side in {user, ai}
//   <base>/avatar-model[?key=...]      POST per model, GET/HEAD by file name,
//   <base>/avatar-model/claim?name=... POST reuse claim
//   <base>/avatar-model/gc             POST orphan sweep
//
// AGH has no HTTP route surface, so the routes become file-backed tools that
// keep the upstream rules instead of a web server:
//
//   wallpaper_engine_mascot_info        the one mascot image, metadata and bytes
//   wallpaper_engine_mascot_set         import (raw bytes / file) or clear it
//   wallpaper_engine_avatar_info        the two session avatars
//   wallpaper_engine_avatar_set         import or clear one side
//   wallpaper_engine_avatar_model_info  per-model avatar by name or key
//   wallpaper_engine_avatar_model_set   import, claim, unbind or gc
//
// Invariants carried over verbatim:
//   * one mascot only, exactly two avatar sides, per-model names behind a
//     whitelist regular expression - a bad name never becomes a path;
//   * MIME whitelist (jpeg / png / webp) and an 8 MiB per image cap, empty body
//     refused instead of publishing a zero byte image;
//   * same-directory temp file + rename, so a half written image can never be
//     read as the current one;
//   * "write new, then remove siblings": a failed write leaves the old image in
//     place, a successful one leaves exactly one file per family;
//   * publishes are serialized per family, and GC reads the saved reference set
//     instead of counting references, with a protection window for fresh files.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  AVATAR_EXT,
  AVATAR_MAX_BYTES,
  AVATAR_SIDES,
  MASCOT_EXT,
  MASCOT_MAX_BYTES,
  MODEL_AVATAR_FILE_RE,
  MODEL_AVATAR_KEY_RE,
  atomicWriteFileP,
  claimModelAvatar,
  clearModelRef,
  digestOf,
  ensureDir,
  extensionOf,
  findCurrent,
  mediaDirs,
  mimeForExt,
  modelAvatarPath,
  pickString,
  removeFamilyExcept,
  readModelRefs,
  removeFile,
  resolveExt,
  setModelRef,
  sniffExt,
  stamp,
  sweepModelAvatars,
  withAssetFamilyLock,
} from './lib/media-store.mjs'

export const name = 'wallpaper-engine-mascot-avatar'
export const inject = ['tools', 'skills']

const PLUGIN_NAME = 'agh-plugin-wallpaper-engine-mascot-avatar'
const PLUGIN_VERSION = '1.5.6'
const SKILL_NAME = 'wallpaper-engine-mascot-avatar'
const SKILL_DESCRIPTION =
  'Manage the Wallpaper Engine mascot image, the two session avatars and per-model assistant avatars: import, inspect, claim and sweep the stored image files.'
const PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url))
const MAX_INLINE_BYTES = 8 * 1024 * 1024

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

const READ_META = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }
const WRITE_META = { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: false }

const imageSourceProperties = {
  path: optional(string('Absolute or working-directory relative path of the image to import.')),
  base64: optional(string('Image bytes, base64 encoded (use instead of path).')),
  mimeType: optional(string('Declared MIME type: image/jpeg, image/png or image/webp. Inferred from the file extension when omitted.')),
}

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

/** Read the image a caller pointed at, enforcing the whitelist and the byte cap. */
function readImageInput(args, maxBytes) {
  const sourcePath = pickString(args.path)
  const encoded = pickString(args.base64)
  if (sourcePath && encoded) return { ok: false, code: 'AMBIGUOUS_INPUT', message: 'pass either path or base64, not both' }
  if (!sourcePath && !encoded) return { ok: false, code: 'MISSING_INPUT', message: 'pass path or base64 with the image bytes' }
  let bytes
  let declaredName = sourcePath
  if (encoded) {
    try {
      bytes = Buffer.from(encoded, 'base64')
    } catch (error) {
      return { ok: false, code: 'BAD_BASE64', message: messageOf(error) }
    }
  } else {
    const resolved = path.resolve(sourcePath)
    let stat
    try {
      stat = statSync(resolved)
    } catch {
      return { ok: false, code: 'SOURCE_MISSING', message: `no readable file at ${resolved}` }
    }
    if (!stat.isFile()) return { ok: false, code: 'SOURCE_NOT_FILE', message: `${resolved} is not a regular file` }
    if (stat.size > maxBytes) {
      return { ok: false, code: 'TOO_LARGE', message: `image is ${stat.size} bytes; the cap is ${maxBytes} bytes` }
    }
    bytes = readFileSync(resolved)
  }
  if (!bytes.length) return { ok: false, code: 'EMPTY_BODY', message: 'a zero byte image is refused' }
  if (bytes.length > maxBytes) {
    return { ok: false, code: 'TOO_LARGE', message: `image is ${bytes.length} bytes; the cap is ${maxBytes} bytes` }
  }
  // A declared MIME type is the whitelist gate: an unsupported one is refused
  // outright and never re-guessed from magic bytes. Sniffing only covers an
  // import that declared nothing and whose name carried no usable extension.
  const resolved = resolveExt(args.mimeType, declaredName)
  const ext = resolved.declared ? resolved.ext : (resolved.ext || sniffExt(bytes))
  if (!ext) {
    return {
      ok: false,
      code: 'UNSUPPORTED_TYPE',
      message: 'unsupported format: only image/jpeg, image/png and image/webp are accepted',
      allowed: Object.keys(MASCOT_EXT),
      ...(resolved.declared ? { declaredMimeType: String(args.mimeType).split(';')[0].trim().toLowerCase() } : {}),
    }
  }
  return { ok: true, bytes, ext, mimeType: mimeForExt(ext), bytesLength: bytes.length, sha256: digestOf(bytes) }
}

function describeCurrent(found, inline) {
  if (!found) return null
  const base = {
    name: found.name,
    path: found.path,
    bytes: found.stat.size,
    mimeType: mimeForExt(extensionOf(found.name)),
    modifiedAt: new Date(found.stat.mtimeMs).toISOString(),
  }
  if (inline !== true) return base
  if (found.stat.size > MAX_INLINE_BYTES) return { ...base, inline: { skipped: true, reason: 'larger than the inline cap' } }
  return { ...base, inline: { encoding: 'base64', data: readFileSync(found.path).toString('base64') } }
}

function normalizeSettings(config) {
  const raw = config && typeof config === 'object' ? config : {}
  return { dataDir: pickString(raw.dataDir) }
}

function publicDirs(dirs) {
  return { root: dirs.root, rootSource: dirs.source, mascotDir: dirs.mascotDir, avatarDir: dirs.avatarDir }
}

/**
 * Import one image into a family: the new file is published atomically first,
 * then its siblings are removed while holding the family lock. A failed write
 * removes only its own half-written name, so the previous image survives.
 */
async function publishImage({ dir, prefix, ext, bytes }) {
  ensureDir(dir)
  const name = prefix + stamp() + '.' + ext
  return withAssetFamilyLock(dir, prefix, async () => {
    try {
      await atomicWriteFileP(dir, name, bytes)
    } catch (error) {
      removeFile(dir, name)
      throw error
    }
    const removed = removeFamilyExcept(dir, prefix, name)
    return { name, removed }
  })
}

/** Side whitelist: `../` and separators are not in the table, so traversal is impossible. */
function normalizeSide(value) {
  const side = pickString(value).toLowerCase()
  if (!side) return null
  return AVATAR_SIDES.includes(side) ? side : false
}

export function apply(ctx, config) {
  const settings = normalizeSettings(config)
  const dirs = mediaDirs(settings)

  const log = (message) => {
    try {
      ctx.logger?.warn?.(message)
    } catch {
      /* logging must never break a tool call */
    }
  }

  const inlineProperty = optional(boolean('Also return the image bytes as base64 (maximum 8 MiB).'))

  ctx.tools.register({
    name: 'wallpaper_engine_mascot_info',
    description:
      'Inspect the single custom mascot image used by the Wallpaper Engine shell: absolute path, size, MIME type and modification time for the current file, or null when no image has been imported. With inline=true the bytes are returned as base64 so the caller can display or copy them. Read-only: it never writes, never invents a placeholder and never picks a random file from the directory.',
    parameters: objectSchema({ inline: inlineProperty }, []),
    meta: READ_META,
    async execute(args = {}, context) {
      try {
        if (context?.signal?.throwIfAborted) context.signal.throwIfAborted()
        const current = findCurrent(dirs.mascotDir, 'mascot-')
        return ok({
          ok: true,
          plugin: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          media: publicDirs(dirs),
          maxBytes: MASCOT_MAX_BYTES,
          allowedMimeTypes: Object.keys(MASCOT_EXT),
          mascot: describeCurrent(current, args.inline),
        })
      } catch (error) {
        return fail('MASCOT_READ_FAILED', messageOf(error))
      }
    },
  })

  ctx.tools.register({
    name: 'wallpaper_engine_mascot_set',
    description:
      'Import or clear the single custom mascot image. action=import stores the image given by path or base64 atomically (MIME whitelist image/jpeg|png|webp, 8 MiB cap, empty bytes refused) and then removes the previous mascot and any stale temporary file, so exactly one image remains; a failed import keeps the old image. action=clear deletes the current mascot. The stored name is returned so the caller can reference the exact file.',
    parameters: objectSchema(
      {
        action: enumeration('import', 'clear'),
        ...imageSourceProperties,
      },
      ['action'],
    ),
    meta: WRITE_META,
    async execute(args = {}, context) {
      try {
        if (context?.signal?.throwIfAborted) context.signal.throwIfAborted()
        if (args.action === 'clear') {
          return await withAssetFamilyLock(dirs.mascotDir, 'mascot-', async () => {
            const current = findCurrent(dirs.mascotDir, 'mascot-')
            const removed = current ? removeFile(dirs.mascotDir, current.name) : false
            const stale = removeFamilyExcept(dirs.mascotDir, 'mascot-', '')
            return ok({ ok: true, action: 'clear', removed, removedName: current ? current.name : null, staleRemoved: stale })
          })
        }
        if (args.action !== 'import') return fail('BAD_ACTION', 'action must be import or clear', { action: args.action })
        const image = readImageInput(args, MASCOT_MAX_BYTES)
        if (!image.ok) return fail(image.code, image.message, { allowedMimeTypes: Object.keys(MASCOT_EXT), maxBytes: MASCOT_MAX_BYTES })
        const published = await publishImage({ dir: dirs.mascotDir, prefix: 'mascot-', ext: image.ext, bytes: image.bytes })
        return ok({
          ok: true,
          action: 'import',
          name: published.name,
          path: dirs.mascotDir + path.sep + published.name,
          bytes: image.bytesLength,
          mimeType: image.mimeType,
          sha256: image.sha256,
          replaced: published.removed,
          mascotDir: dirs.mascotDir,
        })
      } catch (error) {
        return fail('MASCOT_WRITE_FAILED', messageOf(error))
      }
    },
  })

  ctx.tools.register({
    name: 'wallpaper_engine_avatar_info',
    description:
      'Inspect the two session avatar images (side=user and side=ai). Without side both are listed; with side only that one is returned. Each entry carries the absolute path, size, MIME type and modification time, or null when that side has no image. inline=true also returns the bytes as base64. A side outside {user, ai} is rejected before the filesystem is touched.',
    parameters: objectSchema(
      {
        side: optional(enumeration('user', 'ai')),
        inline: inlineProperty,
      },
      [],
    ),
    meta: READ_META,
    async execute(args = {}, context) {
      try {
        if (context?.signal?.throwIfAborted) context.signal.throwIfAborted()
        const sides = args.side === undefined ? AVATAR_SIDES.slice() : [args.side]
        for (const side of sides) {
          if (!AVATAR_SIDES.includes(side)) return fail('BAD_SIDE', 'side must be user or ai', { allowed: AVATAR_SIDES.slice() })
        }
        const avatars = {}
        for (const side of sides) avatars[side] = describeCurrent(findCurrent(dirs.avatarDir, side + '-'), args.inline)
        return ok({
          ok: true,
          plugin: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          media: publicDirs(dirs),
          maxBytes: AVATAR_MAX_BYTES,
          allowedMimeTypes: Object.keys(AVATAR_EXT),
          sides: AVATAR_SIDES.slice(),
          avatars,
        })
      } catch (error) {
        return fail('AVATAR_READ_FAILED', messageOf(error))
      }
    },
  })

  ctx.tools.register({
    name: 'wallpaper_engine_avatar_set',
    description:
      'Import or clear one session avatar. side is the whitelisted value user or ai. action=import publishes the image given by path or base64 (MIME whitelist image/jpeg|png|webp, 8 MiB cap, empty bytes refused) atomically and then removes the older files of the same side, so each side keeps exactly one image; a failed write leaves the previous one untouched. action=clear deletes that side only. Publishes of different sides do not block each other.',
    parameters: objectSchema(
      {
        side: enumeration('user', 'ai'),
        action: enumeration('import', 'clear'),
        ...imageSourceProperties,
      },
      ['side', 'action'],
    ),
    meta: WRITE_META,
    async execute(args = {}, context) {
      try {
        if (context?.signal?.throwIfAborted) context.signal.throwIfAborted()
        const side = normalizeSide(args.side)
        if (!side) return fail('BAD_SIDE', 'side must be user or ai', { allowed: AVATAR_SIDES.slice() })
        if (args.action === 'clear') {
          return await withAssetFamilyLock(dirs.avatarDir, side + '-', async () => {
            const current = findCurrent(dirs.avatarDir, side + '-')
            const removed = current ? removeFile(dirs.avatarDir, current.name) : false
            const stale = removeFamilyExcept(dirs.avatarDir, side + '-', '')
            return ok({ ok: true, action: 'clear', side, removed, removedName: current ? current.name : null, staleRemoved: stale })
          })
        }
        if (args.action !== 'import') return fail('BAD_ACTION', 'action must be import or clear', { action: args.action })
        const image = readImageInput(args, AVATAR_MAX_BYTES)
        if (!image.ok) return fail(image.code, image.message, { allowedMimeTypes: Object.keys(AVATAR_EXT), maxBytes: AVATAR_MAX_BYTES })
        const published = await publishImage({ dir: dirs.avatarDir, prefix: side + '-', ext: image.ext, bytes: image.bytes })
        return ok({
          ok: true,
          action: 'import',
          side,
          name: published.name,
          path: dirs.avatarDir + path.sep + published.name,
          bytes: image.bytesLength,
          mimeType: image.mimeType,
          sha256: image.sha256,
          replaced: published.removed,
          avatarDir: dirs.avatarDir,
        })
      } catch (error) {
        return fail('AVATAR_WRITE_FAILED', messageOf(error))
      }
    },
  })

  ctx.tools.register({
    name: 'wallpaper_engine_avatar_model_info',
    description:
      'Inspect per-model assistant avatars stored in the avatar directory. With name, return that file only (the name must match the published model-<stamp>.<ext> shape; anything else is refused before a path is built). With key, return the file the saved table currently maps that "<provider>/<model>" key to. Without either, list the saved key table and every model file on disk. inline=true adds the bytes as base64.',
    parameters: objectSchema(
      {
        name: optional(string('Published file name, shaped model-<stamp>.<jpg|png|webp>.')),
        key: optional(string('Model key shaped <provider>/<model>.')),
        inline: inlineProperty,
      },
      [],
    ),
    meta: READ_META,
    async execute(args = {}, context) {
      try {
        if (context?.signal?.throwIfAborted) context.signal.throwIfAborted()
        const table = readModelRefs(dirs.refsFile)
        const refs = table.state === 'corrupt' ? null : table.keys
        const name = pickString(args.name)
        const key = pickString(args.key)
        if (name && key) return fail('AMBIGUOUS_INPUT', 'pass name or key, not both')
        if (name) {
          if (!MODEL_AVATAR_FILE_RE.test(name)) {
            return fail('BAD_NAME', 'name must match model-<stamp>.<jpg|png|webp>', { name })
          }
          const full = modelAvatarPath(dirs.avatarDir, name)
          if (!full) return fail('BAD_NAME', 'name is outside the avatar directory', { name })
          let stat
          try {
            stat = statSync(full)
          } catch {
            return fail('NOT_FOUND', `no model avatar named ${name}`, { name, avatarDir: dirs.avatarDir })
          }
          const entry = describeCurrent({ name, path: full, stat }, args.inline)
          return ok({ ok: true, media: publicDirs(dirs), model: entry, key: keyForRef(refs, name) })
        }
        if (key) {
          if (!MODEL_AVATAR_KEY_RE.test(key)) return fail('BAD_KEY', 'key must be shaped <provider>/<model>', { key })
          if (table.state === 'corrupt') {
            return fail('CANNOT_READ_REFERENCES', 'the saved avatar key table is unreadable', { key, refsFile: dirs.refsFile })
          }
          const mapped = refs && refs[key] ? refs[key] : null
          if (!mapped) return fail('NOT_FOUND', `no avatar is bound to key ${key}`, { key, avatarDir: dirs.avatarDir })
          const full = modelAvatarPath(dirs.avatarDir, mapped)
          let stat
          try {
            stat = full ? statSync(full) : null
          } catch {
            stat = null
          }
          if (!stat) return fail('DANGLING_REFERENCE', `key ${key} points at missing file ${mapped}`, { key, name: mapped })
          const entry = describeCurrent({ name: mapped, path: full, stat }, args.inline)
          return ok({ ok: true, media: publicDirs(dirs), key, model: entry })
        }
        const files = []
        try {
          for (const entry of avatarsOnDisk(dirs.avatarDir)) files.push(describeCurrent(entry, args.inline))
        } catch (error) {
          return fail('AVATAR_READ_FAILED', messageOf(error))
        }
        return ok({
          ok: true,
          plugin: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
          media: publicDirs(dirs),
          referencesReadable: table.state === 'ok',
          referencesState: table.state,
          references: refs || {},
          files,
        })
      } catch (error) {
        return fail('AVATAR_READ_FAILED', messageOf(error))
      }
    },
  })

  ctx.tools.register({
    name: 'wallpaper_engine_avatar_model_set',
    description:
      'Change the per-model avatar store. action=import publishes an image for a "<provider>/<model>" key (MIME whitelist image/jpeg|png|webp, 8 MiB cap, empty bytes refused) atomically and records the key to file mapping; unpublished files are never overwritten. action=claim refreshes the GC protection window of an existing file before a saved table starts reusing it, and refuses a name that is not on disk. action=unbind removes one key from the table without touching files. action=gc deletes model files that the saved table no longer references, keeping files younger than five minutes because their reference may not be saved yet; the sweep is idempotent.',
    parameters: objectSchema(
      {
        action: enumeration('import', 'claim', 'unbind', 'gc'),
        key: optional(string('Model key shaped <provider>/<model> (import, unbind).')),
        name: optional(string('Published file name shaped model-<stamp>.<jpg|png|webp> (claim).')),
        ...imageSourceProperties,
      },
      ['action'],
    ),
    meta: WRITE_META,
    async execute(args = {}, context) {
      try {
        if (context?.signal?.throwIfAborted) context.signal.throwIfAborted()
        const action = args.action
        if (action === 'gc') {
          const outcome = sweepModelAvatars({ avatarDir: dirs.avatarDir, refsFile: dirs.refsFile })
          if (outcome.skipped) {
            // Missing and corrupt tables both mean "no trustworthy reference set";
            // deleting on either would remove images a saved table still names.
            return fail('CANNOT_READ_REFERENCES', 'the saved avatar key table is missing or unreadable; the sweep is skipped rather than guessing what to delete', {
              refsFile: dirs.refsFile,
              reason: outcome.reason,
              removed: [],
              kept: [],
            })
          }
          return ok({ ok: true, action: 'gc', removed: outcome.removed, kept: outcome.kept, avatarDir: dirs.avatarDir })
        }
        if (action === 'claim') {
          const name = pickString(args.name)
          if (!MODEL_AVATAR_FILE_RE.test(name)) return fail('BAD_NAME', 'name must match model-<stamp>.<jpg|png|webp>', { name })
          const claim = claimModelAvatar(dirs.avatarDir, name)
          if (!claim.ok) return fail(claim.code, `no model avatar named ${name}`, { name, avatarDir: dirs.avatarDir })
          return ok({ ok: true, action: 'claim', name, path: claim.path, bytes: claim.bytes, claimedAt: new Date().toISOString() })
        }
        const key = pickString(args.key)
        if (!MODEL_AVATAR_KEY_RE.test(key)) return fail('BAD_KEY', 'key must be shaped <provider>/<model>', { key })
        if (action === 'unbind') {
          const result = clearModelRef(dirs.refsFile, key)
          if (result.corrupt) {
            return fail('CANNOT_READ_REFERENCES', 'the saved avatar key table is unreadable; refusing to rewrite it', { key, refsFile: dirs.refsFile })
          }
          return ok({ ok: true, action: 'unbind', key, changed: result.changed, references: result.keys })
        }
        if (action !== 'import') return fail('BAD_ACTION', 'action must be import, claim, unbind or gc', { action })
        const image = readImageInput(args, AVATAR_MAX_BYTES)
        if (!image.ok) return fail(image.code, image.message, { allowedMimeTypes: Object.keys(AVATAR_EXT), maxBytes: AVATAR_MAX_BYTES })
        const name = 'model-' + stamp() + '.' + image.ext
        if (!MODEL_AVATAR_FILE_RE.test(name)) return fail('BAD_NAME', 'generated file name failed the whitelist', { name })
        await atomicWriteFileP(dirs.avatarDir, name, image.bytes)
        let refs
        try {
          refs = setModelRef(dirs.refsFile, key, name)
        } catch (error) {
          // The image was written but cannot be referenced: drop it so no
          // unreferenced orphan is published behind a failed import.
          removeFile(dirs.avatarDir, name)
          const code = error && error.code === 'CANNOT_READ_REFERENCES' ? 'CANNOT_READ_REFERENCES' : 'REFERENCE_WRITE_FAILED'
          return fail(code, messageOf(error), { key, name })
        }
        log(`model avatar ${name} stored for ${key}`)
        return ok({
          ok: true,
          action: 'import',
          key,
          name,
          path: dirs.avatarDir + path.sep + name,
          bytes: image.bytesLength,
          mimeType: image.mimeType,
          sha256: image.sha256,
          references: refs,
        })
      } catch (error) {
        return fail('AVATAR_MODEL_WRITE_FAILED', messageOf(error))
      }
    },
  })

  ctx.skills.register({
    name: SKILL_NAME,
    description: SKILL_DESCRIPTION,
    body: loadSkillBody(),
  })
}

function keyForRef(refs, name) {
  if (!refs) return null
  for (const [key, value] of Object.entries(refs)) if (value === name) return key
  return null
}

function avatarsOnDisk(dir) {
  let names = []
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    if (!name.startsWith('model-') || name.includes('.tmp')) continue
    const full = path.join(dir, name)
    try {
      const info = statSync(full)
      if (info.isFile()) out.push({ name, path: full, stat: info })
    } catch {
      /* vanished between readdir and stat */
    }
  }
  return out
}

function loadSkillBody() {
  try {
    const text = readFileSync(path.join(PACKAGE_ROOT, 'SKILL.md'), 'utf8')
    if (text.trim()) return text
  } catch {
    /* packaged without the markdown file */
  }
  return FALLBACK_SKILL_BODY
}

const FALLBACK_SKILL_BODY = `# Wallpaper Engine: Mascot & Avatar

Use this skill when the user asks about the mascot image, the session avatars or
a per-model assistant avatar of the Wallpaper Engine shell.

- wallpaper_engine_mascot_info / wallpaper_engine_mascot_set: one mascot image.
- wallpaper_engine_avatar_info / wallpaper_engine_avatar_set: exactly user and ai.
- wallpaper_engine_avatar_model_info / wallpaper_engine_avatar_model_set: per-model
  files plus the key table, claim and the reference-set sweep.

Only JPEG, PNG and WebP are accepted, up to 8 MiB; an empty image is refused. A
missing image is reported as missing, never replaced by a placeholder. Clearing
is destructive and only affects the named family member.
`

export const main = { name, inject, apply }

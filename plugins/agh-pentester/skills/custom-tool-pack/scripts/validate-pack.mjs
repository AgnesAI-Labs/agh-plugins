#!/usr/bin/env node
/**
 * Deterministic offline contract validator for pentester custom ToolPacks.
 *
 * Mirrors the exact validation rules of `src/host/custom-tools-worker.ts` and
 * `src/host/custom-tools-repo.ts` inside an isolated short-lived Worker so
 * top-level infinite loops or syntax errors never hang the caller.
 *
 * Usage:
 *   node validate-pack.mjs <packDir>
 *   node validate-pack.mjs --repo <repoDir>
 *   node validate-pack.mjs --repo <repoDir> --registry-entry <repoUrl> [--ref <branch>] [--author <handle>] [--tags <a,b>]
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

const PACK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/u
const WORKER_TIMEOUT_MS = 5_000

const WORKER_CODE = `
import { parentPort, workerData } from 'node:worker_threads'
import { pathToFileURL } from 'node:url'

const TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,48}$/u
const MAX_TOOL_TIMEOUT_MS = 600_000
const MAX_PROMPT_HINT_CHARS = 160
function hasDisallowedControlChar(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) {
      return true
    }
  }
  return false
}
const OFFICIAL_HOOKS = new Set([
  'onLoad',
  'onUnload',
  'onAgentStart',
  'onAgentDispose',
  'beforeToolCall',
  'afterToolCall',
  'onToolResult',
])

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)

function validateSchemaNode(node, path) {
  if (!isPlainObject(node)) return path + ' must be a plain object'
  if (typeof node.required === 'boolean') {
    return path + ' must not use boolean required; declare object-level required: string[]'
  }
  if (node.required !== undefined) {
    if (node.type !== 'object') return path + '.required is only valid on type: "object"'
    if (!Array.isArray(node.required) || !node.required.every(k => typeof k === 'string')) {
      return path + '.required must be a string array'
    }
    const props = isPlainObject(node.properties) ? node.properties : {}
    for (const key of node.required) {
      if (!Object.hasOwn(props, key)) return path + '.required names unknown property "' + key + '"'
    }
  }
  if (node.properties !== undefined) {
    if (!isPlainObject(node.properties)) return path + '.properties must be a plain object'
    for (const [k, prop] of Object.entries(node.properties)) {
      const err = validateSchemaNode(prop, path + '.properties.' + k)
      if (err) return err
    }
  }
  if (node.items !== undefined) {
    const err = validateSchemaNode(node.items, path + '.items')
    if (err) return err
  }
  return undefined
}

async function run() {
  const errors = []
  const warnings = []
  const { packId, entryPath } = workerData
  let mod
  try {
    mod = await import(pathToFileURL(entryPath).href)
  } catch (err) {
    errors.push('failed to import entry: ' + (err instanceof Error ? err.message : String(err)))
    parentPort.postMessage({ errors, warnings, tools: [], hooks: [] })
    return
  }

  const raw = isPlainObject(mod) && 'default' in mod ? mod.default : mod
  if (!isPlainObject(raw)) {
    errors.push('default export must be an object ({ meta, tools, hooks? })')
    parentPort.postMessage({ errors, warnings, tools: [], hooks: [] })
    return
  }

  const meta = raw.meta
  if (!isPlainObject(meta) || typeof meta.name !== 'string' || meta.name.trim() === '') {
    errors.push('meta.name must be a non-empty string')
  }
  if (isPlainObject(meta) && meta.apiVersion !== undefined && meta.apiVersion !== 1) {
    errors.push('unsupported meta.apiVersion "' + String(meta.apiVersion) + '" (expected 1)')
  }
  let promptHint
  if (isPlainObject(meta) && meta.promptHint !== undefined) {
    if (typeof meta.promptHint !== 'string') {
      errors.push('meta.promptHint must be a string when provided')
    } else if (hasDisallowedControlChar(meta.promptHint)) {
      errors.push('meta.promptHint must not contain control characters')
    } else {
      const normalized = meta.promptHint.replace(/\\s+/gu, ' ').trim()
      if (normalized.length > MAX_PROMPT_HINT_CHARS) {
        errors.push(
          'meta.promptHint exceeds max length of ' + MAX_PROMPT_HINT_CHARS + ' chars (got ' + normalized.length + ')',
        )
      } else if (normalized !== '') {
        promptHint = normalized
      }
    }
  }

  const tools = []
  const toolSpecs = []
  if (!Array.isArray(raw.tools) || raw.tools.length === 0) {
    errors.push('tools must be a non-empty array of tool definitions')
  } else {
    const seen = new Set()
    for (let i = 0; i < raw.tools.length; i += 1) {
      const item = raw.tools[i]
      if (!isPlainObject(item)) {
        errors.push('tools[' + i + '] must be an object')
        continue
      }
      if (typeof item.name !== 'string' || !TOOL_NAME_RE.test(item.name)) {
        errors.push('tools[' + i + '].name "' + String(item.name) + '" must match ' + TOOL_NAME_RE.source)
      } else if (seen.has(item.name)) {
        errors.push('duplicate tool name "' + item.name + '" inside pack "' + packId + '"')
      } else {
        seen.add(item.name)
      }
      if (typeof item.description !== 'string' || item.description.trim() === '') {
        errors.push('tools[' + i + '] ("' + String(item.name) + '") must have a non-empty description')
      }
      if (!isPlainObject(item.parameters) || item.parameters.type !== 'object') {
        errors.push('tools[' + i + '] ("' + String(item.name) + '").parameters must declare { type: "object", properties: {...} }')
      } else if (!isPlainObject(item.parameters.properties)) {
        errors.push('tools[' + i + '] ("' + String(item.name) + '").parameters.properties must be an object')
      } else {
        const sErr = validateSchemaNode(item.parameters, String(item.name) + '.parameters')
        if (sErr) errors.push(sErr)
      }
      if (typeof item.execute !== 'function') {
        errors.push('tools[' + i + '] ("' + String(item.name) + '").execute must be a function')
      }
      if (item.render !== undefined && typeof item.render !== 'function') {
        errors.push('tools[' + i + '] ("' + String(item.name) + '").render must be a function when provided')
      }
      if (item.timeoutMs !== undefined) {
        if (typeof item.timeoutMs !== 'number' || !Number.isFinite(item.timeoutMs) || item.timeoutMs <= 0) {
          errors.push('tools[' + i + '] ("' + String(item.name) + '").timeoutMs must be a positive number')
        } else if (item.timeoutMs > MAX_TOOL_TIMEOUT_MS) {
          warnings.push('tools[' + i + '] ("' + String(item.name) + '").timeoutMs (' + item.timeoutMs + ') exceeds 600000ms and will be clamped')
        }
      }
      if (typeof item.name === 'string') {
        tools.push('ext__' + packId + '__' + item.name)
        toolSpecs.push({
          name: item.name,
          description: typeof item.description === 'string' ? item.description.replace(/\\s+/gu, ' ').trim() : '',
        })
      }
    }
  }

  const hooks = []
  if (raw.hooks !== undefined) {
    if (!isPlainObject(raw.hooks)) {
      errors.push('hooks must be a plain object when provided')
    } else {
      for (const [k, fn] of Object.entries(raw.hooks)) {
        if (fn === undefined) continue
        if (!OFFICIAL_HOOKS.has(k)) {
          warnings.push('hooks.' + k + ' is not a recognized ToolPack hook (ignored by host)')
          continue
        }
        if (typeof fn !== 'function') {
          errors.push('hooks.' + k + ' must be a function')
        } else {
          hooks.push(k)
        }
      }
    }
  }

  parentPort.postMessage({
    errors,
    warnings,
    metaName: isPlainObject(meta) && typeof meta.name === 'string' ? meta.name.trim() : undefined,
    metaDescription:
      isPlainObject(meta) && typeof meta.description === 'string'
        ? meta.description.replace(/\\s+/gu, ' ').trim()
        : undefined,
    metaAuthor: isPlainObject(meta) && typeof meta.author === 'string' ? meta.author.trim() : undefined,
    promptHint,
    tools,
    toolSpecs,
    hooks,
  })
}

run().catch(err => {
  parentPort.postMessage({
    errors: ['unexpected validator error: ' + (err instanceof Error ? err.message : String(err))],
    warnings: [],
    tools: [],
    hooks: [],
  })
})
`

function findEntry(dir) {
  for (const name of ['index.mjs', 'index.ts']) {
    const p = join(dir, name)
    if (existsSync(p) && statSync(p).isFile()) return p
  }
  return undefined
}

function checkStaticFiles(packDir, entryPath, errors, warnings) {
  const src = readFileSync(entryPath, 'utf8')
  if (entryPath.endsWith('.ts')) {
    if (/\b(?:export\s+)?(?:const\s+)?enum\s+\w+/u.test(src)) {
      errors.push('.ts entry uses TypeScript enum (unsupported by Node 24 type stripping)')
    }
    if (/\bnamespace\s+\w+/u.test(src)) {
      errors.push('.ts entry uses TypeScript namespace (unsupported by Node 24 type stripping)')
    }
  }
  const pkgPath = join(packDir, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      if (pkg && typeof pkg === 'object' && pkg.scripts && typeof pkg.scripts === 'object') {
        for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
          if (pkg.scripts[hook]) {
            warnings.push(
              `package.json declares scripts.${hook} (Git importer forces --ignore-scripts so it will not run)`,
            )
          }
        }
      }
    } catch (err) {
      errors.push(`invalid package.json: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

function probeInWorker(packId, entryPath) {
  return new Promise(resolvePromise => {
    const worker = new Worker(WORKER_CODE, {
      eval: true,
      workerData: { packId, entryPath },
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 },
    })
    let settled = false
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      worker.terminate().catch(() => {})
      resolvePromise(result)
    }
    const timer = setTimeout(() => {
      finish({
        errors: [`top-level import timed out after ${WORKER_TIMEOUT_MS}ms (possible infinite loop or side effect)`],
        warnings: [],
        tools: [],
        hooks: [],
      })
    }, WORKER_TIMEOUT_MS)
    worker.once('message', msg => finish(msg))
    worker.once('error', err =>
      finish({
        errors: [`worker error: ${err instanceof Error ? err.message : String(err)}`],
        warnings: [],
        tools: [],
        hooks: [],
      }),
    )
    worker.once('exit', code => {
      if (!settled) {
        finish({
          errors: [`worker exited prematurely with code ${code}`],
          warnings: [],
          tools: [],
          hooks: [],
        })
      }
    })
  })
}

async function validatePackDir(packDir, packIdOverride) {
  const absDir = resolve(packDir)
  const packId = packIdOverride ?? basename(absDir)
  const errors = []
  const warnings = []

  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
    return { packId, packDir: absDir, ok: false, errors: ['pack directory does not exist'], warnings, tools: [], hooks: [] }
  }
  if (!PACK_ID_RE.test(packId)) {
    errors.push(`packId "${packId}" must match ${PACK_ID_RE.source}`)
  }
  const entryPath = findEntry(absDir)
  if (!entryPath) {
    errors.push('missing entry file: expected index.mjs or index.ts')
    return { packId, packDir: absDir, ok: false, errors, warnings, tools: [], hooks: [] }
  }

  checkStaticFiles(absDir, entryPath, errors, warnings)
  const probed = await probeInWorker(packId, entryPath)
  errors.push(...probed.errors)
  warnings.push(...probed.warnings)

  return {
    packId,
    packDir: absDir,
    entryPath,
    metaName: probed.metaName,
    metaDescription: probed.metaDescription,
    metaAuthor: probed.metaAuthor,
    promptHint: probed.promptHint,
    hasSkill: existsSync(join(absDir, 'SKILL.md')),
    hasPackageJson: existsSync(join(absDir, 'package.json')),
    tools: probed.tools,
    toolSpecs: probed.toolSpecs ?? [],
    hooks: probed.hooks,
    errors,
    warnings,
    ok: errors.length === 0,
  }
}

function derivePackIdFromRepo(repoUrl, fallback) {
  const cleaned = repoUrl.replace(/[\\/]+$/u, '').replace(/\.git$/iu, '')
  const tail = cleaned.split(/[/:\\]/u).pop() ?? ''
  const normalized = tail
    .toLowerCase()
    .replace(/^pentester-tool-/u, '')
    .replace(/^pentester-tool-/u, '')
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^[-_]+|[-_]+$/gu, '')
    .slice(0, 32)
  return PACK_ID_RE.test(normalized) ? normalized : fallback
}

function discoverRepoPacks(repoDir, repoUrl) {
  const abs = resolve(repoDir)
  if (findEntry(abs)) {
    const baseId = basename(abs).replace(/\.git$/u, '')
    return [{ packDir: abs, packId: repoUrl ? derivePackIdFromRepo(repoUrl, baseId) : baseId }]
  }
  const found = []
  const toolsSub = join(abs, 'tools')
  const searchRoots = existsSync(toolsSub) && statSync(toolsSub).isDirectory() ? [toolsSub] : [abs]
  for (const root of searchRoots) {
    for (const ent of readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name === 'node_modules') continue
      const candidate = join(root, ent.name)
      if (findEntry(candidate)) found.push({ packDir: candidate, packId: ent.name })
    }
  }
  return found
}

function parseCliArgs(argv) {
  let repoMode = false
  let registryRepo
  let ref
  let author
  let tagsRaw
  let target
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--repo') repoMode = true
    else if (a === '--registry-entry' && argv[i + 1]) {
      registryRepo = argv[i + 1]
      i += 1
    } else if (a === '--ref' && argv[i + 1]) {
      ref = argv[i + 1]
      i += 1
    } else if (a === '--author' && argv[i + 1]) {
      author = argv[i + 1]
      i += 1
    } else if (a === '--tags' && argv[i + 1]) {
      tagsRaw = argv[i + 1]
      i += 1
    } else if (!a.startsWith('-') && target === undefined) {
      target = a
    }
  }
  const tags = (tagsRaw ?? '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
  return { repoMode, registryRepo, ref, author, tags, target }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (!opts.target) {
    console.error(
      'Usage: node validate-pack.mjs [--repo] <packDir-or-repoDir> [--registry-entry <repoUrl> --ref <ref> --author <handle> --tags <a,b>]',
    )
    process.exit(2)
  }

  const targets = opts.repoMode
    ? discoverRepoPacks(opts.target, opts.registryRepo)
    : [{ packDir: opts.target, packId: undefined }]

  if (targets.length === 0) {
    console.error(`FAIL: no ToolPack entry (index.mjs/index.ts) discovered under ${resolve(opts.target)}`)
    process.exit(1)
  }

  let allOk = true
  const results = []
  for (const item of targets) {
    const res = await validatePackDir(item.packDir, item.packId)
    results.push(res)
    if (!opts.registryRepo) {
      const status = res.ok ? 'PASS' : 'FAIL'
      console.log(`[${status}] ${res.packId} (${res.metaName ?? 'unnamed'})`)
      if (res.tools.length > 0) console.log(`  tools: ${res.tools.join(', ')}`)
      if (res.promptHint) console.log(`  promptHint: ${res.promptHint} (${res.promptHint.length}/160)`)
      if (res.hooks.length > 0) console.log(`  hooks: ${res.hooks.join(', ')}`)
      if (res.hasSkill || res.hasPackageJson) {
        console.log(
          `  extras: ${[res.hasSkill ? 'SKILL.md' : '', res.hasPackageJson ? 'package.json' : ''].filter(Boolean).join(', ')}`,
        )
      }
      for (const w of res.warnings) console.log(`  WARN: ${w}`)
      for (const e of res.errors) console.log(`  ERROR: ${e}`)
    }
    if (!res.ok) allOk = false
  }

  if (opts.registryRepo) {
    if (!allOk) {
      for (const res of results) {
        if (res.ok) continue
        console.error(`[FAIL] ${res.packId}`)
        for (const e of res.errors) console.error(`  ERROR: ${e}`)
      }
      process.exit(1)
    }
    const entries = results.map(res => ({
      id: res.packId,
      name: res.metaName ?? res.packId,
      description: res.metaDescription || `${res.metaName ?? res.packId} custom ToolPack.`,
      ...(res.promptHint ? { promptHint: res.promptHint } : {}),
      repo: opts.registryRepo,
      ...(opts.ref ? { ref: opts.ref } : {}),
      tools: res.toolSpecs,
      ...(opts.tags.length > 0 ? { tags: opts.tags } : {}),
      ...(opts.author || res.metaAuthor ? { author: opts.author ?? res.metaAuthor } : {}),
    }))
    console.log(JSON.stringify(entries.length === 1 ? entries[0] : entries, null, 2))
  }
  process.exit(allOk ? 0 : 1)
}

main()

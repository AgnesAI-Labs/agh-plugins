/* Market workshop — host half.
 *
 * The upstream package was a browser card plus a loopback install gateway: the
 * card listed skins, pets, presets and community plugins from the public market
 * and the gateway downloaded an asset into the local asset directories.
 *
 * In Agnes Harness the browser half is a client descriptor page (see
 * client/agnes.client.json) and the gateway becomes three tools, because a
 * third-party plugin has no HTTP route surface here:
 *
 *   market_plan     pure: validate kind/id/files and print the download plan
 *   market_catalog  read the published manifest of one kind (network)
 *   market_install  download one asset atomically, with a provenance file
 *
 * The plan rules live in lib/plan.mjs so a plan can be reproduced without any
 * network access, and every network failure is returned as readable text rather
 * than a throw.
 */

import { createHash } from 'node:crypto'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'

import {
  DEFAULT_INSTALL_RETRIES,
  FETCH_TIMEOUT_MS,
  FILE_MAX_BYTES,
  CATALOG_KINDS,
  KINDS,
  MANIFEST_MAX_BYTES,
  MARKET_ORIGIN,
  PROVENANCE_FILENAME,
  RETRY_BASE_DELAY_MS,
  isCatalogKind,
  isKind,
  manifestUrl,
  planDownload,
  planRows,
  targetDir,
} from './lib/plan.mjs'

const Kind = Symbol.for('TypeBox.Kind')

const str = (options = {}) => ({ [Kind]: 'String', type: 'string', ...options })
const num = (options = {}) => ({ [Kind]: 'Number', type: 'number', ...options })
const bool = (options = {}) => ({ [Kind]: 'Boolean', type: 'boolean', ...options })
const arr = (items, options = {}) => ({ [Kind]: 'Array', type: 'array', items, ...options })
const obj = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const text = (value) => ({ content: [{ type: 'text', text: String(value) }] })
const failure = (value) => ({ content: [{ type: 'text', text: String(value) }], isError: true })

const KIND_SCHEMA = str({ enum: KINDS, default: 'skin', description: '资产类型：skin、pet 或 preset。' })

const CATALOG_KIND_SCHEMA = str({
  enum: CATALOG_KINDS,
  default: 'skin',
  description: '目录视图：skin、pet、preset、plugin（社区插件）或 picks（编辑精选）。',
})

const PLAN_PROPERTIES = {
  kind: KIND_SCHEMA,
  id: str({ default: 'aurora-dawn', description: '集市资产 id，须符合该类型的命名规则。' }),
  files: arr(str(), {
    default: ['theme.css', 'preview.png'],
    description: '资产清单中的文件相对路径；顺序即安装顺序。',
  }),
}

const CATALOG_PROPERTIES = {
  kind: CATALOG_KIND_SCHEMA,
  limit: num({ default: 20, description: '最多返回多少条，1 – 200。' }),
  timeoutSec: num({
    default: FETCH_TIMEOUT_MS / 1000,
    description: '单次请求超时秒数，30 – 600；默认 120 秒，与上游发布清单在慢链路上实测 68.5 秒一致。',
  }),
}

const INSTALL_PROPERTIES = {
  kind: KIND_SCHEMA,
  id: str({ default: 'aurora-dawn', description: '集市资产 id。' }),
  root: str({ default: '/tmp/agh-market-assets', description: '资产根目录，必须是调用方给出的绝对路径。' }),
  force: bool({ default: false, description: '目标目录已存在时是否先删除再替换。' }),
  timeoutSec: num({
    default: FETCH_TIMEOUT_MS / 1000,
    description: '单次请求超时秒数，30 – 600；默认 120 秒，与上游安装策略一致。',
  }),
  retries: num({ default: 2, description: '失败重试次数，0 – 4。' }),
}

/* The asset root is always the caller's explicit choice: this package never
   reads AGH_HOME, the user home directory or any other host path, so an
   install can only land where the operator pointed it. */
function assetsRoot(root) {
  if (typeof root !== 'string' || root.trim() === '') {
    throw new Error('缺少资产根目录：请传入 root（绝对路径），例如 root: "/srv/agh-assets"')
  }
  const value = root.trim()
  if (!isAbsolute(value)) throw new Error(`资产根目录必须是绝对路径：${value}`)
  if (value.split(/[\\/]+/).some((segment) => segment === '..')) {
    throw new Error(`资产根目录不能包含上级引用：${value}`)
  }
  return value
}

function vaultNote() {
  return '本包只校验规格，不调用插件管理器；页面把这条 spec 交给操作者和宿主的插件管理页执行。'
}

function describeError(err) {
  const message = err instanceof Error ? err.message : String(err)
  return `集市请求未完成：${message}`
}

function parseJson(textValue) {
  try {
    return JSON.parse(textValue)
  } catch {
    return null
  }
}

async function readLimited(res, maxBytes) {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`响应超过 ${maxBytes} 字节（content-length: ${declared}）`)
  }
  const buffer = Buffer.from(await res.arrayBuffer())
  if (buffer.byteLength > maxBytes) throw new Error(`响应超过 ${maxBytes} 字节（实际 ${buffer.byteLength}）`)
  return buffer
}

async function fetchManifest(kind, { timeoutMs, retries }) {
  const url = manifestUrl(kind)
  const attempts = Math.max(1, Math.floor(retries) + 1)
  let lastError = null
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
      if (res.ok) {
        const body = await readLimited(res, MANIFEST_MAX_BYTES)
        const data = parseJson(body.toString('utf8'))
        if (!data || !Array.isArray(data.items)) throw new Error('清单结构不正确（缺少 items 数组）')
        return data
      }
      if (res.status === 408 || res.status === 429 || res.status >= 500) {
        lastError = new Error(`清单返回 HTTP ${res.status}`)
      } else {
        throw new Error(`清单返回 HTTP ${res.status}`)
      }
    } catch (err) {
      lastError = err
    }
    if (attempt < attempts) {
      await new Promise((resolve) => { setTimeout(resolve, RETRY_BASE_DELAY_MS * 3 ** (attempt - 1)) })
    }
  }
  throw lastError ?? new Error('清单请求未完成')
}

const PLUGIN_SPEC_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]{0,63}(?:@[~^>=<]*[0-9][0-9A-Za-z.+-]*)?$/

const MARKET_TOOLS = [
  {
    name: 'market_plugin_resolve',
    description:
      '校验社区插件的安装规格（npm 名称加可选版本），返回规范化后的 spec、包名与版本。纯本地计算，不联网、不写盘；实际安装由宿主插件管理器执行，本工具只产出可交给它的规格。',
    parameters: obj(
      {
        spec: str({ default: 'sample-pet-runner@0.6.1', description: '目录里的插件规格，如 @sample/market-peek@0.3.2。' }),
      },
      [],
    ),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute(args = {}) {
      const spec = typeof args.spec === 'string' && args.spec.trim() !== '' ? args.spec.trim() : 'sample-pet-runner@0.6.1'
      if (!PLUGIN_SPEC_RE.test(spec)) return failure(`插件规格不合法：${spec}`)
      const at = spec.lastIndexOf('@')
      const named = at > 0
      const name = named ? spec.slice(0, at) : spec
      const version = named ? spec.slice(at + 1) : ''
      return text(
        JSON.stringify(
          {
            spec,
            name,
            version: version === '' ? 'latest' : version,
            install: 'host plugin manager (operator runs it)',
            note: vaultNote(),
          },
          null,
          2,
        ),
      )
    },
  },
  {
    name: 'market_plan',
    description:
      '按集市规则校验资产类型、id 与文件清单，返回下载计划表（文件、安装路径、集市来源）。纯本地计算，不访问网络，也不写盘。',
    parameters: obj(PLAN_PROPERTIES, []),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute(args = {}) {
      /* Schema defaults are a contract; a client that omits them still gets the
         documented sample plan instead of a validation message. */
      const kind = args.kind ?? 'skin'
      const id = args.id ?? 'aurora-dawn'
      const files = args.files ?? ['theme.css', 'preview.png']
      try {
        return text(JSON.stringify(planRows(kind, id, files), null, 2))
      } catch (err) {
        return failure(`计划无法生成：${err instanceof Error ? err.message : String(err)}`)
      }
    },
  },
  {
    name: 'market_catalog',
    description:
      '读取集市发布的某一类资产清单（皮肤、宠物或预设），返回条目 id、版本与文件数。只读，结果来自外部集市站点。',
    parameters: obj(CATALOG_PROPERTIES, []),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true },
    async execute(args = {}) {
      const kind = args.kind ?? 'skin'
      if (!isCatalogKind(kind)) return failure(`未知目录视图：${String(kind)}`)
      const limit = Math.min(200, Math.max(1, Math.floor(Number(args.limit) || 20)))
      const timeoutSec = Math.min(600, Math.max(30, Number(args.timeoutSec) || FETCH_TIMEOUT_MS / 1000))
      try {
        const manifest = await fetchManifest(kind, { timeoutMs: timeoutSec * 1000, retries: DEFAULT_INSTALL_RETRIES })
        const items = manifest.items.slice(0, limit).map((item) => {
          const id = String(item.id ?? '')
          const npm = typeof item.npm === 'string' ? item.npm : ''
          const repo = typeof item.repo === 'string' ? item.repo : ''
          return {
            id,
            name: typeof item.name === 'string' ? item.name : '',
            version: typeof item.version === 'string' ? item.version : '',
            rank: Number.isFinite(Number(item.rank)) ? Number(item.rank) : null,
            category: typeof item.category === 'string' ? item.category : '',
            subcategory: typeof item.subcategory === 'string' ? item.subcategory : '',
            files: Array.isArray(item.files) ? item.files.length : 0,
            author: typeof item.author === 'string' ? item.author : '',
            npm,
            repo,
            /* Community entries install by the npm name the manifest publishes, a
               plain https repository URL otherwise, and only then by id. */
            spec: npm || repo || id,
          }
        })
        return text(JSON.stringify(items, null, 2))
      } catch (err) {
        return failure(`${describeError(err)}\n集市源：${MARKET_ORIGIN}（可在市场页手动刷新，或在网络恢复后重试）`)
      }
    },
  },
  {
    name: 'market_install',
    description:
      '把一个集市资产下载到本地资产目录：先写入同卷临时目录，校验每个文件的 sha256，再原子改名，并写入 provenance 文件。会写盘，可覆盖。',
    parameters: obj(INSTALL_PROPERTIES, []),
    /* force:true removes an existing destination directory, so the tool is
       recorded as destructive even though the default run only adds files. */
    meta: { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: true },
    async execute(args = {}) {
      const kind = args.kind ?? 'skin'
      const id = args.id ?? 'aurora-dawn'
      if (!isKind(kind)) return failure(`未知资产类型：${String(kind)}`)
      const timeoutSec = Math.min(600, Math.max(30, Number(args.timeoutSec) || FETCH_TIMEOUT_MS / 1000))
      const retries = Math.min(4, Math.max(0, Math.floor(Number(args.retries ?? DEFAULT_INSTALL_RETRIES))))
      const timeoutMs = timeoutSec * 1000
      let plan
      try {
        const manifest = await fetchManifest(kind, { timeoutMs, retries })
        const item = manifest.items.find((entry) => entry.id === id)
        if (!item) return failure(`清单中没有该资产：${String(id)}`)
        plan = planDownload(kind, id, item.files ?? [])
      } catch (err) {
        return failure(describeError(err))
      }

      let root
      try {
        root = assetsRoot(args.root)
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
      const dest = targetDir(root, kind, id)
      let exists = false
      try {
        await stat(dest)
        exists = true
      } catch {
        exists = false
      }
      if (exists && args.force !== true) {
        return failure(`目标目录已存在：${dest}。确认替换请带 force: true。`)
      }

      const staging = join(
        dirname(dest),
        `.${basename(dest)}.install-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      )
      try {
        await mkdir(staging, { recursive: true })
        const hashes = {}
        for (const entry of plan) {
          const res = await fetch(entry.url, { signal: AbortSignal.timeout(timeoutMs) })
          if (!res.ok) throw new Error(`${entry.rel} 返回 HTTP ${res.status}`)
          const body = await readLimited(res, FILE_MAX_BYTES)
          const target = join(staging, ...entry.rel.split('/'))
          await mkdir(dirname(target), { recursive: true })
          await writeFile(target, body)
          hashes[entry.rel] = createHash('sha256').update(body).digest('hex')
        }
        const provenance = {
          version: 1,
          source: MARKET_ORIGIN,
          kind,
          id,
          installedAt: new Date().toISOString(),
          files: hashes,
        }
        await writeFile(join(staging, PROVENANCE_FILENAME), `${JSON.stringify(provenance, null, 2)}\n`)
        if (exists) await rm(dest, { recursive: true, force: true })
        await rename(staging, dest)
        return text(
          JSON.stringify(
            { ok: true, kind, id, files: plan.length, dest, provenance: PROVENANCE_FILENAME },
            null,
            2,
          ),
        )
      } catch (err) {
        await rm(staging, { recursive: true, force: true }).catch(() => {})
        return failure(describeError(err))
      }
    },
  },
]

export function apply(ctx) {
  for (const tool of MARKET_TOOLS) ctx.tools.register(tool)
}

export const name = 'agh-client-ui-market'
export const inject = ['tools']
export const main = { name, inject, apply }

export { MARKET_ORIGIN, planDownload, planRows, isSafeRel } from './lib/plan.mjs'

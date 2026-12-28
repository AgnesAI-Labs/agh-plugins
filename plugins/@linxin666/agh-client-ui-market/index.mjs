/* Workshop market — AGH host half.
 *
 * Upstream this package is a settings-page store card: a browser half that
 * renders the catalog plus a host half that fetches the published catalog and
 * installs one asset into the harness home. AGH exposes tools and skills rather
 * than a host document, so the conversion keeps the durable contract and drops
 * the card:
 *
 *   - the catalog still comes only from the published market origin, fetched by
 *     `market_sync` into one local snapshot;
 *   - browsing (kind, search text, category, ranking) is read-only and works
 *     offline from that snapshot;
 *   - `market_install` reproduces the installer: whitelisted relative paths,
 *     bounded downloads, staging directory, atomic rename, sha256 provenance;
 *   - an unreachable origin, a network challenge or a bad manifest becomes
 *     readable repair text instead of an uncaught error.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  ASSET_KINDS,
  CATALOG_KINDS,
  MARKET_ORIGIN,
  MarketError,
  fetchManifest,
  fetchNpmDownloads,
  fetchPicks,
  fetchStats,
  installAsset,
  isValidId,
  listInstalled,
  matchItem,
  rankItems,
  readCatalog,
  summarizeItem,
  writeCatalog,
  catalogFile,
} from './lib/market.mjs'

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

const EMPTY = obj({})

const text = (value) => ({ content: [{ type: 'text', text: String(value) }] })
const failure = (value) => ({ content: [{ type: 'text', text: String(value) }], isError: true })

const KIND_LABEL = { skin: '皮肤', pet: '宠物', plugin: '社区插件', preset: '预设' }

const ORIGIN_NOTE =
  `目录与资产都来自 ${MARKET_ORIGIN}：清单由插件自己拉取，调用方不能提供 URL 或文件列表。`

function describeError(err) {
  if (err instanceof MarketError) {
    const hint =
      err.code === 'blocked'
        ? '这是代理或网络挑战页，不是资产本身；请换网络或关闭代理后重试。'
        : err.code === 'conflict'
          ? '目标目录已存在；确认要覆盖时把 force 设为 true。'
          : err.code === 'manifest'
            ? '清单内容不符合约定，市场侧可能已改版。'
            : err.code === 'download'
              ? '下载失败；已下载的分片已清理，旧目录保持原样。'
              : '写入本地失败；请检查 AGH 主页目录的权限与剩余空间。'
    return `${err.message}\n${hint}`
  }
  return (err && err.message) || String(err)
}

function catalogOrExplain() {
  const catalog = readCatalog()
  if (catalog) return { catalog }
  return {
    error: `本地还没有目录快照（${catalogFile()}）。先运行 market_sync 拉取一次目录，本工具随后可离线浏览。`,
  }
}

const tools = [
  {
    name: 'market_sync',
    description:
      `从 ${MARKET_ORIGIN} 拉取创意工坊目录（皮肤 / 宠物 / 社区插件 / 预设）、投票与安装计数、编辑推荐清单和 npm 下载量，写入本地快照供离线浏览。` +
      '四个目录默认全部刷新；单个目录失败不会清掉其它目录的旧快照。',
    parameters: obj({
      kinds: arr(str({ enum: CATALOG_KINDS }), {
        description: '要刷新的目录种类；省略表示全部四种。',
      }),
      timeoutSec: num({ description: '单次请求超时秒数，默认 20，范围 5 – 300。' }),
      retries: num({ description: '额外重试次数，默认 2，范围 0 – 4。' }),
    }),
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
    async execute(args) {
      const requested = Array.isArray(args?.kinds) && args.kinds.length > 0 ? args.kinds : [...CATALOG_KINDS]
      const kinds = requested.filter((kind) => CATALOG_KINDS.includes(kind))
      if (kinds.length === 0) return failure(`不认识的目录种类：${requested.join(', ')}；可选 ${CATALOG_KINDS.join(' / ')}。`)
      const timeoutSec = Math.min(300, Math.max(5, Number(args?.timeoutSec) || 20))
      const retries = Number.isFinite(Number(args?.retries)) ? Math.min(4, Math.max(0, Number(args.retries))) : 2
      const previous = readCatalog()
      const next = {
        schema: 2,
        source: MARKET_ORIGIN,
        fetchedAt: previous?.fetchedAt ?? null,
        kinds: { ...(previous && typeof previous.kinds === 'object' ? previous.kinds : {}) },
        stats: previous?.stats ?? null,
        picks: Array.isArray(previous?.picks) ? previous.picks : [],
        downloads: previous?.downloads ?? {},
      }
      const lines = []
      let failures = 0
      for (const kind of kinds) {
        try {
          const manifest = await fetchManifest(kind, { timeoutMs: timeoutSec * 1000, retries })
          next.kinds[kind] = { fetchedAt: manifest.fetchedAt, items: manifest.items }
          lines.push(`${KIND_LABEL[kind]}（${kind}）：${manifest.items.length} 项已更新`)
        } catch (err) {
          failures += 1
          const kept = Array.isArray(next.kinds[kind]?.items) ? next.kinds[kind].items.length : 0
          lines.push(`${KIND_LABEL[kind]}（${kind}）：刷新失败 — ${describeError(err)}${kept > 0 ? `；保留旧快照 ${kept} 项` : ''}`)
        }
      }

      // Popularity, curation and npm traffic come from their own endpoints: the
      // catalog items themselves never carry votes or download counts.
      try {
        const stats = await fetchStats({ timeoutMs: timeoutSec * 1000, retries })
        next.stats = stats
        const counted = (bucket) => Object.keys(bucket).length
        lines.push(
          `投票与安装计数：皮肤 ${counted(stats.skin)} / 宠物 ${counted(stats.pet)} / 插件 ${counted(stats.plugin)} / 预设 ${counted(stats.preset)} 项有票，` +
            `安装计数 ${counted(stats.installs.skin) + counted(stats.installs.pet) + counted(stats.installs.plugin) + counted(stats.installs.preset)} 项`,
        )
      } catch (err) {
        lines.push(`投票与安装计数：刷新失败 — ${describeError(err)}${next.stats ? '；保留旧计数' : '，排序退回到清单 rank'}`)
      }
      next.picks = await fetchPicks({ timeoutMs: timeoutSec * 1000, retries })
      lines.push(`编辑推荐：${next.picks.length} 条${next.picks.length === 0 ? '（该部署未提供精选清单）' : ''}`)
      const downloads = await fetchNpmDownloads({ timeoutMs: timeoutSec * 1000, retries })
      if (Object.keys(downloads).length > 0) next.downloads = downloads
      lines.push(`npm 近 30 天下载量：${Object.keys(downloads).length} 个包${Object.keys(downloads).length === 0 ? '（暂不可用）' : ''}`)

      next.fetchedAt = new Date().toISOString()
      const file = writeCatalog(next)
      lines.push('', `快照文件：${file}`, ORIGIN_NOTE)
      const body = lines.join('\n')
      return failures === kinds.length && next.picks.length === 0 ? failure(body) : text(body)
    },
  },
  {
    name: 'market_catalog',
    description:
      '浏览本地创意工坊目录快照：按种类、搜索词、分类过滤；排序与站点一致（统计接口票数降序，其次清单 rank，再按发布顺序），' +
      'kind="picks" 时按编辑推荐顺序列出精选条目。' +
      '只读本地快照，不联网；快照过期时先用 market_sync 刷新。',
    parameters: obj({
      kind: str({ enum: ['picks', ...CATALOG_KINDS], description: '目录种类，默认 skin；picks 为编辑推荐。' }),
      query: str({ description: '搜索词，匹配 id、名称、作者、描述与标签。' }),
      category: str({ description: '按分类过滤，例如 ui、agent、tools、roleplay。' }),
      subcategory: str({ description: '按子分类过滤，例如 chat、browser、memory。' }),
      limit: num({ description: '最多返回多少项，默认 20，范围 1 – 100。' }),
      offset: num({ description: '跳过前多少项，默认 0。' }),
    }),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute(args) {
      try {
        const { catalog, error } = catalogOrExplain()
        if (!catalog) return failure(error)
        const wantsPicks = args?.kind === 'picks'
        const kind = CATALOG_KINDS.includes(args?.kind) ? args.kind : 'skin'
        if (wantsPicks) {
          const picks = Array.isArray(catalog.picks) ? catalog.picks : []
          if (picks.length === 0) {
            return text('这次部署没有提供编辑推荐清单；运行 market_sync 刷新后再试，或用 kind 浏览单个目录。')
          }
          const resolved = []
          const seen = new Set()
          for (const entry of picks) {
            const entryKind = entry && entry.kind
            if (entryKind !== 'skin' && entryKind !== 'pet' && entryKind !== 'plugin') continue
            const id = entry && entry.id
            if (!id || seen.has(entryKind + ':' + id)) continue
            const found = (catalog.kinds?.[entryKind]?.items ?? []).find((candidate) => candidate && candidate.id === id)
            if (!found) continue
            seen.add(entryKind + ':' + id)
            resolved.push({ kind: entryKind, item: found })
          }
          const lines = [`编辑推荐 · 快照 ${catalog.fetchedAt ?? '未知时间'} · 引用 ${picks.length} 条 · 可解析 ${resolved.length} 条（按编辑顺序）`]
          if (resolved.length === 0) lines.push('清单里的引用在本部署目录中都解析不到。')
          resolved.forEach((row, index) => {
            const votes = Number(catalog.stats?.[row.kind]?.[row.item.id]) || 0
            const installs = Number(catalog.stats?.installs?.[row.kind]?.[row.item.id]) || 0
            lines.push(`${index + 1}. [${KIND_LABEL[row.kind]}] ${summarizeItem(row.item)} · 票 ${votes} · 安装 ${installs}`)
          })
          lines.push('', '用 market_show(kind, id) 看单项详情；market_install 安装资产类条目。')
          return text(lines.join('\n'))
        }
        const bucket = catalog.kinds?.[kind]
        const items = Array.isArray(bucket?.items) ? bucket.items : []
        if (items.length === 0) {
          return text(`快照里没有${KIND_LABEL[kind]}（${kind}）条目；运行 market_sync 刷新该目录。`)
        }
        const votes = catalog.stats?.[kind] && typeof catalog.stats[kind] === 'object' ? catalog.stats[kind] : {}
        const installs =
          catalog.stats?.installs?.[kind] && typeof catalog.stats.installs[kind] === 'object' ? catalog.stats.installs[kind] : {}
        const downloads = catalog.downloads && typeof catalog.downloads === 'object' ? catalog.downloads : {}
        const matched = rankItems(items, votes).filter((item) =>
          matchItem(item, {
            query: typeof args?.query === 'string' ? args.query.trim() : '',
            category: typeof args?.category === 'string' ? args.category.trim() : '',
            subcategory: typeof args?.subcategory === 'string' ? args.subcategory.trim() : '',
          }),
        )
        const limit = Math.min(100, Math.max(1, Number(args?.limit) || 20))
        const offset = Math.max(0, Number(args?.offset) || 0)
        const page = matched.slice(offset, offset + limit)
        const header = [
          `${KIND_LABEL[kind]}（${kind}）· 快照 ${bucket?.fetchedAt ?? '未知时间'} · 匹配 ${matched.length}/${items.length} 项` +
            (page.length < matched.length ? ` · 显示 ${offset + 1} – ${offset + page.length}` : '') +
            ' · 排序：票数降序，其次清单 rank',
        ]
        if (page.length === 0) {
          header.push('没有匹配的条目；放宽搜索词或分类过滤再试。')
        } else {
          page.forEach((item, index) => {
            const metrics = [`票 ${Number(votes[item?.id]) || 0}`, `安装 ${Number(installs[item?.id]) || 0}`]
            if (typeof item?.npm === 'string' && Number.isFinite(Number(downloads[item.npm]))) {
              metrics.push(`npm 30 天下载 ${Number(downloads[item.npm])}`)
            }
            header.push(`${offset + index + 1}. ${summarizeItem(item)} · ${metrics.join(' · ')}`)
          })
        }
        header.push('', '用 market_show 查看单项详情与文件清单；market_install 安装资产类条目。')
        return text(header.join('\n'))
      } catch (err) {
        return failure(`读取目录快照失败：${describeError(err)}`)
      }
    },
  },
  {
    name: 'market_show',
    description:
      '查看快照中单个条目的完整信息：版本、作者、分类、标签、资产文件清单或插件的 npm 规格。' +
      '只读本地快照，不联网。',
    parameters: obj(
      {
        kind: str({ enum: CATALOG_KINDS, description: '目录种类，默认 skin。' }),
        id: str({ description: '条目 id，必须在对应目录中出现过。' }),
      },
      ['id'],
    ),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute(args) {
      try {
        const { catalog, error } = catalogOrExplain()
        if (!catalog) return failure(error)
        const kind = CATALOG_KINDS.includes(args?.kind) ? args.kind : 'skin'
        const id = typeof args?.id === 'string' ? args.id.trim() : ''
        if (!id) return failure('缺少 id；先用 market_catalog 找到条目 id。')
        const items = Array.isArray(catalog.kinds?.[kind]?.items) ? catalog.kinds[kind].items : []
        const item = items.find((entry) => entry && entry.id === id)
        if (!item) return failure(`快照里没有 ${kind}/${id}；先用 market_catalog 确认条目，或运行 market_sync 刷新目录。`)
        const lines = [`${KIND_LABEL[kind]}（${kind}）/ ${id}`, summarizeItem(item)]
        const votes = Number(catalog.stats?.[kind]?.[id]) || 0
        const installs = Number(catalog.stats?.installs?.[kind]?.[id]) || 0
        lines.push(`票数：${votes} · 安装计数：${installs}`)
        if (kind === 'plugin' && typeof item.npm === 'string' && Number.isFinite(Number(catalog.downloads?.[item.npm]))) {
          lines.push(`npm 近 30 天下载：${Number(catalog.downloads[item.npm])}`)
        }
        if (item.nameEn && item.nameEn !== item.name) lines.push(`英文名：${item.nameEn}`)
        if (item.descriptionEn) lines.push(`英文描述：${item.descriptionEn}`)
        if (Array.isArray(item.tags) && item.tags.length > 0) lines.push(`标签：${item.tags.join(', ')}`)
        if (Array.isArray(item.previews) && item.previews.length > 0) lines.push(`预览：${item.previews.length} 张`)
        if (item.preview && typeof item.preview === 'object') {
          const preview = item.preview.light || item.preview.dark
          if (preview) lines.push(`预览：${preview}`)
        }
        if (kind === 'plugin') {
          lines.push(
            '',
            item.npm ? `npm 规格：${item.npm}` : 'npm 规格：未提供',
            item.repo ? `仓库：${item.repo}` : '仓库：未提供',
            '安装社区插件属于宿主包管理器的职责，本插件只负责浏览与核对来源；请用宿主提供的插件安装入口处理该规格。',
          )
        } else {
          const files = Array.isArray(item.files) ? item.files : []
          lines.push('', `文件清单（${files.length} 个）：`)
          for (const rel of files.slice(0, 40)) lines.push(`- ${rel}`)
          if (files.length > 40) lines.push(`- …另有 ${files.length - 40} 个文件`)
          lines.push('', `安装命令：market_install(kind="${kind}", id="${id}")`, ORIGIN_NOTE)
        }
        return text(lines.join('\n'))
      } catch (err) {
        return failure(`读取条目失败：${describeError(err)}`)
      }
    },
  },
  {
    name: 'market_installed',
    description:
      '列出 AGH 主页目录里已安装的皮肤、宠物与预设，以及每项的 sha256 来源凭据状态。只读本地磁盘，不联网。',
    parameters: EMPTY,
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute() {
      try {
        const installed = listInstalled()
        const lines = []
        let total = 0
        for (const kind of ASSET_KINDS) {
          const rows = installed[kind] ?? []
          total += rows.length
          lines.push(`${KIND_LABEL[kind]}（${kind}）：${rows.length} 项`)
          for (const row of rows) {
            const files = row.files === null ? '无来源凭据' : `${row.files} 个文件`
            const when = row.installedAt ?? '时间未知'
            lines.push(`- ${row.id} · ${files} · ${when}${row.verified ? ' · 来源已核对' : ' · 来源未核对'}`)
          }
        }
        if (total === 0) {
          lines.push('', '主页目录里还没有市场资产；用 market_install 安装第一项。')
        }
        return text(lines.join('\n'))
      } catch (err) {
        return failure(`读取已安装资产失败：${describeError(err)}`)
      }
    },
  },
  {
    name: 'market_install',
    description:
      `把一个市场资产（皮肤 / 宠物 / 预设）安装到 AGH 主页目录：皮肤进 skins/<id>、宠物进 pets/<id>、` +
      '预设进 agent-presets/<id>。先写临时目录再原子改名，并写入每个文件的 sha256 来源凭据；' +
      '下载失败时旧目录保持原样。目标目录已存在时必须显式 force。',
    parameters: obj(
      {
        kind: str({ enum: ASSET_KINDS, description: '资产种类：skin、pet 或 preset。' }),
        id: str({ description: '资产 id，必须出现在同名目录清单中。' }),
        force: bool({ description: '目标目录已存在时是否覆盖；默认 false。' }),
        timeoutSec: num({ description: '单次请求超时秒数，默认 20，范围 5 – 300。' }),
      },
      ['id'],
    ),
    meta: { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: true },
    async execute(args) {
      const kind = ASSET_KINDS.includes(args?.kind) ? args.kind : ''
      const id = typeof args?.id === 'string' ? args.id.trim() : ''
      if (!kind) return failure(`kind 必须是 ${ASSET_KINDS.join(' / ')} 之一。`)
      if (!id) return failure('缺少 id；先用 market_catalog 找到条目 id。')
      if (!isValidId(kind, id)) return failure(`资产 id 不符合该种类的命名规则：${id}`)
      const timeoutSec = Math.min(300, Math.max(5, Number(args?.timeoutSec) || 20))
      try {
        const result = await installAsset(kind, id, {
          force: args?.force === true,
          timeoutMs: timeoutSec * 1000,
        })
        return text(
          [
            `已安装${KIND_LABEL[kind]}（${kind}）${result.id}：${result.files} 个文件`,
            `目录：${result.dest}`,
            result.replaced ? '已替换原有目录（force=true）。' : '新建目录。',
            `安装时间：${result.installedAt}`,
            `来源：${MARKET_ORIGIN}，每个文件的 sha256 已写入来源凭据。`,
            '重新打开宿主界面即可看到新资产；market_installed 可核对已安装内容。',
          ].join('\n'),
        )
      } catch (err) {
        return failure(`安装 ${kind}/${id} 失败：${describeError(err)}`)
      }
    },
  },
  {
    name: 'market_install_all',
    description:
      '批量安装：把市场里还没装到本机的资产一次装完（默认皮肤，与「一键安装全部缺失」等价）。' +
      '先按已安装目录算出缺失集合，再逐项原子安装；单项失败不影响后续项，最后汇总成功、跳过与失败的条目。',
    parameters: obj({
      kind: str({ enum: ASSET_KINDS, description: '批量安装的种类，默认 skin。' }),
      limit: num({ description: '本次最多安装多少项，默认 50，范围 1 – 200。' }),
      dryRun: bool({ description: '只列出缺失条目而不下载；默认 false。' }),
      timeoutSec: num({ description: '单次请求超时秒数，默认 20，范围 5 – 300。' }),
    }),
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
    async execute(args) {
      try {
        const kind = ASSET_KINDS.includes(args?.kind) ? args.kind : 'skin'
        const { catalog, error } = catalogOrExplain()
        if (!catalog) return failure(error)
        const items = Array.isArray(catalog.kinds?.[kind]?.items) ? catalog.kinds[kind].items : []
        if (items.length === 0) return failure(`快照里没有${KIND_LABEL[kind]}（${kind}）条目；先运行 market_sync。`)
        const have = new Set((listInstalled()[kind] ?? []).map((row) => row.id))
        const missing = items.filter((item) => item && typeof item.id === 'string' && !have.has(item.id))
        if (missing.length === 0) return text(`本机已装齐快照里的全部${KIND_LABEL[kind]}（${items.length} 项），没有缺失条目。`)
        const limit = Math.min(200, Math.max(1, Number(args?.limit) || 50))
        const batch = missing.slice(0, limit)
        if (args?.dryRun === true) {
          return text(
            [
              `缺失${KIND_LABEL[kind]} ${missing.length} 项，本次最多处理 ${limit} 项（dryRun，未下载）：`,
              ...batch.map((item, index) => `${index + 1}. ${item.id} · ${summarizeItem(item).slice(0, 120)}`),
            ].join('\n'),
          )
        }
        const timeoutSec = Math.min(300, Math.max(5, Number(args?.timeoutSec) || 20))
        const landed = []
        const skipped = []
        const failed = []
        for (const item of batch) {
          try {
            const result = await installAsset(kind, item.id, { force: false, timeoutMs: timeoutSec * 1000 })
            landed.push(`${result.id}（${result.files} 个文件）`)
          } catch (err) {
            if (err instanceof MarketError && err.code === 'conflict') skipped.push(item.id)
            else failed.push(`${item.id}：${describeError(err)}`)
          }
        }
        return text(
          [
            `批量安装${KIND_LABEL[kind]}：缺失 ${missing.length} 项，本次处理 ${batch.length} 项`,
            `成功 ${landed.length} 项${landed.length > 0 ? '：' + landed.join('、') : ''}`,
            `跳过 ${skipped.length} 项（目标已存在）${skipped.length > 0 ? '：' + skipped.join('、') : ''}`,
            `失败 ${failed.length} 项${failed.length > 0 ? '：\n- ' + failed.join('\n- ') : ''}`,
            missing.length > batch.length ? `还有 ${missing.length - batch.length} 项未处理，再次运行即可继续。` : '缺失条目已全部处理。',
            '',
            `来源：${MARKET_ORIGIN}；每项都带 sha256 来源凭据，market_installed 可核对。`,
          ].join('\n'),
        )
      } catch (err) {
        return failure(`批量安装失败：${describeError(err)}`)
      }
    },
  },
]

function readSkillBody() {
  const here = path.dirname(fileURLToPath(import.meta.url))
  return readFileSync(path.join(here, 'skills', 'market-workshop', 'SKILL.md'), 'utf8')
}

export const name = 'agh-client-ui-market'

export const inject = ['tools', 'skills']

export function apply(ctx) {
  for (const tool of tools) {
    ctx.tools.register(tool)
  }

  try {
    ctx.skills.register({
      name: 'market-workshop',
      description:
        '创意工坊市场：先用 market_sync 拉取目录快照，再用 market_catalog / market_show 浏览，最后用 market_install 把皮肤、宠物或预设原子安装到 AGH 主页目录。',
      body: readSkillBody(),
    })
  } catch {
    /* A host without the skills surface still gets the tools. */
  }
}

export const main = { name, inject, apply }

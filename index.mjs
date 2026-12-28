/**
 * agh-plugin-wallpaper-engine-seasonal — 季节 / 24 节气 / 中西节日系统的 AGH 原生半边。
 *
 * 源包宿主半边是三条 HTTP 路由族：
 *   · GET  <base>/seasonal-row-state       → 行存活信号
 *   · GET/PUT <base>/seasonal/config       → 季节配置白名单校验 + 原子落盘
 *   · GET/HEAD <base>/seasonal/assets/...  → 白名单直出 134 张 WebP 贴图
 * 浏览器半边是输入框屋檐堆积、环境粒子、屋檐道具与设置卡片。
 *
 * AGH 没有「注册宿主 HTTP 路由」这一面，也没有可脚本化的 DOM 叠层，因此：
 *   · 三条路由族 → 工具面（配置读写 / 贴图清单与字节 / 行状态）。
 *   · 日历引擎（零 DOM 依赖：24 节气太阳黄经、1900–2100 农历表、复活节 Computus、
 *     半球翻转、节日判定、预览覆盖）逐行保留在 `lib/catalog.mjs` 与 `lib/calendar.mjs`，
 *     由 `seasonal_snapshot` 暴露——这是源包真正对外产出的场景快照。
 *   · 134 张 WebP 随包发布，读取时只认清单里的 (group, festival, name) 三元组。
 *
 * 不变量（与源实现同口径）：
 *   · 配置只收四个键的枚举值；`festivalScope: "solar-only"` 与源实现一样归一为 `"off"`。
 *   · 预览覆盖必须与 festivalScope 一致，否则清空（不是报错，是源实现的裁剪语义）。
 *   · 贴图路径先查清单后拼路径，`..` / 绝对路径 / 未登记名字一律拒绝，且不落盘。
 *   · 失败不甩异常栈：工具返回 `{ content, isError: true }`，文案说明原因与出路。
 */

import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_SEASONAL_ATMOSPHERE_CONFIG,
  FESTIVALS_CATALOG,
  SEASONS_CATALOG,
  SEASONAL_PREVIEW_PRESETS,
  SOLAR_TERMS,
  normalizeSeasonalAtmosphereConfig,
  seasonalPreviewPresetsForScope,
} from './lib/catalog.mjs'
import { detectHemisphereFromTimeZone, resolveSeasonalSnapshot } from './lib/calendar.mjs'

/** TypeBox 的 kind 符号：手写 schema 也要带上它，否则宿主演不出参数形状。 */
const Kind = Symbol.for('TypeBox.Kind')

const S = {
  string: (extra = {}) => ({ [Kind]: 'String', type: 'string', ...extra }),
  boolean: () => ({ [Kind]: 'Boolean', type: 'boolean' }),
  number: () => ({ [Kind]: 'Number', type: 'number' }),
  enum: (values, extra = {}) => ({ [Kind]: 'String', type: 'string', enum: values, ...extra }),
  array: (items, extra = {}) => ({ [Kind]: 'Array', type: 'array', items, ...extra }),
  object: (properties, required = Object.keys(properties), extra = {}) => ({
    [Kind]: 'Object',
    type: 'object',
    properties,
    required,
    additionalProperties: false,
    ...extra,
  }),
}

const ASSETS_DIR = fileURLToPath(new URL('./assets', import.meta.url))
/** 源实现的白名单：单段小写文件名，只有 `.webp`。 */
const WEBP_NAME_RE = /^[a-z0-9-]+\.webp$/
const FESTIVAL_DIRS = [
  'spring-festival', 'lantern-festival', 'qingming', 'dragon-boat',
  'qixi', 'mid-autumn', 'double-ninth', 'new-year',
  'valentines', 'easter', 'halloween', 'christmas',
]
const FESTIVAL_DIR_SET = new Set(FESTIVAL_DIRS)
const ASSET_GROUPS = ['frames', 'props', 'welcome-toppers']
const ASSET_GROUP_SET = new Set(ASSET_GROUPS)
/** 单张贴图直出上限（源包最大一张远低于此值，超出即视为异常包体）。 */
const ASSET_MAX_BYTES = 4 * 1024 * 1024

const VALID_SCOPES = ['all', 'chinese', 'western', 'off']
const VALID_HEMISPHERES = ['auto', 'north', 'south']
const PREVIEW_RE = /^(?:season:(?:spring|summer|autumn|winter)|solar-term:[a-z]{4,12}|festival:[a-z-]{3,20})$/
const STORE_CONFIG = 'config'

/** 可判定的失败：工具把它翻成 `isError: true` 的文本，而不是抛栈。 */
class ToolFailure extends Error {
  constructor(message) {
    super(message)
    this.name = 'ToolFailure'
  }
}

function fail(message) {
  throw new ToolFailure(message)
}

function ok(text, structured) {
  return { content: [{ type: 'text', text }], structured }
}

function toolError(error) {
  const message = error instanceof Error ? error.message : String(error)
  return { content: [{ type: 'text', text: message }], isError: true }
}

/** 工具入口统一兜底：取消照常上抛，其余失败转成可读文本（不抛未捕获异常）。 */
async function guarded(work) {
  try {
    return await work()
  } catch (error) {
    if (error instanceof ToolFailure) return toolError(error)
    if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) throw error
    return toolError(error)
  }
}

function abortIfRequested(ctx) {
  if (ctx && ctx.signal && typeof ctx.signal.throwIfAborted === 'function') ctx.signal.throwIfAborted()
}

// ── 配置模型（宿主插件档案存储；不可用时只读工具回落到默认值）──────────────────────────

function usableStore(ctx) {
  const store = ctx && ctx.store
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') return null
  return store
}

function requireStore(ctx) {
  const store = usableStore(ctx)
  if (!store) {
    fail('插件档案存储不可用：宿主未提供 store 能力，季节配置无法保存。请确认插件已启用且宿主版本匹配；seasonal_snapshot 仍可用默认配置运行。')
  }
  return store
}

/** 存储里的值一律再过一遍白名单（可能是旧版本或手改写过的）。 */
function sanitizeConfig(raw, fallback = DEFAULT_SEASONAL_ATMOSPHERE_CONFIG) {
  const normalized = normalizeSeasonalAtmosphereConfig(raw, fallback)
  const out = {
    enabled: normalized.enabled,
    festivalScope: normalized.festivalScope,
    hemisphere: normalized.hemisphere,
    previewOverride: normalized.previewOverride,
  }
  return out
}

function readConfig(store) {
  if (!store) return { config: { ...DEFAULT_SEASONAL_ATMOSPHERE_CONFIG }, persisted: false }
  let raw = null
  try {
    raw = store.get(STORE_CONFIG)
  } catch {
    raw = null
  }
  if (raw === null || raw === undefined) {
    return { config: { ...DEFAULT_SEASONAL_ATMOSPHERE_CONFIG }, persisted: false }
  }
  return { config: sanitizeConfig(raw), persisted: true }
}

// ── 贴图清单（源路由的白名单表 → 启动清单；之后只按清单取字节）────────────────────────

let assetInventoryCache = null

function readGroupFiles(absDir, group, festival) {
  let entries = []
  try {
    entries = readdirSync(absDir, { withFileTypes: true })
  } catch {
    return []
  }
  const rows = []
  for (const entry of entries) {
    if (!entry || !entry.isFile()) continue
    const name = String(entry.name || '')
    if (!WEBP_NAME_RE.test(name)) continue
    let bytes = 0
    try {
      bytes = statSync(join(absDir, name)).size
    } catch {
      continue
    }
    rows.push({ group, festival: festival || null, name, bytes, path: festival ? `${group}/${festival}/${name}` : `${group}/${name}` })
  }
  rows.sort((a, b) => a.path.localeCompare(b.path))
  return rows
}

function assetInventory() {
  if (assetInventoryCache) return assetInventoryCache
  const rows = []
  for (const group of ['frames', 'props']) {
    rows.push(...readGroupFiles(join(ASSETS_DIR, group), group, null))
  }
  for (const festival of FESTIVAL_DIRS) {
    rows.push(...readGroupFiles(join(ASSETS_DIR, 'welcome-toppers', festival), 'welcome-toppers', festival))
  }
  assetInventoryCache = rows
  return rows
}

function findAssetRow(group, name, festival) {
  const wanted = String(name || '').trim()
  if (!wanted) fail('必须给贴图文件名，例如 spring-sakura-corner-tr.webp（先看 seasonal_assets_list）')
  if (!WEBP_NAME_RE.test(wanted)) fail('贴图名只接受单段小写文件名 + .webp：' + wanted)
  if (!ASSET_GROUP_SET.has(group)) fail('未知贴图组：' + String(group) + '（可选 frames / props / welcome-toppers）')
  if (group === 'welcome-toppers') {
    const fest = String(festival || '').trim()
    if (!FESTIVAL_DIR_SET.has(fest)) {
      fail('welcome-toppers 必须带一个已登记的节日目录：' + (fest || '(缺)'))
    }
    const hit = assetInventory().find((row) => row.group === group && row.festival === fest && row.name === wanted)
    if (!hit) fail('清单里没有这张贴图：welcome-toppers/' + fest + '/' + wanted)
    return hit
  }
  const hit = assetInventory().find((row) => row.group === group && row.festival === null && row.name === wanted)
  if (!hit) fail('清单里没有这张贴图：' + group + '/' + wanted + '（先看 seasonal_assets_list）')
  return hit
}

/** 工作区相对路径：绝对路径与点段在这里就拒掉，剩下的交给宿主文件策略。 */
function workspaceRelativePath(value) {
  const path = typeof value === 'string' ? value.trim() : ''
  if (!path) fail('必须给一个工作区内的相对文件路径')
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) fail('路径必须是工作区内的相对路径：' + path)
  if (path.split(/[\\/]/).includes('..')) fail('路径不能包含 .. 段：' + path)
  return path
}

function requireFs(ctx) {
  const fsAccess = ctx && ctx.fs
  if (!fsAccess || typeof fsAccess.write !== 'function') {
    fail('宿主没有提供工作区文件写入（ctx.fs.write），导出不可用；seasonal_asset_read 仍可返回贴图字节。')
  }
  return fsAccess
}

// ── 场景快照的裁剪视图（源包把整份快照交给浏览器渲染器，这里只给可读字段）──────────────

function pickSeason(season) {
  if (!season) return null
  return {
    id: season.id,
    nameZh: season.nameZh,
    nameEn: season.nameEn,
    accentHex: season.accentHex,
    softGlowRgba: season.softGlowRgba,
    accumulationKind: season.accumulationKind,
    accumulationLabelZh: season.accumulationLabelZh,
    accumulationLabelEn: season.accumulationLabelEn,
    particleKind: season.particleKind,
    propKind: season.propKind,
    propNameZh: season.propNameZh,
    propNameEn: season.propNameEn,
    petAccessory: season.petAccessory,
    greetingZh: season.greetingZh,
    greetingEn: season.greetingEn,
  }
}

function pickSolarTerm(term) {
  if (!term) return null
  return {
    id: term.id,
    nameZh: term.nameZh,
    nameEn: term.nameEn,
    longitudeDeg: term.longitudeDeg,
    seasonNorth: term.seasonNorth,
    poeticZh: term.poeticZh,
    poeticEn: term.poeticEn,
  }
}

function pickFestival(festival) {
  if (!festival) return null
  return {
    id: festival.id,
    culture: festival.culture,
    tone: festival.tone,
    nameZh: festival.nameZh,
    nameEn: festival.nameEn,
    accentHex: festival.accentHex,
    secondaryHex: festival.secondaryHex,
    particleKind: festival.particleKind,
    propKind: festival.propKind,
    propNameZh: festival.propNameZh,
    propNameEn: festival.propNameEn,
    propHintZh: festival.propHintZh,
    propHintEn: festival.propHintEn,
    petAccessory: festival.petAccessory,
    badgeZh: festival.badgeZh,
    badgeEn: festival.badgeEn,
    greetingZh: festival.greetingZh,
    greetingEn: festival.greetingEn,
  }
}

function parseInstant(value) {
  if (value === undefined || value === null || value === '') return new Date()
  const text = String(value).trim()
  const ms = Date.parse(text)
  if (!Number.isFinite(ms)) {
    fail('无法解析时间：' + text + '（需要 ISO 8601，例如 2026-02-17T00:30:00+08:00；留空则用当前时刻）')
  }
  return new Date(ms)
}

function checkTimeZone(value) {
  if (value === undefined || value === null || value === '') return undefined
  const text = String(value).trim()
  if (!text) return undefined
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: text }).format(new Date(0))
  } catch {
    fail('未知时区：' + text + '（需要 IANA 名称，例如 Asia/Shanghai、Europe/Berlin、Australia/Sydney）')
  }
  return text
}

/** 入参里的四个配置键 → 只收认识的键；previewOverride 的 '' 等价于 null。 */
function configPatchFromInput(input) {
  const patch = {}
  if (!input || typeof input !== 'object') return patch
  if (typeof input.enabled === 'boolean') patch.enabled = input.enabled
  if (typeof input.festivalScope === 'string' && VALID_SCOPES.includes(input.festivalScope)) {
    patch.festivalScope = input.festivalScope
  }
  if (typeof input.hemisphere === 'string' && VALID_HEMISPHERES.includes(input.hemisphere)) {
    patch.hemisphere = input.hemisphere
  }
  if (typeof input.previewOverride === 'string') {
    const text = input.previewOverride.trim()
    patch.previewOverride = text === '' ? null : text
  }
  return patch
}

function configShape() {
  return S.object(
    {
      enabled: S.boolean(),
      festivalScope: S.enum(VALID_SCOPES),
      hemisphere: S.enum(VALID_HEMISPHERES),
      previewOverride: S.string({ maxLength: 64 }),
    },
    [],
  )
}

// ── 工具面 ───────────────────────────────────────────────────────────────────────────

const readMeta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
  replay: 'safe',
  requiresApproval: 'never',
}
const writeMeta = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: false,
  replay: 'never',
}

const seasonalSnapshotTool = {
  name: 'seasonal_snapshot',
  description:
    'Resolve the seasonal scene snapshot (season, solar term, festival, lunar date, colours, prop kinds) for an instant and time zone. / 解析某一时刻的季节场景快照：季节、节气、节日、农历日期、配色与道具。',
  parameters: S.object(
    {
      at: S.string({ maxLength: 64 }),
      timeZone: S.string({ maxLength: 64 }),
      config: configShape(),
    },
    [],
  ),
  meta: readMeta,
  async execute(input, ctx) {
    abortIfRequested(ctx)
    return guarded(async () => {
      const now = parseInstant(input && input.at)
      const timeZone = checkTimeZone(input && input.timeZone)
      const stored = readConfig(usableStore(ctx))
      const patch = configPatchFromInput(input && input.config)
      const merged = normalizeSeasonalAtmosphereConfig({ ...stored.config, ...patch }, stored.config)
      const snapshot = resolveSeasonalSnapshot({ now, timeZone, config: merged })
      const payload = {
        ok: true,
        at: now.toISOString(),
        enabled: snapshot.enabled,
        active: snapshot.active,
        isPreview: snapshot.isPreview,
        timeZone: snapshot.timeZone,
        hemisphere: snapshot.hemisphere,
        localDate: snapshot.localDate,
        lunarDate: snapshot.lunarDate,
        season: pickSeason(snapshot.season),
        solarTerm: pickSolarTerm(snapshot.solarTerm),
        isSolarTermDay: snapshot.isSolarTermDay,
        festival: pickFestival(snapshot.festival),
        accentHex: snapshot.accentHex,
        secondaryHex: snapshot.secondaryHex,
        particleKind: snapshot.particleKind,
        accumulationKind: snapshot.accumulationKind,
        propKind: snapshot.propKind,
        badgeZh: snapshot.badgeZh,
        badgeEn: snapshot.badgeEn,
        greetingZh: snapshot.greetingZh,
        greetingEn: snapshot.greetingEn,
        config: merged,
        configSource: Object.keys(patch).length > 0 ? 'stored+override' : stored.persisted ? 'stored' : 'defaults',
      }
      return ok(JSON.stringify(payload, null, 2), payload)
    })
  },
}

const seasonalCatalogTool = {
  name: 'seasonal_catalog',
  description:
    'List the 4 seasons, 24 solar terms, 12 festivals and the preview presets allowed in one festival scope. / 列出 4 季、24 节气、12 节日，以及该节日范围内可用的预览预设。',
  parameters: S.object({ scope: S.enum(VALID_SCOPES) }, []),
  meta: readMeta,
  async execute(input, ctx) {
    abortIfRequested(ctx)
    return guarded(async () => {
      const scope = input && typeof input.scope === 'string' && VALID_SCOPES.includes(input.scope) ? input.scope : null
      const seasons = Object.values(SEASONS_CATALOG).map((season) => ({
        id: season.id,
        nameZh: season.nameZh,
        nameEn: season.nameEn,
        accentHex: season.accentHex,
        accumulationKind: season.accumulationKind,
        particleKind: season.particleKind,
        propKind: season.propKind,
      }))
      const terms = SOLAR_TERMS.map((term) => ({
        id: term.id,
        nameZh: term.nameZh,
        nameEn: term.nameEn,
        longitudeDeg: term.longitudeDeg,
        seasonNorth: term.seasonNorth,
      }))
      const festivals = Object.values(FESTIVALS_CATALOG)
        .filter((festival) => (scope === null || scope === 'all' ? true : scope === 'off' ? false : festival.culture === scope))
        .map((festival) => ({
          id: festival.id,
          culture: festival.culture,
          nameZh: festival.nameZh,
          nameEn: festival.nameEn,
          accentHex: festival.accentHex,
          propKind: festival.propKind,
        }))
      const presets = seasonalPreviewPresetsForScope(scope === null ? 'all' : scope).map((preset) => ({
        id: preset.id,
        group: preset.group,
        labelZh: preset.labelZh,
        labelEn: preset.labelEn,
        accentHex: preset.accentHex,
      }))
      const payload = {
        ok: true,
        scope: scope === null ? 'all' : scope,
        seasons,
        solarTerms: terms,
        festivals,
        previewPresets: presets,
        previewPresetTotal: SEASONAL_PREVIEW_PRESETS.length,
      }
      return ok(JSON.stringify(payload, null, 2), payload)
    })
  },
}

const seasonalConfigReadTool = {
  name: 'seasonal_config_read',
  description:
    'Read the persisted seasonal config (enabled, festivalScope, hemisphere, previewOverride) together with the defaults it falls back to. / 读取已持久化的季节配置，并标出回落用的默认值。',
  parameters: S.object({}),
  meta: readMeta,
  async execute(_input, ctx) {
    abortIfRequested(ctx)
    return guarded(async () => {
      const store = usableStore(ctx)
      const { config, persisted } = readConfig(store)
      const payload = {
        ok: true,
        persisted,
        storeAvailable: Boolean(store),
        config,
        defaults: { ...DEFAULT_SEASONAL_ATMOSPHERE_CONFIG },
        previewPresets: seasonalPreviewPresetsForScope(config.festivalScope).map((preset) => preset.id),
      }
      return ok(JSON.stringify(payload, null, 2), payload)
    })
  },
}

const seasonalConfigSaveTool = {
  name: 'seasonal_config_save',
  description:
    'Merge a partial seasonal config into the stored one after whitelist validation; an out-of-scope preview override is cleared instead of persisted. / 白名单校验后把部分配置合并进已存配置；越界的预览覆盖按源语义清空而不是写入。',
  parameters: S.object(
    {
      enabled: S.boolean(),
      festivalScope: S.enum(VALID_SCOPES),
      hemisphere: S.enum(VALID_HEMISPHERES),
      previewOverride: S.string({ maxLength: 64 }),
    },
    [],
  ),
  meta: writeMeta,
  async execute(input, ctx) {
    abortIfRequested(ctx)
    return guarded(async () => {
      const store = requireStore(ctx)
      const patch = configPatchFromInput(input)
      if (Object.keys(patch).length === 0) {
        fail('没有可写入的字段：请给 enabled / festivalScope / hemisphere / previewOverride 中至少一个')
      }
      if (typeof patch.previewOverride === 'string' && !PREVIEW_RE.test(patch.previewOverride)) {
        fail('预览覆盖不是合法 id：' + patch.previewOverride + '（形状为 season:<id> / solar-term:<id> / festival:<id>，用 seasonal_catalog 查可用 id）')
      }
      const outcome = store.transaction(() => {
        const current = readConfig(store).config
        const next = sanitizeConfig({ ...current, ...patch }, current)
        store.set(STORE_CONFIG, next)
        return { previous: current, next }
      })
      const previewCleared =
        Object.prototype.hasOwnProperty.call(patch, 'previewOverride') &&
        patch.previewOverride !== null &&
        outcome.next.previewOverride === null
      const payload = {
        ok: true,
        config: outcome.next,
        previous: outcome.previous,
        previewCleared,
        note: previewCleared
          ? '预览覆盖与 festivalScope 不一致（或该节日不在范围内），按源实现语义清空。'
          : '已写入插件档案存储。',
      }
      return ok(JSON.stringify(payload, null, 2), payload)
    })
  },
}

const seasonalRowStateTool = {
  name: 'seasonal_row_state',
  description:
    'Report the row signal that the source exposed as GET <base>/seasonal-row-state. / 返回源路由 seasonal-row-state 的行信号：行 id 与当前开关。',
  parameters: S.object({}),
  meta: readMeta,
  async execute(_input, ctx) {
    abortIfRequested(ctx)
    return guarded(async () => {
      const { config, persisted } = readConfig(usableStore(ctx))
      const payload = {
        ok: true,
        row: 'seasonal',
        enabled: true,
        configEnabled: config.enabled,
        persisted,
        note: 'AGH 的插件行不会被主包 prune，因此这里恒为存活；configEnabled 才是场景总开关。',
      }
      return ok(JSON.stringify(payload, null, 2), payload)
    })
  },
}

const seasonalAssetsListTool = {
  name: 'seasonal_assets_list',
  description:
    'List the bundled seasonal WebP assets (frames, props, welcome-toppers per festival) with byte sizes. / 列出随包的季节贴图（frames / props / 各节日的 welcome-toppers）与字节数。',
  parameters: S.object({ group: S.enum(ASSET_GROUPS) }, []),
  meta: readMeta,
  async execute(input, ctx) {
    abortIfRequested(ctx)
    return guarded(async () => {
      const group = input && typeof input.group === 'string' && ASSET_GROUP_SET.has(input.group) ? input.group : null
      const rows = assetInventory().filter((row) => group === null || row.group === group)
      const byGroup = {}
      for (const row of rows) {
        const key = row.festival ? `${row.group}/${row.festival}` : row.group
        byGroup[key] = (byGroup[key] || 0) + 1
      }
      const payload = {
        ok: true,
        group: group || 'all',
        count: rows.length,
        totalBytes: rows.reduce((sum, row) => sum + row.bytes, 0),
        byGroup,
        assets: rows.map((row) => ({ group: row.group, festival: row.festival, name: row.name, bytes: row.bytes })),
      }
      return ok(JSON.stringify(payload, null, 2), payload)
    })
  },
}

const seasonalAssetReadTool = {
  name: 'seasonal_asset_read',
  description:
    'Return one whitelisted bundled WebP asset as base64 with its byte size and SHA-256, replacing the source <base>/seasonal/assets route. / 以 base64 返回一张白名单贴图及其字节数与 SHA-256，替代源的 seasonal/assets 路由。',
  parameters: S.object(
    {
      group: S.enum(ASSET_GROUPS, { default: 'frames' }),
      festival: S.string({ maxLength: 32 }),
      name: S.string({ maxLength: 96, default: 'spring-sakura-corner-tr.webp' }),
    },
    [],
  ),
  meta: readMeta,
  async execute(input, ctx) {
    abortIfRequested(ctx)
    return guarded(async () => {
      const group = input && typeof input.group === 'string' ? input.group : 'frames'
      const row = findAssetRow(group, input && input.name, input && input.festival)
      if (row.bytes > ASSET_MAX_BYTES) fail('贴图超过 ' + ASSET_MAX_BYTES + ' 字节上限：' + row.path)
      const bytes = readFileSync(join(ASSETS_DIR, row.path))
      const payload = {
        ok: true,
        group: row.group,
        festival: row.festival,
        name: row.name,
        path: row.path,
        contentType: 'image/webp',
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        cacheControl: 'private, max-age=31536000, immutable',
        bytesBase64: bytes.toString('base64'),
      }
      return ok(JSON.stringify(payload, null, 2), payload)
    })
  },
}

const seasonalAssetExportTool = {
  name: 'seasonal_asset_export',
  description:
    'Copy one whitelisted bundled WebP asset into a workspace-relative path. / 把一张白名单贴图写到工作区相对路径。',
  parameters: S.object({
    group: S.enum(ASSET_GROUPS),
    festival: S.string({ maxLength: 32 }),
    name: S.string({ maxLength: 96 }),
    path: S.string({ minLength: 1, maxLength: 1024 }),
  }),
  meta: writeMeta,
  async execute(input, ctx) {
    abortIfRequested(ctx)
    return guarded(async () => {
      const fsAccess = requireFs(ctx)
      const row = findAssetRow(input && input.group, input && input.name, input && input.festival)
      const target = workspaceRelativePath(input && input.path)
      const bytes = readFileSync(join(ASSETS_DIR, row.path))
      await fsAccess.write(target, new Uint8Array(bytes))
      const payload = {
        ok: true,
        exported: row.path,
        path: target,
        bytes: bytes.length,
        contentType: 'image/webp',
      }
      return ok(JSON.stringify(payload, null, 2), payload)
    })
  },
}

export const tools = [
  seasonalSnapshotTool,
  seasonalCatalogTool,
  seasonalConfigReadTool,
  seasonalConfigSaveTool,
  seasonalRowStateTool,
  seasonalAssetsListTool,
  seasonalAssetReadTool,
  seasonalAssetExportTool,
]

// ── 插件入口 ─────────────────────────────────────────────────────────────────────────

export const name = 'agh-plugin-wallpaper-engine-seasonal'
export const inject = ['tools', 'skills']

const SKILL_PATH = fileURLToPath(new URL('./skills/wallpaper-engine-seasonal/SKILL.md', import.meta.url))

export const main = {
  name,
  inject,
  apply(ctx) {
    for (const tool of tools) ctx.tools.register(tool)
    if (ctx.skills && typeof ctx.skills.register === 'function') {
      ctx.skills.register({
        name: 'wallpaper-engine-seasonal',
        description:
          'Resolve wallpaper-engine seasonal scenes (season, 24 solar terms, festivals, lunar date) and manage the persisted seasonal config and bundled WebP assets.',
        body: readFileSync(SKILL_PATH, 'utf8'),
      })
    }
  },
}

/**
 * agh-plugin-wallpaper-engine-fonts — 字体系统的 AGH 原生半边。
 *
 * 源插件的宿主半边是两条 HTTP 路由族（`/fontsets` 与 `/system-fonts`），浏览器半边是外观页签的
 * 字体节与字体集编辑器。AGH 没有「注册宿主 HTTP 路由」这一面，也没有主包的 schema/config 服务，
 * 因此这里把两条路由族按**同一份语义**落到工具面：
 *
 *   · `/fontsets` 的七个端点（list / get / put / delete / activate / import / export）
 *     → `fontsets_*` 七个工具；落盘位置由主包 config 改为**宿主供给的插件档案存储**
 *       （`ctx.store`，能力声明 `store: true`），不再自建目录、不写文件系统。
 *   · `/system-fonts` 的清单与缓存 → `system_fonts_list`；扫描逻辑（三平台权威来源、
 *     两条腿取并集、失败才降级并标 `approximate`、超时即 kill、按字节收最后一次性解码）逐条保留。
 *   · 浏览器渲染器没有对应的 AGH 槽位，故不随包发布。
 *
 * 不变量（与源实现同口径）：
 *   · id 是单段白名单 `[A-Za-z0-9_-]{1,64}`；存储键就是 id，不存在拼接路径，也就没有穿越面。
 *   · 读不懂就拒绝并说明，不静默降级成「看起来正常」的空集（导入要求 `$schema` 逐字相符）。
 *   · 活动集不可删（先切走）；激活只认**存在**的集。
 *   · 清单里只放能安全当族名用的名字：`.` 开头的私有族、含控制符 / 引号 / 括号类破坏 CSS 的字符一律过滤。
 *   · 失败不甩成异常栈：工具返回 `{ content, isError: true }`，文案说清原因与出路。
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** TypeBox 的 kind 符号：手写 schema 也要带上它，否则宿主演不出参数形状。 */
const Kind = Symbol.for('TypeBox.Kind')

const S = {
  string: (extra = {}) => ({ [Kind]: 'String', type: 'string', ...extra }),
  boolean: () => ({ [Kind]: 'Boolean', type: 'boolean' }),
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

/** 字体集文档的版本标记（源实现用主包的 `FONTSET_SCHEMA_TAG`；主包不在本包内，标记自持）。 */
const FONTSET_SCHEMA_TAG = 'agh-fontset@1'
/** id 单段白名单：路径分隔符 / 点段 / 绝对路径连形状都过不了。 */
const FONTSET_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
/** 字体值的键：与 CSS 自定义属性同一手感的名字空间，而不是任意字符串。 */
const FONT_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/
const FONTSET_NAME_MAX = 60
const FONT_VALUE_MAX = 200
const FONTSET_KEYS_MAX = 64
const FONTSETS_MAX = 200
const FONTSET_IMPORT_MAX_BYTES = 256 * 1024

const STORE_FONTSETS = 'fontsets'
const STORE_ACTIVE = 'activeId'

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

// ── 存储模型（纯函数，全部在 `store.transaction` 的同步回调里跑）────────────────────────

function requireStore(ctx) {
  if (!ctx || !ctx.store || typeof ctx.store.get !== 'function' || typeof ctx.store.set !== 'function') {
    fail('插件档案存储不可用：宿主未提供 store 能力，字体集无法读写。请确认插件已在启用状态且宿主版本匹配。')
  }
  return ctx.store
}

function cleanName(name, fallback) {
  const text = typeof name === 'string' ? name.trim() : ''
  if (!text) return fallback
  return text.slice(0, FONTSET_NAME_MAX)
}

/** 从存储里读出的值一律再过一遍白名单（存储可能被旧版本或被手改写过）。 */
function sanitizeStoredValues(values) {
  const out = {}
  if (!values || typeof values !== 'object' || Array.isArray(values)) return out
  for (const [key, value] of Object.entries(values)) {
    if (!FONT_KEY_PATTERN.test(key)) continue
    if (typeof value !== 'string') continue
    out[key] = value.slice(0, FONT_VALUE_MAX)
  }
  return out
}

/** 读整份状态；活动 id 只认**存在**的那一份（陈旧的指针当没有活动集）。 */
function readState(store) {
  const fontsets = {}
  const raw = store.get(STORE_FONTSETS)
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [id, doc] of Object.entries(raw)) {
      if (!FONTSET_ID_PATTERN.test(id)) continue
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue
      fontsets[id] = { name: cleanName(doc.name, id), values: sanitizeStoredValues(doc.values) }
      if (Object.keys(fontsets).length >= FONTSETS_MAX) break
    }
  }
  const activeRaw = store.get(STORE_ACTIVE)
  const active = typeof activeRaw === 'string' && fontsets[activeRaw] ? activeRaw : null
  return { fontsets, active }
}

function assertId(id) {
  const text = typeof id === 'string' ? id.trim() : ''
  if (!FONTSET_ID_PATTERN.test(text)) {
    fail('字体集 id 只能用英文字母、数字、下划线和连字符，长度 1–64，且必须是单段名称：' + JSON.stringify(String(id ?? '')))
  }
  return text
}

/** 工具入参的键值对 → 值表（严格：坏键直接拒绝并点名，不静默丢弃）。 */
function entriesToValues(entries) {
  const values = {}
  const list = Array.isArray(entries) ? entries : []
  for (const entry of list) {
    const key = typeof entry?.key === 'string' ? entry.key.trim() : ''
    if (!FONT_KEY_PATTERN.test(key)) {
      fail('字体值的键不合法（字母开头，只含字母、数字、下划线、点、连字符，最长 64）：' + JSON.stringify(key))
    }
    const raw = typeof entry?.value === 'string' ? entry.value : ''
    if (raw.length > FONT_VALUE_MAX) {
      fail('字体值过长（上限 ' + FONT_VALUE_MAX + ' 字符）：' + key)
    }
    values[key] = raw.trim()
  }
  if (Object.keys(values).length > FONTSET_KEYS_MAX) {
    fail('一个字体集最多 ' + FONTSET_KEYS_MAX + ' 个字体值')
  }
  return values
}

/** 文档里的 values 也是自由对象：坏键一律拒绝（导入是用户显式动作，静默丢键会像“导入成功”）。 */
function documentValuesToValues(values) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    fail('字体集文档缺少 values 对象')
  }
  const entries = Object.entries(values).map(([key, value]) => ({ key, value }))
  return entriesToValues(entries)
}

/** 取一个未被占用的 id：`<base>`、`<base>-2` …（导入不覆盖已有集，也不改随包内容）。 */
function freeFontSetId(fontsets, wanted) {
  const base = FONTSET_ID_PATTERN.test(String(wanted ?? '')) ? String(wanted) : 'imported'
  const taken = new Set(Object.keys(fontsets))
  if (!taken.has(base)) return base
  for (let i = 2; i <= FONTSETS_MAX; i += 1) {
    const id = (base + '-' + i).slice(0, 64)
    if (FONTSET_ID_PATTERN.test(id) && !taken.has(id)) return id
  }
  return null
}

function toListRow(fontsets, active) {
  return Object.keys(fontsets)
    .sort()
    .slice(0, FONTSETS_MAX)
    .map((id) => ({
      id,
      name: fontsets[id].name,
      active: id === active,
      keys: Object.keys(fontsets[id].values).length,
    }))
}

function toDocument(id, doc) {
  return { $schema: FONTSET_SCHEMA_TAG, id, name: doc.name, values: { ...doc.values } }
}

// ── 本机字体清单（源 `/system-fonts` 路由的扫描与缓存，逐条保留）────────────────────────

/** 权威扫描的成功结果新鲜期：字体装删不频繁，一次扫描摊到一周可接受。 */
const SYSTEM_FONTS_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** 失败的负缓存期：否则每次调用都重起 powershell / system_profiler（单次最长 25–50s）。 */
const SYSTEM_FONTS_FAIL_TTL_MS = 5 * 60 * 1000
const FONT_SCAN_TIMEOUT_MS = 25000
const FONT_SCAN_MAX_BYTES = 16 * 1024 * 1024
const SYSTEM_FONTS_MAX = 2000
const FONT_DIR_MAX_DEPTH = 3
const FONT_DIR_MAX_FILES = 4000

/**
 * 族名的可用性：进得去清单的名字，面板就能安全变成字体族键。
 * 过滤 `.` 开头的私有族，以及含控制符 / 引号 / 括号 / 分号 / 反斜杠（会破坏 CSS 字体族写法）的名字。
 */
function isUsableFamilyName(name) {
  if (typeof name !== 'string') return false
  const text = name.trim()
  if (!text || text.length > 128) return false
  if (text.startsWith('.')) return false
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f"'`\\(){}[\];]/.test(text)) return false
  return true
}

/** 按平台给**权威来源**（绝对路径优先 —— 打包运行时的 PATH 不保证含 /usr/sbin）。可有多条。 */
function authoritativeSources(platform) {
  if (platform === 'darwin') {
    const bin = existsSync('/usr/sbin/system_profiler') ? '/usr/sbin/system_profiler' : 'system_profiler'
    // 两条腿并行：本地化族名（system_profiler）与 CoreText 的规范英文族名取并集。
    return [
      { source: 'system_profiler', cmd: bin, args: ['SPFontsDataType', '-json', '-detailLevel', 'mini'], parse: parseMacFonts },
      {
        source: 'coretext',
        cmd: 'osascript',
        args: [
          '-l', 'JavaScript', '-e',
          'ObjC.import("CoreText");'
          + 'const arr=$.CTFontManagerCopyAvailableFontFamilyNames();'
          + 'const n=$.CFArrayGetCount(arr);'
          + 'const out=[];'
          + 'for(let i=0;i<n;i++)out.push(ObjC.unwrap(ObjC.castRefToObject($.CFArrayGetValueAtIndex(arr,i))));'
          + 'out.join("\\n");',
        ],
        parse: parseLineFamilies,
      },
    ]
  }
  if (platform === 'win32') {
    return [{
      source: 'powershell-fonts',
      cmd: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command',
        // 钉死写往 stdout 的编码：管道重定向时 PS 5.1 按 OEM 代码页写，本侧按 UTF-8 解 ⇒ 中文名全变 U+FFFD。
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; '
        + 'Add-Type -AssemblyName System.Drawing; '
        + '(New-Object System.Drawing.Text.InstalledFontCollection).Families | ForEach-Object { $_.Name }'],
      parse: parseLineFamilies,
    }]
  }
  if (platform === 'linux' || platform === 'freebsd' || platform === 'openbsd') {
    return [{ source: 'fc-list', cmd: 'fc-list', args: ['--format=%{family}\\n'], parse: parseFcList }]
  }
  return []
}

/** 非权威来源（只有 Windows 有）：注册表值名是「字体名」不是族名 ⇒ 结果标 approximate。 */
function fallbackSources(platform) {
  if (platform === 'win32') {
    return [{
      source: 'registry',
      cmd: 'reg.exe',
      args: ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts'],
      parse: parseWindowsFontRegistry,
    }]
  }
  return []
}

// ── 纯解析（每个只吃文本、只吐族名数组）──────────────────────────────────────────────

/** macOS `system_profiler … -json`：族名在 `typefaces[].family`，不是条目自己的 `_name`。 */
function parseMacFonts(text) {
  let doc
  try { doc = JSON.parse(String(text || '')) } catch { return [] }
  const list = doc && Array.isArray(doc.SPFontsDataType) ? doc.SPFontsDataType : null
  if (!list) return []
  const out = []
  for (const item of list) {
    const faces = item && Array.isArray(item.typefaces) ? item.typefaces : []
    for (const face of faces) {
      if (face && typeof face.family === 'string') out.push(face.family)
    }
  }
  return out
}

/** `fc-list --format=%{family}\n`：一行一个字体，族名可用逗号给多个别名。 */
function parseFcList(text) {
  const out = []
  for (const line of String(text || '').split(/\r?\n/)) {
    for (const name of line.split(',')) out.push(name)
  }
  return out
}

/** 一行一个族名（PowerShell 的 `$_.Name` 输出就是这个形状）。 */
function parseLineFamilies(text) {
  return String(text || '').split(/\r?\n/)
}

/** Windows 注册表 `Fonts` 键的 `reg query` 输出：取值名并摘掉 `(TrueType)` 之类后缀。 */
function parseWindowsFontRegistry(text) {
  const out = []
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || /^HKEY/i.test(line)) continue
    const match = line.match(/^(.*?)\s+REG_\w+\s+/)
    if (!match) continue
    out.push(match[1].replace(/\s*\((?:TrueType|OpenType|Type 1|All res)\)\s*$/i, ''))
  }
  return out
}

/** 文件名里常见的字重 / 字形词（降级路径把它们从文件名尾部摘掉换算族名）。 */
const FONT_STYLE_WORDS = [
  'thin', 'extralight', 'ultralight', 'light', 'book', 'regular', 'normal', 'medium',
  'semibold', 'demibold', 'demib', 'bold', 'extrabold', 'ultrabold', 'black', 'heavy',
  'italic', 'oblique', 'condensed', 'narrow', 'expanded', 'wide', 'retina',
]
const FONT_FILE_RE = /\.(ttf|otf|ttc|dfont)$/i

/** 文件名 → 族名（降级用：只做「去扩展名 + 摘掉尾部字重词」两件确定的事）。 */
function familyFromFileName(fileName) {
  const base = String(fileName || '').replace(FONT_FILE_RE, '')
  const parts = base.split(/[-_,]/)
  while (parts.length > 1 && FONT_STYLE_WORDS.includes(parts[parts.length - 1].toLowerCase())) parts.pop()
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

/** 按平台列出字体目录（降级路径用；不存在的一律跳过）。 */
function fontDirs(platform, home) {
  const dirs = []
  if (platform === 'darwin') {
    dirs.push('/System/Library/Fonts', '/System/Library/Fonts/Supplemental', '/Library/Fonts',
      join(home, 'Library', 'Fonts'))
  } else if (platform === 'win32') {
    const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
    dirs.push(join(root, 'Fonts'))
    const local = process.env.LOCALAPPDATA
    if (local) dirs.push(join(local, 'Microsoft', 'Windows', 'Fonts'))
  } else {
    dirs.push('/usr/share/fonts', '/usr/local/share/fonts', join(home, '.fonts'),
      join(home, '.local', 'share', 'fonts'))
  }
  return dirs
}

/** 递归收集字体文件名（有界：深度与文件数都封顶）。 */
function collectFontFiles(dirs, depth, files) {
  if (depth > FONT_DIR_MAX_DEPTH || files.length >= FONT_DIR_MAX_FILES) return files
  for (const dir of dirs) {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (files.length >= FONT_DIR_MAX_FILES) return files
      const abs = join(dir, entry.name)
      if (typeof entry.isDirectory === 'function' && entry.isDirectory()) {
        collectFontFiles([abs], depth + 1, files)
      } else if (typeof entry.isFile === 'function' && entry.isFile() && FONT_FILE_RE.test(entry.name)) {
        files.push(entry.name)
      }
    }
  }
  return files
}

/** 名字数组 → 干净清单：去空白、丢不可用的名字、去重、按本地口径排序。 */
function normalizeFamilies(names) {
  const seen = new Set()
  const out = []
  for (const raw of Array.isArray(names) ? names : []) {
    const name = typeof raw === 'string' ? raw.trim() : ''
    if (!isUsableFamilyName(name)) continue
    const dedupe = name.toLowerCase()
    if (seen.has(dedupe)) continue
    seen.add(dedupe)
    out.push(name)
    if (out.length >= SYSTEM_FONTS_MAX) break
  }
  out.sort((a, b) => a.localeCompare(b))
  return out
}

/** 默认子进程执行器：有超时、有输出上限、超时即 kill；输出按字节收、最后一次性解码。 */
function defaultRun(cmd, args) {
  return new Promise((done) => {
    let child = null
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    } catch (error) {
      done({ ok: false, stdout: '', error: String((error && error.message) || error) })
      return
    }
    const chunks = []
    let bytes = 0
    let settled = false
    let overflow = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      done(result)
    }
    const timer = setTimeout(() => {
      // pid 未落地时 kill() 会同步挂死事件循环（spawn 失败那条路），先判 pid。
      if (child.pid !== undefined) { try { child.kill('SIGKILL') } catch { /* 已经退出 */ } }
      finish({ ok: false, stdout: '', error: 'timeout' })
    }, FONT_SCAN_TIMEOUT_MS)
    if (timer && typeof timer.unref === 'function') timer.unref()
    child.stdout.on('data', (buf) => {
      if (overflow) return
      bytes += buf.length
      if (bytes > FONT_SCAN_MAX_BYTES) { overflow = true; return }
      chunks.push(buf)
    })
    child.on('error', (error) => finish({ ok: false, stdout: '', error: String((error && error.message) || error) }))
    child.on('close', (code) => {
      if (overflow) { finish({ ok: false, stdout: '', error: 'too-large' }); return }
      finish({ ok: code === 0, stdout: Buffer.concat(chunks).toString('utf8'), error: code === 0 ? '' : 'exit ' + code })
    })
  })
}

/** 跑一条来源：命令失败 / 输出为空 / 解析抛错都返 null。 */
async function runSource(source, run, now) {
  let result
  try { result = await run(source.cmd, source.args) } catch (error) {
    result = { ok: false, stdout: '', error: String((error && error.message) || error) }
  }
  if (!result || !result.ok || !result.stdout) return null
  let families
  try { families = source.parse(result.stdout) } catch { return null }
  return { source: source.source, families, at: now() }
}

/**
 * 扫一次本机字体：① 权威来源并行、名字取并集；② Windows 注册表（标 approximate）；
 * ③ 按文件名推（标 approximate）。空清单是「真的一个都没读到」，不是错误。
 */
async function collectSystemFonts(deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const platform = typeof d.platform === 'string' ? d.platform : process.platform
  const run = typeof d.run === 'function' ? d.run : defaultRun
  const home = typeof d.home === 'string' && d.home ? d.home : homedir()
  const now = typeof d.now === 'function' ? d.now : Date.now

  const authoritative = await Promise.all(authoritativeSources(platform).map((s) => runSource(s, run, now)))
  const merged = []
  const used = []
  let scannedAt = 0
  for (const result of authoritative) {
    if (!result) continue
    merged.push(...result.families)
    used.push(result.source)
    if (result.at > scannedAt) scannedAt = result.at
  }
  const fonts = normalizeFamilies(merged)
  if (fonts.length) {
    return { fonts, source: used.join('+'), approximate: false, scannedAt: scannedAt || now() }
  }

  for (const source of fallbackSources(platform)) {
    const result = await runSource(source, run, now)
    if (!result) continue
    const families = normalizeFamilies(result.families)
    if (families.length) return { fonts: families, source: result.source, approximate: true, scannedAt: result.at }
  }

  const scanDirs = Array.isArray(d.dirs) ? d.dirs : fontDirs(platform, home)
  const files = collectFontFiles(scanDirs, 0, [])
  const fallback = files.map((file) => familyFromFileName(file))
  return { fonts: normalizeFamilies(fallback), source: 'file-names', approximate: true, scannedAt: now() }
}

/** 进程内缓存：清单冷扫描很贵，这里只做内存缓存（工具保持只读，不往档案存储写缓存）。 */
let fontCache = null
let fontScanInFlight = null

async function listSystemFonts(refresh) {
  const now = Date.now()
  const cached = fontCache
  const fresh = cached && !Number.isFinite(cached.failedAt)
    && now - Number(cached.scannedAt || 0) < SYSTEM_FONTS_TTL_MS
  if (!refresh && fresh) {
    return { ...cached, stale: false }
  }
  if (!refresh && cached && Number.isFinite(cached.failedAt) && now - cached.failedAt < SYSTEM_FONTS_FAIL_TTL_MS) {
    return { ...cached, stale: false, retryAfterMs: Math.max(0, SYSTEM_FONTS_FAIL_TTL_MS - (now - cached.failedAt)) }
  }
  // 过期但手里有旧值：先回旧值并标 stale，同时在后台重扫（下一次调用就是新值）。
  if (!refresh && cached && Array.isArray(cached.fonts) && cached.fonts.length) {
    scanSystemFonts().catch(() => { /* 后台重扫失败不影响这次应答 */ })
    return { ...cached, stale: true }
  }
  const got = await scanSystemFonts()
  return { ...got, stale: false }
}

function scanSystemFonts() {
  if (!fontScanInFlight) {
    fontScanInFlight = collectSystemFonts()
      .then((got) => {
        if (got.fonts.length) fontCache = got
        else if (Number.isFinite(got.scannedAt) && got.scannedAt > 0) fontCache = got
        return got
      })
      .catch((error) => {
        const why = String((error && error.message) || error)
        const failed = { fonts: [], source: 'none', approximate: false, scannedAt: 0, failedAt: Date.now(), error: why }
        fontCache = failed
        return failed
      })
      .finally(() => { fontScanInFlight = null })
  }
  return fontScanInFlight
}

// ── 工具面 ───────────────────────────────────────────────────────────────────────────

const ID_PROP = S.string({ minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' })
const ENTRY_SCHEMA = S.object({ key: S.string({ minLength: 1, maxLength: 64 }), value: S.string({ maxLength: FONT_VALUE_MAX }) })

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
const destructiveMeta = {
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  isOpenWorld: false,
  replay: 'never',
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
  if (!ctx || !ctx.fs || typeof ctx.fs.read !== 'function' || typeof ctx.fs.write !== 'function') {
    fail('宿主没有提供工作区文件访问（ctx.fs），导入 / 导出不可用。其余字体集工具不受影响。')
  }
  return ctx.fs
}

const fontsetsListTool = {
  name: 'fontsets_list',
  description: 'List stored wallpaper-engine font sets with the active one flagged. / 列出已保存的字体集并标出活动字体集。',
  parameters: S.object({}),
  meta: readMeta,
  async execute(_input, ctx) {
    abortIfRequested(ctx)
    return guarded(async () => {
      const store = requireStore(ctx)
      const { fontsets, active } = readState(store)
      const rows = toListRow(fontsets, active)
      return ok(JSON.stringify({ active, count: rows.length, fontsets: rows }, null, 2), {
        active, count: rows.length, fontsets: rows,
      })
    })
  },
}

const fontsetsReadTool = {
  name: 'fontsets_read',
  description: 'Read one font set by id, including its font values. / 按 id 读取一份字体集及其字体值。',
  parameters: S.object({ id: ID_PROP }),
  meta: readMeta,
  async execute(input, ctx) {
    abortIfRequested(ctx)
    return guarded(async () => {
      const store = requireStore(ctx)
      const id = assertId(input.id)
      const { fontsets, active } = readState(store)
      const doc = fontsets[id]
      if (!doc) fail('没有这个字体集：' + id + '（先用 fontsets_list 看现有 id）')
      const document = toDocument(id, doc)
      return ok(JSON.stringify({ ...document, active: id === active }, null, 2), { ...document, active: id === active })
    })
  },
}

const fontsetsSaveTool = {
  name: 'fontsets_save',
  description: 'Create or overwrite a font set from key/value font entries; the first saved set becomes active. / 用键值对新建或覆盖字体集，第一份保存的自动成为活动集。',
  parameters: S.object({
    id: ID_PROP,
    name: S.string({ maxLength: FONTSET_NAME_MAX }),
    entries: S.array(ENTRY_SCHEMA, { maxItems: FONTSET_KEYS_MAX }),
  }),
  meta: writeMeta,
  async execute(input, ctx) {
    abortIfRequested(ctx)
    return guarded(async () => {
      const store = requireStore(ctx)
      const id = assertId(input.id)
      const values = entriesToValues(input.entries)
      const outcome = store.transaction(() => {
        const state = readState(store)
        if (!state.fontsets[id] && Object.keys(state.fontsets).length >= FONTSETS_MAX) {
          fail('字体集数量已达上限 ' + FONTSETS_MAX)
        }
        const created = !state.fontsets[id]
        const name = cleanName(input.name, state.fontsets[id] ? state.fontsets[id].name : id)
        state.fontsets[id] = { name, values }
        store.set(STORE_FONTSETS, state.fontsets)
        let active = state.active
        if (!active) {
          active = id
          store.set(STORE_ACTIVE, active)
        }
        return { created, name, active }
      })
      const document = toDocument(id, { name: outcome.name, values })
      const payload = { ok: true, created: outcome.created, active: outcome.active, ...document }
      return ok(JSON.stringify(payload, null, 2), payload)
    })
  },
}

const fontsetsDeleteTool = {
  name: 'fontsets_delete',
  description: 'Delete a stored font set. The active set must be switched away first. / 删除一份字体集；活动字体集必须先切走。',
  parameters: S.object({ id: ID_PROP }),
  meta: destructiveMeta,
  async execute(input, ctx) {
    abortIfRequested(ctx)
    return guarded(async () => {
      const store = requireStore(ctx)
      const id = assertId(input.id)
      const outcome = store.transaction(() => {
        const state = readState(store)
        if (!state.fontsets[id]) fail('没有这个字体集：' + id)
        if (state.active === id) fail('不能删除正在使用的字体集（' + id + '）：请先用 fontsets_activate 切到另一份')
        delete state.fontsets[id]
        store.set(STORE_FONTSETS, state.fontsets)
        return { removed: id, remaining: Object.keys(state.fontsets).length }
      })
      return ok(JSON.stringify({ ok: true, ...outcome }), { ok: true, ...outcome })
    })
  },
}

const fontsetsActivateTool = {
  name: 'fontsets_activate',
  description: 'Make one stored font set the active set. / 把一份已保存的字体集设为活动字体集。',
  parameters: S.object({ id: ID_PROP }),
  meta: writeMeta,
  async execute(input, ctx) {
    abortIfRequested(ctx)
    return guarded(async () => {
      const store = requireStore(ctx)
      const id = assertId(input.id)
      const outcome = store.transaction(() => {
        const state = readState(store)
        if (!state.fontsets[id]) fail('没有这个字体集：' + id + '（不能把外观切到说不清的状态）')
        store.set(STORE_ACTIVE, id)
        return { active: id, name: state.fontsets[id].name, keys: Object.keys(state.fontsets[id].values).length }
      })
      const payload = { ok: true, ...outcome }
      return ok(JSON.stringify(payload, null, 2), payload)
    })
  },
}

const fontsetsImportTool = {
  name: 'fontsets_import',
  description: 'Import a font-set document from a workspace JSON file, picking a free id. / 从工作区 JSON 文件导入字体集文档，自动挑一个未占用的 id。',
  parameters: S.object({ path: S.string({ minLength: 1, maxLength: 1024 }) }),
  meta: writeMeta,
  async execute(input, ctx) {
    abortIfRequested(ctx)
    return guarded(async () => {
      const store = requireStore(ctx)
      const fsAccess = requireFs(ctx)
      const path = workspaceRelativePath(input.path)
      const bytes = await fsAccess.read(path)
      const buffer = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || [])
      if (buffer.length > FONTSET_IMPORT_MAX_BYTES) fail('字体集文件超过 ' + FONTSET_IMPORT_MAX_BYTES + ' 字节上限：' + path)
      let parsed
      try {
        parsed = JSON.parse(new TextDecoder().decode(buffer))
      } catch {
        fail('文件不是合法的 JSON：' + path)
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('字体集文件必须是一个 JSON 对象：' + path)
      if (parsed.$schema !== FONTSET_SCHEMA_TAG) {
        fail('无法读取的字体集版本（需要 $schema = ' + FONTSET_SCHEMA_TAG + '）：' + path)
      }
      const values = documentValuesToValues(parsed.values)
      const outcome = store.transaction(() => {
        const state = readState(store)
        const id = freeFontSetId(state.fontsets, parsed.id)
        if (!id) fail('字体集数量已达上限 ' + FONTSETS_MAX)
        const name = cleanName(parsed.name, id)
        state.fontsets[id] = { name, values }
        store.set(STORE_FONTSETS, state.fontsets)
        return { id, name, active: state.active, count: Object.keys(values).length }
      })
      const payload = { ok: true, imported: outcome.id, name: outcome.name, keys: outcome.count, active: outcome.active }
      return ok(JSON.stringify(payload, null, 2), payload)
    })
  },
}

const fontsetsExportTool = {
  name: 'fontsets_export',
  description: 'Write one font set to a workspace JSON file as a shareable document. / 把一份字体集写成可分享的工作区 JSON 文件。',
  parameters: S.object({ id: ID_PROP, path: S.string({ minLength: 1, maxLength: 1024 }) }),
  meta: writeMeta,
  async execute(input, ctx) {
    abortIfRequested(ctx)
    return guarded(async () => {
      const store = requireStore(ctx)
      const fsAccess = requireFs(ctx)
      const id = assertId(input.id)
      const path = workspaceRelativePath(input.path)
      const { fontsets } = readState(store)
      const doc = fontsets[id]
      if (!doc) fail('没有这个字体集：' + id)
      const text = JSON.stringify(toDocument(id, doc), null, 2) + '\n'
      await fsAccess.write(path, text)
      const payload = { ok: true, exported: id, path, bytes: Buffer.byteLength(text) }
      return ok(JSON.stringify(payload, null, 2), payload)
    })
  },
}

const systemFontsListTool = {
  name: 'system_fonts_list',
  description: 'List local font family names with source and approximation flags; pass refresh to rescan. / 列出本机字体族名并标明来源与是否近似；refresh 强制重扫。',
  parameters: S.object({ refresh: S.boolean() }),
  meta: readMeta,
  async execute(input, ctx) {
    abortIfRequested(ctx)
    const got = await listSystemFonts(input.refresh === true)
    const okNow = got.fonts.length > 0
    const payload = {
      ok: okNow,
      fonts: got.fonts,
      approximate: got.approximate === true,
      source: got.source || '',
      scannedAt: got.scannedAt || 0,
      stale: got.stale === true,
      ...(okNow ? {} : { error: got.error || 'no-fonts' }),
      ...(Number.isFinite(got.retryAfterMs) ? { retryAfterMs: got.retryAfterMs } : {}),
    }
    return ok(JSON.stringify(payload, null, 2), payload)
  },
}

export const tools = [
  fontsetsListTool,
  fontsetsReadTool,
  fontsetsSaveTool,
  fontsetsDeleteTool,
  fontsetsActivateTool,
  fontsetsImportTool,
  fontsetsExportTool,
  systemFontsListTool,
]

// ── 插件入口 ─────────────────────────────────────────────────────────────────────────

export const name = 'agh-plugin-wallpaper-engine-fonts'
export const inject = ['tools', 'skills']

const SKILL_PATH = fileURLToPath(new URL('./skills/wallpaper-engine-fonts/SKILL.md', import.meta.url))

export const main = {
  name,
  inject,
  apply(ctx) {
    for (const tool of tools) ctx.tools.register(tool)
    if (ctx.skills && typeof ctx.skills.register === 'function') {
      ctx.skills.register({
        name: 'wallpaper-engine-fonts',
        description: 'Manage wallpaper-engine font sets and read the local font inventory through the font tools.',
        body: readFileSync(SKILL_PATH, 'utf8'),
      })
    }
  },
}


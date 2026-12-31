// Agnes 社区插件：WorkBuddy 连接器。
//
// 源包（外部 harness 的 bundle 插件）做了四件宿主层的事：注册两个模型供应商
// 路由（国内版 / 国际版）、接管 web_search、往设置面板与输入框注入界面、以及
// 一堆本机 CLI 诊断命令。Agnes 这一侧没有模型路由与客户端界面的等价接缝，
// 因此本次移植只取能独立成立的那一层：
//
//   - tools：`workbuddy_status`（本机登录态与区域体检，纯本地只读）、
//     `workbuddy_models`（读上游模型目录与积分倍率）、
//     `workbuddy_credits`（只读余额）、`workbuddy_checkin`（默认只读签到状态，
//     claim=true 才真正签到）。
//   - skills：`workbuddy-connection`，写清登录态从哪来、区域怎么选、哪些能力没移植。
//
// 所有失败都以可读文本返回（凭据缺失、文件被加密、上游 401/403/429/6004、
// 网络不可达都各有对应说明），不抛出未捕获异常；本地工具不发起网络请求。

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadCredential, describeCredential, probeAuthDirs, regionOf as credentialRegion } from './lib/credentials.mjs'
import {
  CN_CHAT_BASE,
  CN_BILLING_BASE,
  GLOBAL_BASE,
  claimCheckin,
  fetchCatalogWithFallback,
  fetchCheckinStatus,
  fetchCredits,
  generateImage,
  generateVideo,
  pickVideoModel,
} from './lib/upstream.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const here = path.dirname(fileURLToPath(import.meta.url))
const SKILL_BODY = readFileSync(path.join(here, 'SKILL.md'), 'utf8')

const PLUGIN_VERSION = '5.43.13'
const DEFAULT_TIMEOUT_MS = 20_000

/** 每次 apply 的配置；工具在调用时读取，不在注册时固化。 */
const pluginConfig = Object.create(null)

function booleanSchema(description) {
  return { [Kind]: 'Boolean', type: 'boolean', description }
}

function booleanProp() {
  return { [Kind]: 'Boolean', type: 'boolean' }
}

function stringList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item !== '') : undefined
}

function stringProp(description) {
  return { [Kind]: 'String', type: 'string', ...description ? { description } : {} }
}

function objectSchema(properties = {}, required = []) {
  return { [Kind]: 'Object', type: 'object', properties, required, additionalProperties: false }
}

/** 从上游目录里挑第一个媒体模型；目录读不到时返回 undefined，由调用方报错。 */
/**
 * 按能力标签选图片模型（源仓库 pickMediaModel）：要改图就在 `image-to-image`
 * 组里选，否则在 `text-to-image` 组里选。标签来自目录，不从 id 子串猜。
 */
export function pickImageModel(rows, requested, tag = 'text-to-image') {
  const group = rows.filter((row) => Array.isArray(row.tags) && row.tags.includes(tag))
  if (requested !== undefined && requested !== '') {
    const found = group.find((row) => row.id === requested)
    if (found !== undefined) return found
    const known = group.map((row) => row.id).join(', ')
    const error = new Error(`目录里没有 ${tag} 模型「${requested}」。可用：${known === '' ? '（空）' : known}`)
    error.invalidArgs = true
    throw error
  }
  return group[0]
}

async function firstMediaModel(credential, images) {
  const catalog = await fetchCatalogWithFallback(credential, { timeoutMs: timeoutMs() })
  if (!catalog.ok) return undefined
  const wantEdit = Array.isArray(images) && images.length > 0
  const rows = catalog.rows.filter((row) => Array.isArray(row.tags) && row.tags.some((tag) => /image/i.test(tag)))
  try {
    return pickImageModel(rows, undefined, wantEdit ? 'image-to-image' : 'text-to-image')?.id
  } catch {
    return undefined
  }
}

/**
 * 按能力标签选视频模型：有首尾帧或参考素材就找 `image-to-video` 组，否则找
 * `text-to-video` 组。标签来自目录（`rows[].tags`），不是从 id 猜的。
 */
async function selectVideoModel(credential, requested, needsImageInput) {
  const tag = needsImageInput ? 'image-to-video' : 'text-to-video'
  const catalog = await fetchCatalogWithFallback(credential, { timeoutMs: timeoutMs() })
  if (!catalog.ok) {
    if (requested !== undefined && requested !== '') return { model: requested, videoGeneration: undefined, degraded: catalog.text }
    return { error: `读不到模型目录，无法按能力标签选视频模型：${catalog.text}` }
  }
  const media = catalog.rows.filter((row) => Array.isArray(row.tags) && row.tags.some((item) => /video/i.test(item)))
  try {
    const picked = pickVideoModel(media, requested, tag)
    return { model: picked.id, videoGeneration: picked.videoGeneration }
  } catch (error) {
    return { error: error.message }
  }
}

function cliBridgeEnabled() {
  if (pluginConfig?.cliBridge?.enabled === true) return true
  return String(process.env['WORKBUDDY_CLI_BRIDGE'] ?? '') === '1'
}

/** 把任务交给本机 CodeBuddy CLI；缺席时给出可读的安装提示，不抛出未捕获异常。 */
async function runCodebuddyCli(prompt, cwd) {
  const { spawn } = await import('node:child_process')
  const bin = typeof pluginConfig?.cliBridge?.bin === 'string' && pluginConfig.cliBridge.bin !== ''
    ? pluginConfig.cliBridge.bin
    : 'codebuddy'
  return await new Promise((resolve) => {
    const child = spawn(bin, ['-p', prompt], { cwd: cwd ?? process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => {
      resolve(fail(error?.code === 'ENOENT'
        ? `找不到 CodeBuddy CLI（${bin}）。先安装它，或在 config.cliBridge.bin 里写可执行文件路径。`
        : `启动 ${bin} 失败：${error?.message ?? String(error)}`))
    })
    child.on('close', (code) => {
      const text = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n').slice(0, 8000)
      if (code === 0) resolve(ok(text === '' ? 'CLI 已结束，没有输出。' : text))
      else resolve(fail(`CLI 退出码 ${code}。\n${text === '' ? '（无输出）' : text}`))
    })
  })
}

function ok(text) {
  return { content: [{ type: 'text', text }] }
}

function fail(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

function timeoutMs() {
  const configured = Number(pluginConfig.requestTimeoutMs)
  return Number.isFinite(configured) && configured >= 1000 ? configured : DEFAULT_TIMEOUT_MS
}

/** 取凭据；失败时返回一句可直接给用户看的文本。 */
function credentialOrText() {
  const loaded = loadCredential({ authFile: pluginConfig.authFile })
  if (loaded.credential) return { credential: loaded.credential }
  const error = loaded.error ?? { kind: 'missing', detail: '没有找到 WorkBuddy 登录态' }
  const probed = Array.isArray(loaded.probed) ? loaded.probed : []
  const lines = [
    `读不到 WorkBuddy 登录态：${error.detail}`,
    `平台：${process.platform}`,
    '已探测的目录（顺序即优先级）：',
  ]
  if (probed.length === 0) lines.push('  （该平台没有默认目录）')
  for (const item of probed) lines.push(`  ${item.exists ? '✓' : '·'} ${item.dir}`)
  lines.push('', '修复方式：在 WorkBuddy 桌面端保持登录并重启 Agnes；'
    + '或者把 config.authFile（也可用环境变量 WORKBUDDY_AUTH_FILE）指向一份明文登录态文件的完整路径。')
  return { text: lines.join('\n') }
}

function expiryLine(credential) {
  if (!credential.expiresAtMs) return '有效期：上游文档没有写明（无法判断是否已过期，上游会在调用时告诉你）'
  const leftMs = credential.expiresAtMs - Date.now()
  const iso = new Date(credential.expiresAtMs).toISOString()
  if (leftMs <= 0) return `有效期：已于 ${iso} 过期，需要重新登录桌面端`
  const left = leftMs >= 3_600_000
    ? `约 ${Math.floor(leftMs / 3_600_000)} 小时`
    : `约 ${Math.max(1, Math.floor(leftMs / 60_000))} 分钟`
  return `有效期：${iso}（还剩${left}）`
}

async function statusText() {
  const loaded = loadCredential({ authFile: pluginConfig.authFile })
  const probed = Array.isArray(loaded.probed)
    ? loaded.probed
    : probeAuthDirs({ override: pluginConfig.authFile }).probed
  const lines = [
    'WorkBuddy 连接器 · 本机体检（只读，无网络请求）',
    `插件版本：${PLUGIN_VERSION}`,
    `平台：${process.platform} · Node ${process.versions.node}`,
    '',
    '登录态探测（顺序即优先级）：',
  ]
  if (probed.length === 0) lines.push('  （该平台没有默认目录：设置 config.authFile 指向登录态文件）')
  for (const item of probed) lines.push(`  ${item.exists ? '✓ 命中' : '· 未命中'} ${item.file}`)

  if (loaded.credential) {
    const credential = loaded.credential
    const region = credentialRegion(credential.domain)
    lines.push('', `账号：${describeCredential(credential)}`)
    lines.push(`区域：${region === 'global' ? '国际版（workbuddy.ai 网关）' : '国内版（codebuddy.cn 计费 / copilot.tencent.com 聊天）'}`)
    lines.push(expiryLine(credential))
    if (credential.enterpriseId) lines.push('账号类型：企业成员（积分走企业额度表）')
    lines.push(`签到时区：仅国内版提供每日签到${region === 'global' ? '（当前账号为国际版，签到不可用）' : ''}`)
  } else {
    const error = loaded.error ?? { detail: '没有找到 WorkBuddy 登录态' }
    lines.push('', `账号：未就绪 —— ${error.detail}`)
    lines.push('修复：在 WorkBuddy 桌面端登录后重启 Agnes，或设置 config.authFile 指向明文登录态文件。')
  }

  lines.push(
    '',
    '上游主机：',
    `  国内版聊天：${CN_CHAT_BASE}`,
    `  国内版计费：${pluginConfig.cnBase ? `${String(pluginConfig.cnBase).trim()}` : CN_BILLING_BASE}`,
    `  国际版：${GLOBAL_BASE}`,
    '',
    '可用工具（共 7 个）：',
    '  workbuddy_status（本机体检，只读本地）',
    '  workbuddy_models（模型目录与积分倍率，只读）',
    '  workbuddy_credits（积分余额，只读）',
    '  workbuddy_checkin（签到状态，只读；claim=true 才真正签到）',
    '  workbuddy_draw_image（生图/改图，按张扣积分）',
    '  workbuddy_draw_video（生视频，提交后轮询到出片，真实扣费）',
    '  codebuddy_ask（本机 CodeBuddy CLI，默认关闭）',
    '',
    `模型供应商：${providerStatus.ok ? providerStatus.detail : `未就绪 —— ${providerStatus.detail}`}`,
    '仍未移植：web_search 接管、设置面板与输入框积分胶囊、多账号自动换号。',
    '  它们需要源宿主的设置服务与客户端插槽渲染，本连接器没有等价接缝，因此不声明客户端入口。',
  )
  return lines.join('\n')
}

async function modelsText(args = {}) {
  const found = credentialOrText()
  if (!found.credential) return fail(found.text)
  const credential = found.credential
  const catalog = await fetchCatalogWithFallback(credential, { timeoutMs: timeoutMs() })
  if (!catalog.ok) return fail(`读模型目录失败。\n${catalog.text}`)
  const limit = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : catalog.rows.length
  const rows = catalog.rows.slice(0, limit)
  const lines = [
    `账号：${describeCredential(credential)}`,
    `目录来源：${catalog.url}${catalog.degraded ? '（主文档不可用，已降级到国内版旧名单）' : ''}`,
    `模型：${catalog.rows.length} 行（下面列出 ${rows.length} 行）`,
    '',
    'id · 名称 · 倍率 · 上下文/输出 · 图片输入 · 促销',
  ]
  for (const row of rows) {
    const parts = [row.id, row.name]
    parts.push(row.creditMultiplier === undefined ? '倍率未知' : `x${row.creditMultiplier}`)
    parts.push(`${row.contextWindow ?? '?'} / ${row.maxTokens ?? '?'}`)
    if (row.supportsImages !== undefined) parts.push(row.supportsImages ? '支持图片' : '不支持图片')
    const promo = catalog.promotions.get(row.id)
    if (promo) parts.push(`促销：${promo}`)
    lines.push(parts.join(' · '))
  }
  lines.push('', '倍率是上游目录给出的每 token 计费倍数，只读；调用会按该倍率真实扣费。')
  return ok(lines.join('\n'))
}

async function creditsText() {
  const found = credentialOrText()
  if (!found.credential) return fail(found.text)
  const credential = found.credential
  const result = await fetchCredits(credential, { cnBase: pluginConfig.cnBase, timeoutMs: timeoutMs() })
  const header = `账号：${describeCredential(credential)}`
  if (!result.ok) return fail(`${header}\n读积分余额失败。\n${result.text}`)
  return ok(`${header}\n${result.text}`)
}

async function checkinText(args = {}) {
  const found = credentialOrText()
  if (!found.credential) return fail(found.text)
  const credential = found.credential
  if (credentialRegion(credential.domain) === 'global') {
    return fail(`账号：${describeCredential(credential)}\n国际版没有每日签到接口（该活动只在国内版）。`)
  }
  if (args.claim === true) {
    const claimed = await claimCheckin(credential, { cnBase: pluginConfig.cnBase, timeoutMs: timeoutMs() })
    if (!claimed.ok) return fail(`签到失败。\n${claimed.text}`)
    return ok(claimed.text)
  }
  const status = await fetchCheckinStatus(credential, { cnBase: pluginConfig.cnBase, timeoutMs: timeoutMs() })
  if (!status.ok) return fail(`读签到状态失败。\n${status.text}`)
  return ok(`${status.text}\n\n本次只读了状态；要真正签到，请用 claim=true 再调用一次。`)
}

let providerStatus = { ok: false, detail: '未尝试注册' }
const WORKBUDDY_ROUTES = ['workbuddy', 'workbuddy-global']

/**
 * 两个区域路由共用的 model-adapter 声明。
 *
 * 形状照宿主自带的 `model-adapter` 脚手架：`create(config)` 拿到宿主解析好的
 * `config.routes`（每条路由带 route/api/models），实例只暴露 routes()/models(route)/
 * stream()/dispose()。模型目录不在适配器里编：它来自配置（由宿主或用户选定）。
 */
const workbuddyAdapter = {
  id: 'workbuddy',
  version: PLUGIN_VERSION,
  wireApi: 'workbuddy-chat',
  capabilities: { imageInput: true, tools: true, streaming: true },
  create(config) {
    const declared = Array.isArray(config?.routes) ? config.routes : []
    return {
      id: 'workbuddy',
      routes: () => declared.map((route) => ({ ...route, api: route.api ?? 'workbuddy' })),
      models: (route) => declared.find((candidate) => candidate.route === route)?.models ?? [],
      async *stream(routeName, request, options) {
        const loaded = loadCredential({ authFile: pluginConfig.authFile })
        if (!loaded.credential) throw new Error(credentialOrText().text)
        const want = String(routeName ?? '').includes('global') ? 'global' : 'cn'
        if (credentialRegion(loaded.credential.domain) !== want) {
          throw new Error(`路由 ${routeName} 对应的区域没有登录态（当前只读到 ${credentialRegion(loaded.credential.domain)} 区）。`)
        }
        yield* streamWorkBuddyChat(loaded.credential, request, options)
      },
      dispose() {},
    }
  },
}

/**
 * 把 model-adapter 注册到 providers 面。
 *
 * 这对调用是宿主自带 `model-adapter` 脚手架写出来的：`ctx.providers.register(
 * modelAdapterKind, defineModelAdapter({...}))`，两个符号都从 `@agnes/plugin-runtime`
 * 导入（宿主把它作为 hostProvidedExternals 提供，0.0.0 是这个内部包在宿主里的版本
 * 约定，不是从 registry 安装的版本）。动态 import 是因为工具探测会在无宿主的普通
 * node 里加载本文件；拿不到令牌时不改用猜的，直接把原因报给 workbuddy_status。
 * 注册只说明路由可用，真正选中某条路由由 profile 的 providers.model-adapter 完成。
 */
async function registerProviders(ctx) {
  if (!ctx?.providers?.register) return { ok: false, detail: '宿主没有 providers 面' }
  let define
  let kind
  try {
    const runtime = await import('@agnes/plugin-runtime')
    define = runtime?.defineModelAdapter
    kind = runtime?.modelAdapterKind
  } catch (error) {
    return { ok: false, detail: `无法加载 @agnes/plugin-runtime：${error?.message ?? String(error)}` }
  }
  if (kind === undefined) return { ok: false, detail: '@agnes/plugin-runtime 没有导出 modelAdapterKind' }
  if (typeof define !== 'function') return { ok: false, detail: '@agnes/plugin-runtime 没有导出 defineModelAdapter' }
  try {
    const registration = define(workbuddyAdapter)
    ctx.providers.register(kind, registration)
    return { ok: true, detail: `适配器 ${workbuddyAdapter.id}（路由 ${WORKBUDDY_ROUTES.join(' / ')}）已注册；在 profile 的 providers.model-adapter 里选它才会被使用` }
  } catch (error) {
    return { ok: false, detail: `注册失败：${error?.message ?? String(error)}` }
  }
}

/** 把上游 /v2/chat/completions 的 SSE 流转成宿主事件。 */
async function* streamWorkBuddyChat(credential, request, options) {
  const region = credentialRegion(credential.domain)
  const base = region === 'global'
    ? `https://www.${String(credential.domain).replace(/^www\./, '')}`
    : CN_CHAT_BASE
  const url = `${base}/v2/chat/completions`
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'User-Agent': 'CLI/2.63.2 CodeBuddy/2.63.2',
    Authorization: `Bearer ${credential.accessToken}`,
  }
  if (credential.domain !== '') headers['X-Domain'] = credential.domain
  if (credential.uid !== '') headers['X-User-Id'] = credential.uid
  const body = { model: request?.model ?? '', messages: request?.messages ?? [], stream: true }
  if (Array.isArray(request?.tools) && request.tools.length > 0) body.tools = request.tools
  let response
  try {
    response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: options?.signal })
  } catch (error) {
    throw new Error(`连不上 ${url}（${error?.cause?.code ?? error?.message ?? String(error)}）。检查网络，或看 workbuddy_status 的登录态与区域。`)
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(`WorkBuddy 上游 ${url} 返回 HTTP ${response.status}。${text.trim().slice(0, 300)}`)
  }
  const decoder = new TextDecoder()
  let buffer = ''
  let sawText = false
  for await (const chunk of response.body) {
    if (options?.signal?.aborted) throw options.signal.reason ?? new Error('aborted')
    buffer += decoder.decode(chunk, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const rawLine of lines) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (payload === '' || payload === '[DONE]') continue
      let parsed
      try {
        parsed = JSON.parse(payload)
      } catch {
        continue
      }
      const delta = parsed?.choices?.[0]?.delta ?? {}
      if (typeof delta.content === 'string' && delta.content !== '') {
        sawText = true
        yield { type: 'text_delta', delta: delta.content }
      }
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
        yield { type: 'reasoning_delta', delta: delta.reasoning_content }
      }
    }
  }
  if (!sawText) throw new Error('WorkBuddy 的流式应答没有任何文本增量（上游协议可能已变化）。')
  yield { type: 'done', reason: 'stop' }
}

export const name = 'connect-workbuddy'

export const main = {
  async apply(ctx, config = {}) {
    Object.assign(pluginConfig, config ?? ctx?.config ?? {})

    // 供应商路由：源包的主功能就是把 WorkBuddy 的两个区接成模型供应商
    // （源仓库 src/index.ts 的 registerAdapter / registerConfigurableProviders /
    // registerModelDiscovery）。Agnes 侧对应的是 providers 面的 model-adapter
    // 种类：两个路由共用同一份适配器，路由名区分区域。注册失败不静默：状态写进
    // providerStatus，由 workbuddy_status 如实报告。
    providerStatus = await registerProviders(ctx)

    ctx.tools.register({
      name: 'workbuddy_status',
      description: '体检本机 WorkBuddy 登录态：平台、按优先级探测的登录态目录与命中项、账号区域与有效期、上游主机、可移植的能力清单。只读且无网络请求。',
      parameters: objectSchema({}),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute() {
        try {
          return ok(await statusText())
        } catch (error) {
          return fail(`本机体检失败：${error?.message ?? String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'workbuddy_models',
      description: '读取当前登录账号的 WorkBuddy 模型目录：模型 id、名称、上游积分倍率、上下文与输出上限、图片输入能力与促销徽标。只读，不发聊天请求、不扣费。',
      parameters: objectSchema({
        limit: { ...{ [Kind]: 'Integer', type: 'integer', minimum: 1 }, [Optional]: true, description: '最多列出多少行（默认全部）。' },
      }),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true },
      async execute(args = {}) {
        try {
          return await modelsText(args)
        } catch (error) {
          return fail(`读模型目录失败：${error?.message ?? String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'workbuddy_credits',
      description: '读取当前 WorkBuddy 账号的剩余积分：企业账号走企业额度表，个人账号按 credits 计量单位的积分包求和。只读，不消耗积分。',
      parameters: objectSchema({}),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true },
      async execute() {
        try {
          return await creditsText()
        } catch (error) {
          return fail(`读积分余额失败：${error?.message ?? String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'workbuddy_checkin',
      description: '国内版每日签到：默认只读今日签到状态；claim=true 时真正领取今日签到奖励（会改动上游账号状态，不可撤销）。国际版账号没有该接口。',
      parameters: objectSchema({
        claim: { ...booleanSchema('true 时真正执行签到（默认 false，只读状态）。'), [Optional]: true },
      }),
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
      async execute(args = {}) {
        try {
          return await checkinText(args)
        } catch (error) {
          return fail(`签到请求失败：${error?.message ?? String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'workbuddy_draw_image',
      description: '用 WorkBuddy 登录态生图或改图：一次调用出一张图，按张扣积分（会真实扣费）。传 images 数组则走改图。模型缺省用上游目录里的文生图模型。',
      parameters: objectSchema({
        prompt: { ...{ [Kind]: 'String', type: 'string' }, description: '画面描述（改图时是要改成什么样）。' },
        model: { ...stringProp(), [Optional]: true, description: '模型 id，省略时用上游目录的第一个文生图/改图模型。' },
        size: { ...stringProp(), [Optional]: true, description: '像素尺寸，如 1024x1024；省略时按 1024x1024。' },
        watermark: { ...booleanProp(), [Optional]: true, description: '国内区 miora 路由的水印开关；省略时由模型默认。' },
        images: { ...{ [Kind]: 'Array', type: 'array', items: { [Kind]: 'String', type: 'string' } }, [Optional]: true, description: '参考图数组（本地路径/data URL/http URL）；本地路径会读成 data URL（上限 8 MB）。省略即纯文生图。' },
        resolution: { ...stringProp(), [Optional]: true, description: '分辨率档（miora 路由），如 2K；与 size 二选一优先。' },
        aspect_ratio: { ...stringProp(), [Optional]: true, description: '宽高比（miora 路由），如 1:1。' },
      }, ['prompt']),
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
      async execute(args = {}) {
        try {
          const found = credentialOrText()
          if (!found.credential) return fail(found.text)
          const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
          if (prompt === '') return fail('缺少 prompt：生图/改图都需要一句画面描述。')
          const model = typeof args.model === 'string' && args.model !== '' ? args.model : await firstMediaModel(found.credential, args.images)
          if (model === undefined) return fail('上游目录里没有可用的生图模型；请显式传 model。')
          const result = await generateImage(found.credential, {
            model,
            prompt,
            size: typeof args.size === 'string' ? args.size : undefined,
            watermark: typeof args.watermark === 'boolean' ? args.watermark : undefined,
            resolution: typeof args.resolution === 'string' ? args.resolution : undefined,
            aspectRatio: typeof args.aspect_ratio === 'string' ? args.aspect_ratio : undefined,
            images: Array.isArray(args.images) ? args.images.filter((item) => typeof item === 'string' && item !== '') : undefined,
          })
          if (!result.ok) return fail(`生图失败。\n${result.text}`)
          return ok([`模型：${model}`, `图片：`, ...result.urls.map((url, index) => `  ${index + 1}. ${url}`), '', '本次调用按张扣了积分。'].join('\n'))
        } catch (error) {
          return fail(`生图失败：${error?.message ?? String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'workbuddy_draw_video',
      description: '用 WorkBuddy 登录态生视频：提交任务后轮询到出片，返回视频 URL（会真实扣费，比生图贵得多）。',
      parameters: objectSchema({
        prompt: { ...{ [Kind]: 'String', type: 'string' }, description: '画面描述。' },
        model: { ...stringProp(), [Optional]: true, description: '视频模型 id，省略时用上游目录的第一个视频模型。' },
        seconds: { ...{ [Kind]: 'Number', type: 'number' }, [Optional]: true, description: '时长（秒）；超出模型声明的区间会在本地就被拒绝，不会发上游扣费。' },
        image: { ...stringProp(), [Optional]: true, description: '首帧（本地路径/data URL/http URL）：给了就是图生视频。' },
        last_image: { ...stringProp(), [Optional]: true, description: '尾帧；与 image 同时给即首尾帧模式。' },
        reference_images: { ...{ [Kind]: 'Array', type: 'array', items: { [Kind]: 'String', type: 'string' } }, [Optional]: true, description: '参考图列表（包成 {image_url} 发给上游）。' },
        reference_videos: { ...{ [Kind]: 'Array', type: 'array', items: { [Kind]: 'String', type: 'string' } }, [Optional]: true, description: '参考视频列表。' },
        reference_audios: { ...{ [Kind]: 'Array', type: 'array', items: { [Kind]: 'String', type: 'string' } }, [Optional]: true, description: '参考音频列表。' },
        resolution: { ...stringProp(), [Optional]: true, description: '分辨率档，如 720p/1080p。' },
        aspect_ratio: { ...stringProp(), [Optional]: true, description: '宽高比，如 16:9；首尾帧模式上游不接受。' },
        negative_prompt: { ...stringProp(), [Optional]: true, description: '反向提示词；省略时发空字符串（源协议总带该字段）。' },
        enable_audio: { ...booleanProp(), [Optional]: true, description: '是否生成音频，默认 true。' },
      }, ['prompt']),
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
      async execute(args = {}) {
        try {
          const found = credentialOrText()
          if (!found.credential) return fail(found.text)
          const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
          if (prompt === '') return fail('缺少 prompt：生视频需要一句画面描述。')
          const needsImageInput = (typeof args.image === 'string' && args.image !== '')
            || (typeof args.last_image === 'string' && args.last_image !== '')
            || (Array.isArray(args.reference_images) && args.reference_images.length > 0)
            || (Array.isArray(args.reference_videos) && args.reference_videos.length > 0)
          const selection = await selectVideoModel(
            found.credential,
            typeof args.model === 'string' && args.model !== '' ? args.model : undefined,
            needsImageInput,
          )
          if (selection.error) return fail(`选视频模型失败：${selection.error}`)
          const model = selection.model
          const result = await generateVideo(found.credential, {
            model,
            videoGeneration: selection.videoGeneration,
            prompt,
            seconds: typeof args.seconds === 'number' ? args.seconds : undefined,
            image: typeof args.image === 'string' && args.image !== '' ? args.image : undefined,
            lastImage: typeof args.last_image === 'string' && args.last_image !== '' ? args.last_image : undefined,
            referenceImages: stringList(args.reference_images),
            referenceVideos: stringList(args.reference_videos),
            referenceAudios: stringList(args.reference_audios),
            resolution: typeof args.resolution === 'string' ? args.resolution : undefined,
            aspectRatio: typeof args.aspect_ratio === 'string' ? args.aspect_ratio : undefined,
            negativePrompt: typeof args.negative_prompt === 'string' ? args.negative_prompt : undefined,
            enableAudio: typeof args.enable_audio === 'boolean' ? args.enable_audio : undefined,
          })
          if (!result.ok) return fail(`生视频失败。\n${result.text}`)
          return ok([...(Array.isArray(result.warnings) && result.warnings.length > 0 ? [`注意：${result.warnings.join('；')}`] : []), `模型：${model}`, `任务：${result.taskId}`, '视频：', ...result.urls.map((url, index) => `  ${index + 1}. ${url}`), '', '本次调用真实扣了积分。'].join('\n'))
        } catch (error) {
          return fail(`生视频失败：${error?.message ?? String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'codebuddy_ask',
      description: '把一句话交给本机 CodeBuddy CLI 去执行（默认关闭，需要 config.cliBridge.enabled=true 或环境变量 WORKBUDDY_CLI_BRIDGE=1）。非只读：CLI 会自己动手改文件。',
      parameters: objectSchema({
        prompt: { ...{ [Kind]: 'String', type: 'string' }, description: '交给 CLI 的任务描述。' },
        cwd: { ...stringProp(), [Optional]: true, description: '工作目录；省略时用当前进程的目录。' },
      }, ['prompt']),
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
      async execute(args = {}) {
        if (!cliBridgeEnabled()) {
          return fail('CodeBuddy CLI 桥接处于关闭状态。在插件配置里设 cliBridge.enabled=true（或设环境变量 WORKBUDDY_CLI_BRIDGE=1）后重试。')
        }
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
        if (prompt === '') return fail('缺少 prompt。')
        return runCodebuddyCli(prompt, typeof args.cwd === 'string' && args.cwd !== '' ? args.cwd : undefined)
      },
    })

    ctx.skills.register({
      name: 'workbuddy-connection',
      description: 'WorkBuddy 连接器用法：登录态从哪来、国内版与国际版怎么区分、七个工具各自读/写什么、生图与生视频的报价与重试规则、失败文案怎么解读，以及哪些能力没有移植。',
      body: SKILL_BODY,
    })

  },
}

export default main

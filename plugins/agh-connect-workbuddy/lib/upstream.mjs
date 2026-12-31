import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
// WorkBuddy 上游只读/显式调用。
//
// 传输细节（主机、路径、方法、请求体、UA 与头）逐字取自源仓库 src/upstream.ts，
// 属于线上协议值，不随改名变化：国内版聊天网关 copilot.tencent.com、计费主机
// www.codebuddy.cn、国际版网关 www.workbuddy.ai；模型目录 /v3/config，
// 积分 /v2/billing/meter/get-user-resource，签到状态
// /v2/billing/meter/checkin-activity-status，签到
// /v2/billing/meter/daily-checkin，企业额度
// /billing/meter/get-enterprise-user-usage。
//
// 每个失败都变成一句可读文本，调用方永远拿到 { ok, text } 而不是异常。

export const CN_CHAT_BASE = 'https://copilot.tencent.com'
export const CN_BILLING_BASE = 'https://www.codebuddy.cn'
export const GLOBAL_BASE = 'https://www.workbuddy.ai'

export const CATALOG_PATH = '/v3/config'
/** 国内版读产品文档的身份（App 通道），比 CLI 通道多出促销与档位信息。 */
export const CN_CATALOG_UA = 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0'
/** 国际版桌面端身份；国际网关对带 CLI 段的 UA 只回最旧的一份名单。 */
export const GLOBAL_CATALOG_UA = 'WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.185.0'

const CREDITS_PATH = '/v2/billing/meter/get-user-resource'
/** 国内版旧目录：`/v3/config` 失败或空名单时的降级源（源仓库 upstream.ts）。 */
export const CN_LEGACY_CATALOG_PATH = '/v2/enterprises/personal/models'
const IMAGE_GENERATIONS_PATH = '/v2/images/generations'
const IMAGE_EDITS_PATH = '/v2/images/edits'
const VIDEO_GENERATIONS_PATH = '/v2/videos/generations'
const VIDEO_TASKS_PATH = '/v2/videos/tasks'
const ENTERPRISE_CREDITS_PATH = '/billing/meter/get-enterprise-user-usage'
const CHECKIN_STATUS_PATH = '/v2/billing/meter/checkin-activity-status'
const CHECKIN_CLAIM_PATH = '/v2/billing/meter/daily-checkin'

const DEFAULT_TIMEOUT_MS = 20_000

export function regionOf(domain) {
  const lowered = String(domain ?? '').toLowerCase()
  return lowered === 'workbuddy.ai' || lowered.endsWith('.workbuddy.ai') ? 'global' : 'cn'
}

export function chatBaseOf(credential) {
  if (regionOf(credential.domain) !== 'global') return CN_CHAT_BASE
  const domain = String(credential.domain ?? '').toLowerCase()
  return domain === '' ? GLOBAL_BASE : `https://www.${domain.replace(/^www\./, '')}`
}

export function billingBaseOf(credential, cnBase) {
  if (regionOf(credential.domain) === 'global') return chatBaseOf(credential)
  const override = typeof cnBase === 'string' ? cnBase.trim().replace(/\/+$/, '') : ''
  return override === '' ? CN_BILLING_BASE : override
}

function originReferer(credential, cnBase) {
  return regionOf(credential.domain) === 'global' ? chatBaseOf(credential) : (cnBase || CN_BILLING_BASE)
}

/** 计费通道的公共头：凭据身份头 + 浏览器形状的 XHR 头，和上游一致。 */
function billingHeaders(credential, cnBase) {
  const headers = {
    'Authorization': `Bearer ${credential.accessToken}`,
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': 'WorkBuddy/5.8.3',
    'X-Requested-With': 'XMLHttpRequest',
    'X-CodeBuddy-Request': '1',
    'Origin': originReferer(credential, cnBase),
    'Referer': `${originReferer(credential, cnBase)}/`,
  }
  if (credential.uid !== '') headers['X-User-Id'] = credential.uid
  if (credential.enterpriseId) {
    headers['X-Enterprise-Id'] = credential.enterpriseId
    headers['X-Tenant-Id'] = credential.enterpriseId
  }
  if (credential.domain !== '') headers['X-Domain'] = credential.domain
  return headers
}

function catalogHeaders(credential) {
  const headers = {
    'Authorization': `Bearer ${credential.accessToken}`,
    'Accept': 'application/json',
    'User-Agent': regionOf(credential.domain) === 'global' ? GLOBAL_CATALOG_UA : CN_CATALOG_UA,
  }
  if (credential.domain !== '') headers['X-Domain'] = credential.domain
  if (credential.uid !== '') headers['X-User-Id'] = credential.uid
  if (credential.enterpriseId) headers['X-Enterprise-Id'] = credential.enterpriseId
  return headers
}

function describeNetworkError(error, url) {
  const code = error?.cause?.code ?? error?.code
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return `连不上 ${url}：域名解析失败（${code}）。检查 DNS 或代理设置。`
  }
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EPROTO') {
    return `连不上 ${url}：连接被拒绝或重置（${code}）。公司网络的 SNI 拦截会出现这种结果，可用配置 cnBase 指向备选主机。`
  }
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    return `请求 ${url} 超时。上游繁忙或网络不通，稍后重试。`
  }
  return `请求 ${url} 失败：${error?.message ?? String(error)}`
}

async function readEnvelope(response) {
  const text = await response.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    body = undefined
  }
  const code = typeof body === 'object' && body !== null && typeof body['code'] === 'number' ? body['code'] : undefined
  return { text, body, code }
}

const ENVELOPE_HINTS = {
  401: '凭据被上游拒绝（HTTP 401）：桌面端 token 已过期或已换号，重新登录 WorkBuddy 桌面端后重试。',
  403: '上游拒绝访问（HTTP 403）：该账号没有这条能力，或策略组不允许。',
  429: '上游限流（HTTP 429）：稍后重试，不要连续重试。',
  6004: '上游返回 6004（限流/并发限制）：该模型此刻对该账号不可用，等冷却结束后再试。',
}

function describeFailure(status, envelope, url) {
  const hint = ENVELOPE_HINTS[status] ?? (envelope.code !== undefined ? ENVELOPE_HINTS[envelope.code] : undefined)
  const message = typeof envelope.body === 'object' && envelope.body !== null
    ? (envelope.body['msg'] ?? envelope.body['message'] ?? envelope.body['error'])
    : undefined
  const parts = [`上游 ${url} 返回 HTTP ${status}${envelope.code === undefined ? '' : ` · code ${envelope.code}`}`]
  if (typeof message === 'string' && message !== '') parts.push(`上游说明：${message.slice(0, 300)}`)
  if (hint) parts.push(hint)
  parts.push(`原始响应：${envelope.text.trim().slice(0, 500)}`)
  return parts.join('\n')
}

function multiplierOf(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string') {
    const match = raw.match(/-?\d+(?:\.\d+)?/)
    if (match) return Number(match[0])
  }
  return undefined
}

/** 一份模型行；不在目录里的字段一律省略，不猜。 */
export function parseModelRow(value) {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value
  const id = typeof raw['id'] === 'string' ? raw['id'] : ''
  if (id === '' || raw['disabled'] === true) return undefined
  const input = typeof raw['maxInputTokens'] === 'number' ? raw['maxInputTokens'] : 0
  const name = typeof raw['name'] === 'string' && raw['name'] !== '' ? raw['name'] : id
  const row = { id, name }
  if (input > 0) row.contextWindow = input
  if (typeof raw['maxOutputTokens'] === 'number' && raw['maxOutputTokens'] > 0) row.maxTokens = raw['maxOutputTokens']
  const multiplier = multiplierOf(raw['credits'])
  if (multiplier !== undefined) row.creditMultiplier = multiplier
  if (typeof raw['supportsImages'] === 'boolean' && raw['disabledMultimodal'] !== true) row.supportsImages = raw['supportsImages']
  // 媒体模型的能力声明：`tags` 决定它是文生图/图生图/文生视频/图生视频，
  // `videoGeneration` 带时长与分辨率区间、参考素材上限。这两个字段是选模型与本地
  // 校验的唯一依据，丢掉它们就只剩按 id 猜，那正是源仓库明确拒绝的做法。
  if (Array.isArray(raw['tags'])) row.tags = raw['tags'].filter((tag) => typeof tag === 'string')
  const videoGeneration = raw['videoGeneration']
  if (videoGeneration && typeof videoGeneration === 'object' && !Array.isArray(videoGeneration)) {
    row.videoGeneration = videoGeneration
  }
  return row
}

/** 在文档里找到模型数组：顶层 `models`，以及各 agent 名下的 roster。 */
export function extractModelRows(document) {
  const rows = []
  const seen = new Set()
  const push = (value) => {
    const row = parseModelRow(value)
    if (!row || seen.has(row.id)) return
    seen.add(row.id)
    rows.push(row)
  }
  if (Array.isArray(document?.['models'])) document['models'].forEach(push)
  const agents = document?.['agents']
  if (Array.isArray(agents)) {
    for (const agent of agents) {
      if (!agent || typeof agent !== 'object') continue
      if (Array.isArray(agent['models'])) agent['models'].forEach(push)
    }
  } else if (agents && typeof agents === 'object') {
    for (const roster of Object.values(agents)) {
      if (roster && typeof roster === 'object' && Array.isArray(roster['models'])) roster['models'].forEach(push)
    }
  }
  return rows
}

/** 促销徽标：模型 id → 文案，`modelPromotions` 的两种形状都接受。 */
export function extractPromotions(document) {
  const promotions = new Map()
  const feed = document?.['modelPromotions']
  const add = (id, entry) => {
    if (typeof id !== 'string' || id === '' || !entry) return
    const label = typeof entry === 'string'
      ? entry
      : (entry['label'] ?? entry['title'] ?? entry['badge'] ?? entry['name'])
    if (typeof label === 'string' && label !== '') promotions.set(id, label)
  }
  if (Array.isArray(feed)) {
    for (const entry of feed) {
      if (!entry || typeof entry !== 'object') continue
      add(entry['modelId'] ?? entry['id'], entry)
    }
  } else if (feed && typeof feed === 'object') {
    for (const [id, entry] of Object.entries(feed)) add(id, entry)
  }
  return promotions
}

/** 读模型目录。返回 { ok, rows, promotions, url, text } 或 { ok:false, text }。 */
export async function fetchCatalog(credential, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const base = regionOf(credential.domain) === 'global' ? chatBaseOf(credential) : CN_CHAT_BASE
  const url = `${base}${CATALOG_PATH}`
  let response
  try {
    response = await fetch(url, { headers: catalogHeaders(credential), signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    return { ok: false, text: describeNetworkError(error, url) }
  }
  const envelope = await readEnvelope(response)
  if (!response.ok) return { ok: false, status: response.status, text: describeFailure(response.status, envelope, url) }
  if (!envelope.body || typeof envelope.body !== 'object') {
    return { ok: false, status: response.status, text: `上游 ${url} 返回的不是 JSON（前 300 字）：${envelope.text.trim().slice(0, 300)}` }
  }
  const document = typeof envelope.body['data'] === 'object' && envelope.body['data'] !== null
    ? envelope.body['data']
    : envelope.body
  const rows = extractModelRows(document)
  if (rows.length === 0) {
    return { ok: false, status: response.status, text: `上游 ${url} 的文档里没有可识别的模型行（响应前 300 字）：${envelope.text.trim().slice(0, 300)}` }
  }
  return { ok: true, rows, promotions: extractPromotions(document), url }
}

/**
 * 带降级的目录读取。
 *
 * 源仓库对国内区保留了一条降级路径：`/v3/config` 失败或给出空名单时改读
 * `/v2/enterprises/personal/models`（CLI 通道的旧名单），两份文档字段兼容，
 * 并用同一套解析器合并去重。这里保留这个行为，只要任何一条读到行就算成功，
 * 并把「读的是哪份」写进结果，不把降级静默成正常。
 */
export async function fetchCatalogWithFallback(credential, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const primary = await fetchCatalog(credential, { timeoutMs })
  if (primary.ok) return { ...primary, degraded: false }
  if (regionOf(credential.domain) !== 'cn') return primary
  const base = CN_CHAT_BASE
  const url = `${base}${CN_LEGACY_CATALOG_PATH}`
  let response
  try {
    response = await fetch(url, { headers: catalogHeaders(credential), signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    return { ok: false, text: `${primary.text}\n降级路径也不通：${describeNetworkError(error, url)}` }
  }
  const envelope = await readEnvelope(response)
  if (!response.ok) {
    return { ok: false, text: `${primary.text}\n降级路径失败：${describeFailure(response.status, envelope, url)}` }
  }
  const document = typeof envelope.body?.['data'] === 'object' && envelope.body['data'] !== null
    ? envelope.body['data']
    : envelope.body
  const rows = extractModelRows(document)
  if (rows.length === 0) {
    return { ok: false, text: `${primary.text}\n降级路径 ${url} 也没有可识别的模型行。` }
  }
  return { ok: true, rows, promotions: extractPromotions(document), url, degraded: true, primaryFailure: primary.text }
}


/** 无水印生图模型：源仓库 IMAGE_MODEL_NO_WATERMARK 的同一个 id。 */
export const IMAGE_MODEL_NO_WATERMARK = 'hunyuan-image-v3.0'
export const MAX_INPUT_IMAGE_BYTES = 8 * 1024 * 1024
const MIORA_PREFIX = '/miora/v1'

function guessMime(name) {
  const lowered = String(name ?? '').toLowerCase()
  if (lowered.endsWith('.png')) return 'image/png'
  if (lowered.endsWith('.webp')) return 'image/webp'
  if (lowered.endsWith('.gif')) return 'image/gif'
  if (lowered.endsWith('.jpg') || lowered.endsWith('.jpeg')) return 'image/jpeg'
  return undefined
}

/** 本地路径 → data URL（上限 8 MB）；http(s)/data URL 原样返回。 */
export function normalizeImageInput(value) {
  const text = String(value ?? '').trim()
  if (text === '') throw new Error('输入图为空字符串')
  if (/^https?:\/\//i.test(text) || /^data:/i.test(text)) return text
  const filePath = text.startsWith('file://') ? text.slice('file://'.length) : text
  if (!path.isAbsolute(filePath)) {
    if (/^[A-Za-z0-9+\/=\s]+$/.test(text) && text.length > 100) return 'data:image/png;base64,' + text.replace(/\s+/g, '')
    throw new Error('无法识别的输入图（既不是 http(s)/data URL，也不是绝对路径）：' + text.slice(0, 120))
  }
  const stat = fs.statSync(filePath)
  if (!stat.isFile()) throw new Error('输入图不是文件：' + filePath)
  if (stat.size > MAX_INPUT_IMAGE_BYTES) throw new Error('输入图 ' + filePath + ' 有 ' + stat.size + ' 字节，超过 8 MB 上限')
  const mime = guessMime(filePath) ?? 'image/png'
  return 'data:' + mime + ';base64,' + fs.readFileSync(filePath).toString('base64')
}

const DEFAULT_IMAGE_SIZE = '1024x1024'

export function isWatermarkFreeImageModel(modelId) {
  return modelId === IMAGE_MODEL_NO_WATERMARK
}

/**
 * 把用户的 watermark 开关翻成上游真正读的 `params.footnote`。
 *
 * 源仓库的规矩：footnote 由模型目录给出的 `watermarkFootnoteValues` 决定；目录
 * 不支持关水印时**在本地就拒绝**，绝不发一条会被上游静默忽略、却照样扣费的请求。
 * 旧接口没有关水印的参数，只有本身无水印的模型才允许 watermark=false。
 */
export function resolveWatermarkFootnote(modelId, modelInfo, watermark) {
  if (watermark === undefined) return undefined
  const invalid = (message) => {
    const error = new Error(message)
    error.invalidArgs = true
    return error
  }
  if (modelInfo?.api === 'miora') {
    const values = modelInfo.watermarkFootnoteValues ?? {}
    if (watermark === false) {
      if (modelInfo.supportsWatermark === false) return undefined
      const disable = values['disable']
      if (typeof disable === 'string' && disable !== '') return disable
      throw invalid(`模型 ${modelId} 没有提供关闭水印的参数；请换一个本身无水印的模型。`)
    }
    if (modelInfo.supportsWatermark === false) throw invalid(`模型 ${modelId} 本身不产生水印，无法打开水印。`)
    const enable = values['enable']
    return typeof enable === 'string' && enable !== '' ? enable : undefined
  }
  if (watermark === false) {
    if (isWatermarkFreeImageModel(modelId)) return undefined
    throw invalid('旧生图接口没有关水印的参数；请换用本身无水印的模型（hunyuan-image-v3.0）。')
  }
  if (isWatermarkFreeImageModel(modelId)) throw invalid(`模型 ${modelId} 本身不产生水印，无法打开水印。`)
  return undefined
}

async function postJson(url, headers, body, timeoutMs, extraHeaders = {}) {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json', ...extraHeaders },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    return { response, envelope: await readEnvelope(response) }
  } catch (error) {
    return { error }
  }
}

const MIORA_ROUTE_MISSING = new Set([404, 405])
const MIORA_IMAGE_CAPABILITY = 'image.generate'

/**
 * 源仓库 buildMioraTaskBody 的字段规则。
 *
 * `params.size` 与 `params.resolution + params.aspect_ratio` 互斥：给了分辨率对就
 * 不再发 size；两者都没给时用默认尺寸，绝不发一个没有尺寸的任务。
 */
export function buildMioraTaskBody({ model, prompt, size, resolution, aspectRatio, references, footnote }) {
  const params = { prompt }
  if (Array.isArray(references) && references.length > 0) {
    params.references = references.map((reference) => ({ file_key: reference.file_key }))
  }
  if (resolution !== undefined || aspectRatio !== undefined) {
    if (resolution !== undefined) params.resolution = resolution
    if (aspectRatio !== undefined) params.aspect_ratio = aspectRatio
  } else {
    params.size = size ?? DEFAULT_IMAGE_SIZE
  }
  if (footnote !== undefined && footnote !== '') params.footnote = footnote
  return { capability: MIORA_IMAGE_CAPABILITY, model, params }
}

/** 解析 data URL；miora 只收 PNG / JPEG / WebP 的 base64 输入。 */
function parseImageDataUrl(value) {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,(.*)$/is.exec(String(value ?? ''))
  if (!match) return undefined
  return { mime: match[1].toLowerCase(), base64: match[2].replace(/\s+/g, '') }
}

/** 上传一张参考图拿 `file_key`：先报 bytes/sha256，再按上游给的 URL PUT 字节。 */
async function mioraUploadImage(credential, dataUrl, timeoutMs) {
  const parsed = parseImageDataUrl(dataUrl)
  if (parsed === undefined) throw new Error('miora 改图的参考图必须是 data:image/*;base64,... 形式')
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(parsed.mime)) {
    throw new Error(`miora 只接受 PNG / JPEG / WebP 参考图，收到 ${parsed.mime}`)
  }
  const bytes = Buffer.from(parsed.base64, 'base64')
  const base = chatBaseOf(credential)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const created = await postJson(`${base}${MIORA_PREFIX}/uploads`, catalogHeaders(credential), {
    mime_type: parsed.mime,
    bytes: bytes.length,
    sha256,
  }, timeoutMs)
  if (created.error) throw new Error(describeNetworkError(created.error, `${base}${MIORA_PREFIX}/uploads`))
  if (!created.response.ok) {
    throw new Error(describeFailure(created.response.status, created.envelope, `${base}${MIORA_PREFIX}/uploads`))
  }
  const data = created.envelope.body?.['data'] ?? created.envelope.body
  const fileKey = data?.['file_key'] ?? data?.['fileKey']
  if (typeof fileKey !== 'string' || fileKey === '') throw new Error('miora 上传响应缺少 file_key')
  if (data?.['reused'] !== true) {
    const upload = data?.['upload']
    const url = upload?.['url']
    if (typeof url !== 'string' || url === '') throw new Error('miora 上传响应缺少 upload.url')
    const put = await fetch(url, {
      method: typeof upload?.['method'] === 'string' ? upload['method'] : 'PUT',
      ...(upload?.['headers'] && typeof upload['headers'] === 'object' ? { headers: { ...upload['headers'] } } : {}),
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!put.ok) throw new Error(`上传参考图失败（HTTP ${put.status}）`)
    await put.body?.cancel().catch(() => undefined)
  }
  return fileKey
}

/** 国内区 `/miora/v1` 生图/改图：上传参考图 → 提交任务 → 轮询到终态。 */
async function mioraImage(credential, request, timeoutMs) {
  const base = chatBaseOf(credential)
  const headers = catalogHeaders(credential)
  const references = []
  for (const image of request.images ?? []) {
    try {
      references.push({ file_key: await mioraUploadImage(credential, image, timeoutMs) })
    } catch (error) {
      if (error?.invalidArgs === true) return { ok: false, invalidArgs: true, text: error.message }
      return { ok: false, text: `上传参考图失败：${error?.message ?? String(error)}` }
    }
  }
  const body = buildMioraTaskBody({
    model: request.model,
    prompt: request.prompt,
    size: request.size,
    resolution: request.resolution,
    aspectRatio: request.aspectRatio,
    references,
    footnote: request.footnote,
  })
  const url = `${base}${MIORA_PREFIX}/tasks`
  const submitted = await postJson(url, headers, body, timeoutMs, {
    'Idempotency-Key': `image-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
  })
  if (submitted.error) return { ok: false, text: describeNetworkError(submitted.error, url) }
  if (MIORA_ROUTE_MISSING.has(submitted.response.status)) {
    return { routeMissing: true, text: describeFailure(submitted.response.status, submitted.envelope, url) }
  }
  if (!submitted.response.ok || (submitted.envelope.code !== undefined && submitted.envelope.code !== 0)) {
    return { ok: false, status: submitted.response.status, text: describeFailure(submitted.response.status, submitted.envelope, url) }
  }
  const first = submitted.envelope.body?.['data'] ?? submitted.envelope.body
  const taskId = first?.['task_id'] ?? first?.['taskId'] ?? first?.['id']
  if (typeof taskId !== 'string' || taskId === '') {
    return { ok: false, text: `miora 提交响应里没有 task_id（前 300 字）：${submitted.envelope.text.trim().slice(0, 300)}` }
  }
  const batchUrl = `${base}${MIORA_PREFIX}/tasks/batch-get`
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, request.pollIntervalMs ?? 3_000))
    const polled = await postJson(batchUrl, headers, { task_ids: [taskId] }, 60_000)
    if (polled.error) { last = describeNetworkError(polled.error, batchUrl); continue }
    if (!polled.response.ok) {
      last = describeFailure(polled.response.status, polled.envelope, batchUrl)
      if (polled.response.status >= 500) continue
      return { ok: false, taskId, text: last }
    }
    const list = polled.envelope.body?.['data'] ?? polled.envelope.body
    const tasks = Array.isArray(list?.['tasks']) ? list['tasks'] : Array.isArray(list) ? list : []
    const task = tasks.find((item) => (item?.['task_id'] ?? item?.['id']) === taskId) ?? tasks[0]
    const status = String(task?.['status'] ?? '').toLowerCase()
    const urls = []
    for (const artifact of Array.isArray(task?.['artifacts']) ? task['artifacts'] : []) {
      const artifactUrl = artifact?.['url']
      if (typeof artifactUrl === 'string' && artifactUrl !== '' && artifact?.['expired'] !== true) urls.push(artifactUrl)
    }
    if (urls.length > 0) return { ok: true, urls, url: batchUrl, taskId }
    if (['failed', 'error', 'cancelled', 'canceled'].includes(status)) {
      return { ok: false, taskId, text: `miora 任务 ${taskId} ${status}：${polled.envelope.text.trim().slice(0, 300)}` }
    }
    last = `miora 任务 ${taskId} 仍在进行（status=${status || 'unknown'}）`
  }
  return { ok: false, taskId, text: `miora 任务 ${taskId} 超时未完成（可能已扣费）。${last}` }
}

/** 读国内区 `/miora/v1/capabilities` 里 image.generate 的模型能力（水印/尺寸）。 */
async function fetchMioraModels(credential, timeoutMs) {
  const url = `${chatBaseOf(credential)}${MIORA_PREFIX}/capabilities`
  try {
    const response = await fetch(url, { headers: catalogHeaders(credential), signal: AbortSignal.timeout(timeoutMs) })
    const envelope = await readEnvelope(response)
    if (!response.ok) return { ok: false, text: describeFailure(response.status, envelope, url) }
    const data = envelope.body?.['data'] ?? envelope.body
    const capabilities = Array.isArray(data?.['capabilities']) ? data['capabilities'] : []
    const image = capabilities.find((item) => item?.['key'] === MIORA_IMAGE_CAPABILITY) ?? capabilities[0]
    const models = Array.isArray(image?.['models']) ? image['models'] : []
    return { ok: true, models }
  } catch (error) {
    return { ok: false, text: describeNetworkError(error, url) }
  }
}

/** 源仓库 buildImageBody：hunyuan 带 n，gemini 只发基础字段，其余要 b64_json。 */
export function buildImageBody({ model, prompt, size, n }) {
  const body = { model, prompt, size: size ?? DEFAULT_IMAGE_SIZE }
  if (String(model).startsWith('hunyuan-')) {
    body.n = n ?? 1
    return body
  }
  if (String(model).startsWith('gemini-')) return body
  body.response_format = 'b64_json'
  if (n !== undefined) body.n = n
  return body
}

function collectImageUrls(data) {
  const items = Array.isArray(data?.['data']) ? data['data'] : Array.isArray(data) ? data : []
  const urls = []
  for (const item of items) {
    const value = item?.['url'] ?? item?.['image_url'] ?? item?.['b64_json']
    if (typeof value !== 'string' || value === '') continue
    urls.push(value.startsWith('http') || value.startsWith('data:') ? value : `data:image/png;base64,${value}`)
  }
  return urls
}

/**
 * 生图/改图：一次调用出一张图，按张扣积分。
 *
 * 国内区走 `/miora/v1`（能力 → 上传参考图 → 提交任务 → batch-get 轮询），只有
 * 路由明确缺失时才回退旧 `/v2/images/...`；其他失败原样报出，不掩盖、不重试。
 * `watermark` 在本地按目录能力翻成 `footnote`，不支持的组合在花积分之前就被拒。
 */
export async function generateImage(credential, {
  model, prompt, size, n, watermark, images, resolution, aspectRatio, timeoutMs = 180_000, pollIntervalMs = 3_000,
} = {}) {
  const base = chatBaseOf(credential)
  const region = regionOf(credential.domain)
  const inputs = Array.isArray(images) ? images.map(normalizeImageInput) : []
  let footnote
  if (region === 'cn') {
    const capabilities = await fetchMioraModels(credential, Math.min(timeoutMs, 20_000))
    const info = capabilities.ok
      ? capabilities.models.find((item) => (item?.['id'] ?? item?.['model_id']) === model)
      : undefined
    if (info) {
      try {
        footnote = resolveWatermarkFootnote(model, { ...(info['image'] ?? {}), api: 'miora', ...info }, watermark)
      } catch (error) {
        return { ok: false, invalidArgs: error.invalidArgs === true, text: error.message }
      }
      const miora = await mioraImage(credential, {
        model, prompt, size, images: inputs, resolution, aspectRatio, footnote, pollIntervalMs,
      }, timeoutMs)
      if (miora.ok) return miora
      if (miora.routeMissing !== true) return miora
      // 路由明确缺失才兜底旧接口。
    } else {
      try {
        footnote = resolveWatermarkFootnote(model, undefined, watermark)
      } catch (error) {
        return { ok: false, invalidArgs: error.invalidArgs === true, text: error.message }
      }
    }
  } else {
    try {
      footnote = resolveWatermarkFootnote(model, undefined, watermark)
    } catch (error) {
      return { ok: false, invalidArgs: error.invalidArgs === true, text: error.message }
    }
  }
  const url = `${base}${inputs.length === 0 ? IMAGE_GENERATIONS_PATH : IMAGE_EDITS_PATH}`
  const body = buildImageBody({ model, prompt, size, n })
  if (inputs.length > 0) body.image = inputs
  const result = await postJson(url, catalogHeaders(credential), body, timeoutMs)
  if (result.error) return { ok: false, text: describeNetworkError(result.error, url) }
  const { response, envelope } = result
  if (!response.ok || (envelope.code !== undefined && envelope.code !== 0)) {
    return { ok: false, status: response.status, text: describeFailure(response.status, envelope, url) }
  }
  const urls = collectImageUrls(envelope.body?.['data'] ?? envelope.body)
  if (urls.length === 0) {
    return { ok: false, status: response.status, text: `上游 ${url} 没有返回图片 URL（前 500 字）：${envelope.text.trim().slice(0, 500)}` }
  }
  return { ok: true, urls, url }
}

export const VIDEO_TAG_TEXT_TO_VIDEO = 'text-to-video'
export const VIDEO_TAG_IMAGE_TO_VIDEO = 'image-to-video'
const DEFAULT_VIDEO_SECONDS = 5

/**
 * 源仓库 pickVideoModel：先在该能力标签组里找调用方点名的模型，否则取组内第一个。
 * 点名的模型不在这一组（拿文生视频模型去做图生视频）直接报错，不发出去等上游 404。
 */
export function pickVideoModel(rows, requested, tag = VIDEO_TAG_TEXT_TO_VIDEO) {
  const group = rows.filter((row) => Array.isArray(row.tags) && row.tags.includes(tag))
  const label = tag === VIDEO_TAG_IMAGE_TO_VIDEO ? '图生视频' : '文生视频'
  if (requested !== undefined && requested !== '') {
    const found = group.find((row) => row.id === requested)
    if (found === undefined) {
      const known = group.map((row) => row.id).join(', ')
      const error = new Error(`目录里没有${label}模型「${requested}」。可用：${known === '' ? '（空）' : known}`)
      error.invalidArgs = true
      throw error
    }
    return found
  }
  const first = group[0]
  if (first === undefined) {
    const error = new Error(`该区账号的产品配置里没有任何带 ${tag} 标签的模型（${label}）。`)
    error.invalidArgs = true
    throw error
  }
  return first
}

/**
 * 源仓库 resolveVideoParams：时长与分辨率按模型声明回落并校验。
 *
 * `seconds = 请求值 ?? 模型默认 ?? 5`，分辨率同样先看请求再回落到模型默认；
 * 拿得到模型声明时，越界值与不在列表里的分辨率/宽高比在本地就拒绝。
 */
export const VIDEO_ASPECT_RATIOS = ['16:9', '9:16', '1:1']

/**
 * 源仓库 resolveVideoParams：时长/分辨率/宽高比按模型声明回落并校验。
 *
 * 分辨率：目录没给列表时原样透传（不知道就别静默丢掉调用方给的值）；给了列表时
 * 先做**大小写无关**匹配并采纳目录的拼写，实在不支持时回落默认值并给一条告警，
 * 而不是把整次生成拦下。
 * 宽高比：文生视频只认源仓库固定的三档；参考模式只在目录允许清单里校验；
 * 首尾帧模式不校验也不发。
 */
export function resolveVideoParams(request, config, { isImageToVideo = false, referenceOnly = false } = {}) {
  const fail = (message) => {
    const error = new Error(message)
    error.invalidArgs = true
    return error
  }
  const warnings = []
  let seconds = request.seconds ?? config?.defaultSeconds ?? DEFAULT_VIDEO_SECONDS
  if (request.seconds !== undefined && config?.minSeconds !== undefined && config?.maxSeconds !== undefined) {
    if (seconds < config.minSeconds || seconds > config.maxSeconds) {
      throw fail(`workbuddy video: 时长必须在 ${config.minSeconds} 到 ${config.maxSeconds} 秒之间（给定 ${seconds}）。`)
    }
  }
  const resolutions = Array.isArray(config?.resolutions) ? config.resolutions : []
  const defaultResolution = config?.defaultResolution
  let resolution = defaultResolution
  if (request.resolution !== undefined) {
    const requested = request.resolution
    if (resolutions.length === 0) {
      resolution = requested
    } else {
      const matched = resolutions.includes(requested)
        ? requested
        : resolutions.find((one) => String(one).toLowerCase() === String(requested).toLowerCase())
      if (matched === undefined) {
        warnings.push(`resolution ${requested} 不被模型 ${request.model} 支持；改用 ${defaultResolution ?? '上游默认'}`)
        resolution = defaultResolution
      } else {
        resolution = matched
      }
    }
  }
  let aspectRatio
  if (referenceOnly) {
    if (request.aspectRatio !== undefined) {
      const allowed = Array.isArray(config?.aspectRatios) && config.aspectRatios.length > 0 ? config.aspectRatios : VIDEO_ASPECT_RATIOS
      if (!allowed.includes(request.aspectRatio)) {
        throw fail(`workbuddy video: 模型 ${request.model} 的 aspect_ratio 只能是 ${allowed.join('、')} 之一（给定 ${request.aspectRatio}）。`)
      }
      aspectRatio = request.aspectRatio
    }
  } else if (!isImageToVideo) {
    const chosen = request.aspectRatio ?? VIDEO_ASPECT_RATIOS[0]
    if (!VIDEO_ASPECT_RATIOS.includes(chosen)) {
      throw fail(`workbuddy video: aspect_ratio 只能是 ${VIDEO_ASPECT_RATIOS.join('、')} 之一（给定 ${chosen}）。`)
    }
    aspectRatio = chosen
  }
  return { seconds, resolution, aspectRatio, warnings }
}

/** 视频任务里的 URL：`data.data[].url`（源仓库）与 `videos[]` 两种形状都收。 */
function collectVideoUrls(data) {
  const urls = []
  for (const list of [data?.['data'], data?.['videos']]) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      const value = typeof item === 'string' ? item : (item?.['url'] ?? item?.['video_url'])
      if (typeof value === 'string' && value !== '' && !urls.includes(value)) urls.push(value)
    }
  }
  return urls
}

const countOf = (list) => (Array.isArray(list) ? list.length : 0)
/** 源仓库 hasVisualReferences：参考图与参考视频都算「视觉输入」。 */
export function hasVisualReferences(request) {
  return countOf(request.referenceImages) + countOf(request.referenceVideos) > 0
}

/**
 * 源仓库 validateVideoReferences 的规则：参考数量与模型声明对不上时在本地拒绝，
 * 而不是发上去等上游静默忽略、照样扣费。拿不到模型配置时只做「不混用」这一条
 * 不依赖配置的判断。
 */
export function validateVideoReferences(request, config) {
  const images = countOf(request.referenceImages)
  const videos = countOf(request.referenceVideos)
  const audios = countOf(request.referenceAudios)
  const total = images + videos + audios
  const model = request.model
  const fail = (message) => {
    const error = new Error(`workbuddy video: ${message}`)
    error.invalidArgs = true
    return error
  }
  const checkCount = (label, count, max) => {
    if (count === 0) return
    const limit = max ?? 0
    if (limit <= 0) throw fail(`模型 ${model} 在目录里没有声明支持参考${label}（收到 ${count} 个）。`)
    if (count > limit) throw fail(`模型 ${model} 最多收 ${limit} 个参考${label}，收到 ${count} 个。`)
  }
  if (config !== undefined) {
    checkCount('图', images, config.maxReferenceImages)
    checkCount('视频', videos, config.maxReferenceVideos)
    checkCount('音频', audios, config.maxReferenceAudios)
    if (config.maxReferenceMaterials !== undefined && total > config.maxReferenceMaterials) {
      throw fail(`模型 ${model} 的参考素材合计最多 ${config.maxReferenceMaterials} 个，收到 ${total} 个。`)
    }
    const hasFirst = request.image !== undefined
    const hasLast = request.lastImage !== undefined
    if (hasFirst && config.supportsFirstFrame === false) throw fail(`模型 ${model} 不支持首帧。`)
    if (hasLast && config.supportsFirstLastFrame === false) throw fail(`模型 ${model} 不支持尾帧。`)
    if (hasLast && !hasFirst && config.lastFrameRequiresFirstFrame === true) {
      throw fail(`模型 ${model} 给尾帧时必须同时给首帧（image）。`)
    }
    if ((hasFirst || hasLast) && total > 0 && config.framesExclusiveWithReferenceMaterials === true) {
      throw fail(`模型 ${model} 的首尾帧与参考素材不能同时给。`)
    }
    const kinds = [images, videos, audios].filter((count) => count > 0).length
    if (kinds > 1 && config.allowMixedReferenceMaterials !== true) {
      throw fail(`模型 ${model} 不允许混用参考图、参考视频、参考音频。`)
    }
    if (audios > 0 && config.referenceAudioRequiresVisualMaterial === true
      && request.image === undefined && request.lastImage === undefined && images === 0 && videos === 0) {
      throw fail(`模型 ${model} 给参考音频时还需要至少一个视觉素材。`)
    }
  }
}

/**
 * 源仓库 buildVideoBody 的字段规则：watermark:true 与 negative_prompt 总是带；
 * 首尾帧是裸 `image_url`/`last_image_url`，参考素材一一包一层；`extra_parameters`
 * 带 resolution 与 enable_audio，`aspect_ratio` 只在文生视频默认给出，或在参考
 * 模式里由调用方显式给出（首帧本身决定比例时上游不接受）。
 */
export function buildVideoBody(request, isImageToVideo) {
  const body = {
    prompt: request.prompt,
    model: request.model,
    // 源仓库总是发 seconds：请求值 → 模型默认 → 5。
    seconds: request.seconds ?? request.videoGeneration?.defaultSeconds ?? DEFAULT_VIDEO_SECONDS,
    negative_prompt: request.negativePrompt ?? '',
    watermark: true,
  }
  const image = request.image !== undefined ? normalizeImageInput(request.image) : undefined
  const lastImage = request.lastImage !== undefined ? normalizeImageInput(request.lastImage) : undefined
  if (image !== undefined) body.image_url = image
  if (lastImage !== undefined) body.last_image_url = lastImage
  const mapRefs = (list, key) => (Array.isArray(list) ? list.map((item) => ({ [key]: normalizeImageInput(item) })) : undefined)
  const referenceImages = mapRefs(request.referenceImages, 'image_url')
  const referenceVideos = mapRefs(request.referenceVideos, 'video_url')
  const referenceAudios = mapRefs(request.referenceAudios, 'audio_url')
  if (referenceImages !== undefined && referenceImages.length > 0) body.reference_images = referenceImages
  if (referenceVideos !== undefined && referenceVideos.length > 0) body.reference_videos = referenceVideos
  if (referenceAudios !== undefined && referenceAudios.length > 0) body.reference_audios = referenceAudios
  const extra = { resolution: request.resolution ?? request.videoGeneration?.defaultResolution, enable_audio: request.enableAudio ?? true }
  if (!isImageToVideo) {
    extra.aspect_ratio = request.aspectRatio ?? '16:9'
  } else if (image === undefined && lastImage === undefined && request.aspectRatio !== undefined) {
    extra.aspect_ratio = request.aspectRatio
  }
  body.extra_parameters = extra
  return { body, isImageToVideo }
}

/** 生视频：提交任务后轮询到出片。 */
export async function generateVideo(credential, {
  model, prompt, seconds, negativePrompt, image, lastImage, referenceImages, referenceVideos,
  referenceAudios, resolution, aspectRatio, enableAudio, videoGeneration, timeoutMs = 600_000, pollIntervalMs = 5_000,
} = {}) {
  // 源仓库 resolveVideoParams 的本地校验：长度上限、参考素材规则、时长区间。
  if (String(prompt ?? '').length > 2500) return { ok: false, invalidArgs: true, text: 'workbuddy video: prompt 不能超过 2500 字符。' }
  if (String(negativePrompt ?? '').length > 2500) return { ok: false, invalidArgs: true, text: 'workbuddy video: negative_prompt 不能超过 2500 字符。' }
  try {
    validateVideoReferences({ model, image, lastImage, referenceImages, referenceVideos, referenceAudios }, videoGeneration)
  } catch (error) {
    return { ok: false, invalidArgs: error.invalidArgs === true, text: error.message }
  }
  if (videoGeneration?.minSeconds !== undefined && videoGeneration?.maxSeconds !== undefined && seconds !== undefined) {
    if (seconds < videoGeneration.minSeconds || seconds > videoGeneration.maxSeconds) {
      return { ok: false, invalidArgs: true, text: `workbuddy video: 时长必须在 ${videoGeneration.minSeconds} 到 ${videoGeneration.maxSeconds} 秒之间（给定 ${seconds}）。` }
    }
  }
  const hasFrames = image !== undefined || lastImage !== undefined
  const referenceOnlyMode = !hasFrames && hasVisualReferences({ referenceImages, referenceVideos })
  const resolved = (() => {
    try {
      return {
        params: resolveVideoParams({ seconds, resolution, aspectRatio, model }, videoGeneration, {
          isImageToVideo: hasFrames || referenceOnlyMode,
          referenceOnly: referenceOnlyMode,
        }),
      }
    } catch (error) {
      return { error }
    }
  })()
  if (resolved.error) return { ok: false, invalidArgs: resolved.error.invalidArgs === true, text: resolved.error.message }
  const { seconds: finalSeconds, resolution: finalResolution, aspectRatio: finalAspect, warnings } = resolved.params
  const base = chatBaseOf(credential)
  const submitUrl = `${base}${VIDEO_GENERATIONS_PATH}`
  const referenceOnly = referenceOnlyMode
  const { body } = buildVideoBody({
    prompt,
    model,
    seconds: finalSeconds,
    videoGeneration,
    negativePrompt,
    image,
    lastImage,
    referenceImages,
    referenceVideos,
    referenceAudios,
    resolution: finalResolution,
    aspectRatio: finalAspect,
    enableAudio,
  }, hasFrames || referenceOnly)
  const submitted = await postJson(submitUrl, catalogHeaders(credential), body, timeoutMs)
  if (submitted.error) return { ok: false, text: describeNetworkError(submitted.error, submitUrl) }
  if (!submitted.response.ok || (submitted.envelope.code !== undefined && submitted.envelope.code !== 0)) {
    return { ok: false, status: submitted.response.status, text: describeFailure(submitted.response.status, submitted.envelope, submitUrl) }
  }
  const taskId = submitted.envelope.body?.['data']?.['id'] ?? submitted.envelope.body?.['id']
  if (typeof taskId !== 'string' || taskId === '') {
    return { ok: false, status: submitted.response.status, text: `上游 ${submitUrl} 没有返回任务 id（前 300 字）：${submitted.envelope.text.trim().slice(0, 300)}` }
  }
  const pollUrl = `${base}${VIDEO_TASKS_PATH}`
  const deadline = Date.now() + timeoutMs
  let lastText = ''
  let transientPolls = 0
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs))
    const polled = await postJson(pollUrl, catalogHeaders(credential), { task_id: taskId }, 60_000)
    if (polled.error) { lastText = describeNetworkError(polled.error, pollUrl); continue }
    // 4xx（含 429/6004）是确定的业务失败，必须当场报出；只有 5xx 与网络错误算瞬时。
    if (!polled.response.ok) {
      if (polled.response.status >= 500 && transientPolls < 3) {
        transientPolls += 1
        lastText = describeFailure(polled.response.status, polled.envelope, pollUrl)
        continue
      }
      return { ok: false, taskId, status: polled.response.status, text: describeFailure(polled.response.status, polled.envelope, pollUrl) }
    }
    if (polled.envelope.code !== undefined && polled.envelope.code !== 0) {
      return { ok: false, taskId, status: polled.response.status, text: describeFailure(polled.response.status, polled.envelope, pollUrl) }
    }
    const data = polled.envelope.body?.['data'] ?? polled.envelope.body
    const status = String(data?.['status'] ?? '').toLowerCase()
    // 源仓库的终态约定：`status === 'completed'` 完成，URL 在 `data.data[].url`。
    if (status === 'completed' || status === 'succeeded' || status === 'success') {
      const urls = collectVideoUrls(data)
      if (urls.length === 0) {
        return { ok: false, taskId, status: polled.response.status, text: `视频任务 ${taskId} 已完成但没有返回任何视频 URL（前 300 字）：${polled.envelope.text.trim().slice(0, 300)}` }
      }
      return { ok: true, taskId, urls, url: pollUrl, warnings }
    }
    const videos = Array.isArray(data?.['videos']) ? data['videos'] : []
    if (videos.length > 0) return { ok: true, taskId, urls: collectVideoUrls(data), url: pollUrl }
    if (status === 'failed' || status === 'error') {
      return { ok: false, taskId, text: `视频任务 ${taskId} 失败：${polled.envelope.text.trim().slice(0, 300)}` }
    }
    lastText = `任务 ${taskId} 仍在进行（status=${status || 'unknown'}）`
  }
  return { ok: false, taskId, text: `视频任务 ${taskId} 超时未完成（已提交，可能已扣费）。${lastText}` }
}

function formatStamp(date) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** 个人额度表：一单一次，窗口一年零一百天，和上游一致。 */
function creditsBody() {
  const now = new Date()
  const begin = formatStamp(now)
  const end = formatStamp(new Date(now.getTime() + 365 * 101 * 24 * 3600 * 1000))
  return JSON.stringify({
    PageNumber: 1,
    PageSize: 100,
    ProductCode: 'p_tcaca',
    Status: [0, 3],
    PackageEndTimeRangeBegin: begin,
    PackageEndTimeRangeEnd: end,
  })
}

function numberAt(object, keys) {
  for (const key of keys) {
    const value = object?.[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

/** 从个人额度响应里取「还剩多少」：只数 credits/credit 计量单位的包。 */
export function summarizeCredits(document) {
  const wrapper = document?.['Response'] && typeof document['Response'] === 'object' ? document['Response'] : document
  const inner = wrapper?.['Data'] && typeof wrapper['Data'] === 'object' ? wrapper['Data'] : wrapper
  const accounts = Array.isArray(inner?.['Accounts']) ? inner['Accounts'] : []
  let total = 0
  let packages = 0
  let nearest
  for (const entry of accounts) {
    if (!entry || typeof entry !== 'object' || entry['disabled'] === true) continue
    const unit = String(entry['CapacityUnit'] ?? '').toLowerCase()
    if (unit !== 'credits' && unit !== 'credit') continue
    const remaining = numberAt(entry, ['balance', 'remain', 'Credit', 'credit', 'Surplus', 'surplus', 'remainCredit'])
    if (remaining === undefined) continue
    total += remaining
    packages += 1
    const end = entry['PackageEndTime'] ?? entry['EndTime']
    if (typeof end === 'string') {
      const at = Date.parse(end)
      if (!Number.isNaN(at) && (nearest === undefined || at < nearest)) nearest = at
    }
  }
  return { total, packages, nearestExpiryMs: nearest, accountRows: accounts.length }
}


/** 积分余额：企业账号走企业表，个人账号走个人表（判别只看 enterpriseId）。 */
export async function fetchCredits(credential, { cnBase, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const base = billingBaseOf(credential, cnBase)
  const headers = billingHeaders(credential, cnBase)
  if (credential.enterpriseId) {
    const url = `${base}${ENTERPRISE_CREDITS_PATH}`
    const result = await postJson(url, headers, '{}', timeoutMs)
    if (result.error) return { ok: false, text: describeNetworkError(result.error, url) }
    if (!result.response.ok) return { ok: false, status: result.response.status, text: describeFailure(result.response.status, result.envelope, url) }
    const data = result.envelope.body?.['data'] ?? result.envelope.body
    const used = numberAt(data, ['credit'])
    const limit = numberAt(data, ['limitNum'])
    if (used === undefined || limit === undefined) {
      return { ok: false, text: `企业额度响应里没有 credit/limitNum（前 300 字）：${result.envelope.text.trim().slice(0, 300)}` }
    }
    return {
      ok: true,
      enterprise: true,
      url,
      text: [`企业账号额度：剩余 ${limit - used} / ${limit}（已用 ${used}）`,
        typeof data?.['cycleResetTime'] === 'string' ? `周期重置：${data['cycleResetTime']}` : ''].filter(Boolean).join('\n'),
    }
  }
  const url = `${base}${CREDITS_PATH}`
  const result = await postJson(url, headers, creditsBody(), timeoutMs)
  if (result.error) return { ok: false, text: describeNetworkError(result.error, url) }
  if (!result.response.ok) return { ok: false, status: result.response.status, text: describeFailure(result.response.status, result.envelope, url) }
  if (result.envelope.code !== undefined && result.envelope.code !== 0) {
    return { ok: false, text: describeFailure(result.response.status, result.envelope, url) }
  }
  const summary = summarizeCredits(result.envelope.body?.['data'] ?? result.envelope.body)
  if (summary.packages === 0) {
    return {
      ok: false,
      text: `个人额度表这次没有返回任何 credits 计量单位的包（读到 ${summary.accountRows} 行）。原始响应前 500 字：${result.envelope.text.trim().slice(0, 500)}`,
    }
  }
  const lines = [`可用积分：${summary.total}（${summary.packages} 个积分包）`]
  if (summary.nearestExpiryMs !== undefined) lines.push(`最近到期：${new Date(summary.nearestExpiryMs).toISOString()}`)
  lines.push('只读：本次调用不消耗积分，也不改动账号状态。')
  return { ok: true, total: summary.total, packages: summary.packages, url, text: lines.join('\n') }
}

/** 签到状态：只读。国内版专有。 */
export async function fetchCheckinStatus(credential, { cnBase, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const url = `${billingBaseOf(credential, cnBase)}${CHECKIN_STATUS_PATH}`
  const result = await postJson(url, billingHeaders(credential, cnBase), '{}', timeoutMs)
  if (result.error) return { ok: false, text: describeNetworkError(result.error, url) }
  if (!result.response.ok || (result.envelope.code !== undefined && result.envelope.code !== 0)) {
    return { ok: false, status: result.response.status, text: describeFailure(result.response.status, result.envelope, url) }
  }
  const data = result.envelope.body?.['data'] ?? result.envelope.body
  const lines = ['签到状态（只读）：']
  for (const key of ['today_checked', 'checked', 'continuous_days', 'next_streak_day', 'streak_bonus_days', 'streak_bonus_credit', 'claim_button_text']) {
    if (data?.[key] !== undefined) lines.push(`  ${key}: ${String(data[key])}`)
  }
  if (lines.length === 1) lines.push(`  原始响应：${result.envelope.text.trim().slice(0, 400)}`)
  return { ok: true, url, text: lines.join('\n') }
}

/** 领取今日签到奖励：会改动账号状态，只在用户明确要求时调用。 */
export async function claimCheckin(credential, { cnBase, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const url = `${billingBaseOf(credential, cnBase)}${CHECKIN_CLAIM_PATH}`
  const result = await postJson(url, billingHeaders(credential, cnBase), '{}', timeoutMs)
  if (result.error) return { ok: false, text: describeNetworkError(result.error, url) }
  if (!result.response.ok || (result.envelope.code !== undefined && result.envelope.code !== 0)) {
    return { ok: false, status: result.response.status, text: describeFailure(result.response.status, result.envelope, url) }
  }
  const data = result.envelope.body?.['data'] ?? result.envelope.body
  const credit = numberAt(data, ['credit'])
  const streak = numberAt(data, ['streak_days', 'streakDays'])
  const lines = ['已提交今日签到。']
  if (credit !== undefined) lines.push(`本次获得积分：${credit}`)
  if (streak !== undefined) lines.push(`连续签到天数：${streak}`)
  if (credit === undefined && streak === undefined) lines.push(`上游响应：${result.envelope.text.trim().slice(0, 300)}`)
  return { ok: true, url, text: lines.join('\n') }
}

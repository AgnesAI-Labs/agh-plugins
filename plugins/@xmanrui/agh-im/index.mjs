// Agnes 社区插件：即时通讯渠道投递。
//
// 上游包是一个面向十余个 IM 平台的会话网关：每个平台有独立的运行时、凭据
// 存储与消息渲染，入站消息（机器人收到的群聊/私聊消息）被送进宿主会话，出站
// 回复再按平台能力（长度上限、Markdown 支持、@ 提及、审批卡片）渲染回去。
//
// 社区插件能完整承担其中的出站投递面，因此这里保留两件事：
//   1. im_send_message —— 用各平台自己的 HTTP 协议发文本，按该平台字符上限在
//      换行处安全分片，超长自动续发；凭据缺失、目标缺失、服务端拒绝时返回可读
//      的文本而不是抛错。
//   2. im_channel_status —— 只读报告每个渠道的凭据/目标/上限，并说明缺什么、
//      往哪儿填；不发起任何网络请求。
//
// 入站方向需要宿主提供长连接（长轮询 / WebSocket）与把外部消息注入为会话输入
// 的能力，这不在社区插件的工具/技能面内，故由 im-channel-delivery 技能写明边
// 界与替代做法（把宿主会话的产出通过本插件工具转发到群里）。

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { appendFile, copyFile, mkdir, readFile } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import tls from 'node:tls'
import { fileURLToPath } from 'node:url'

const Kind = Symbol.for('TypeBox.Kind')
const TypeBoxOptional = Symbol.for('TypeBox.Optional')

const here = path.dirname(fileURLToPath(import.meta.url))

/** 各渠道的协议细节：字符上限、凭据环境变量、目标字段名。上限取自上游实现的渲染常量。 */
const CHANNELS = {
  telegram: {
    label: 'Telegram',
    limit: 4096,
    tokenEnv: 'AGH_IM_TELEGRAM_BOT_TOKEN',
    targetLabel: 'chat_id',
    targetEnv: 'AGH_IM_TELEGRAM_CHAT_ID',
    endpoint: 'https://api.telegram.org',
  },
  slack: {
    label: 'Slack',
    limit: 3900,
    tokenEnv: 'AGH_IM_SLACK_BOT_TOKEN',
    targetLabel: 'channel',
    targetEnv: 'AGH_IM_SLACK_CHANNEL',
    endpoint: 'https://slack.com/api/chat.postMessage',
  },
  discord: {
    label: 'Discord',
    limit: 2000,
    tokenEnv: 'AGH_IM_DISCORD_BOT_TOKEN',
    targetLabel: 'channel_id',
    targetEnv: 'AGH_IM_DISCORD_CHANNEL_ID',
    endpoint: 'https://discord.com/api/v10',
  },
  matrix: {
    label: 'Matrix',
    limit: 16000,
    tokenEnv: 'AGH_IM_MATRIX_ACCESS_TOKEN',
    targetLabel: 'room_id',
    targetEnv: 'AGH_IM_MATRIX_ROOM_ID',
    endpointFromEnv: 'AGH_IM_MATRIX_HOMESERVER_URL',
  },
  feishu: {
    label: '飞书/Lark 自建应用',
    limit: 4000,
    tokenEnv: 'AGH_IM_FEISHU_APP_ID',
    secretEnv: 'AGH_IM_FEISHU_APP_SECRET',
    targetLabel: 'chat_id',
    targetEnv: 'AGH_IM_FEISHU_CHAT_ID',
    endpoint: 'https://open.feishu.cn',
  },
  wecomApp: {
    label: '企业微信自建应用',
    limit: 2000,
    tokenEnv: 'AGH_IM_WECOM_APP_CORP_ID',
    secretEnv: 'AGH_IM_WECOM_APP_CORP_SECRET',
    extraEnv: 'AGH_IM_WECOM_APP_AGENT_ID',
    targetLabel: 'touser',
    targetEnv: 'AGH_IM_WECOM_APP_TOUSER',
    endpoint: 'https://qyapi.weixin.qq.com',
  },
  qq: {
    label: 'QQ 官方机器人',
    limit: 1800,
    tokenEnv: 'AGH_IM_QQ_APP_ID',
    secretEnv: 'AGH_IM_QQ_CLIENT_SECRET',
    targetLabel: 'openid（group:<群openid> 或 user:<用户openid>）',
    targetEnv: 'AGH_IM_QQ_TARGET',
    endpoint: 'https://api.sgroup.qq.com',
    tokenEndpoint: 'https://bots.qq.com/app/getAppAccessToken',
  },
  email: {
    label: '邮箱（SMTP）',
    limit: 100_000,
    tokenEnv: 'AGH_IM_EMAIL_SMTP_USER',
    secretEnv: 'AGH_IM_EMAIL_SMTP_PASS',
    extraEnv: 'AGH_IM_EMAIL_SMTP_HOST',
    targetLabel: '收件人地址',
    targetEnv: 'AGH_IM_EMAIL_TO',
    portEnv: 'AGH_IM_EMAIL_SMTP_PORT',
    fromEnv: 'AGH_IM_EMAIL_FROM',
  },
  webhook: {
    label: 'Webhook',
    limit: 20000,
    targetLabel: 'webhook_url',
    targetEnv: 'AGH_IM_WEBHOOK_URL',
    styleEnv: 'AGH_IM_WEBHOOK_STYLE',
  },
}

const CHANNEL_NAMES = Object.keys(CHANNELS)

/** 自定义机器人 Webhook 支持的报文形状：纯文本、钉钉/企微 text 包、飞书/Lark text 包。 */
const WEBHOOK_STYLES = ['text', 'dingtalk', 'wecom', 'lark']

const SEND_TIMEOUT_MS = 15_000

const sendParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    channel: {
      [Kind]: 'String',
      type: 'string',
      enum: CHANNEL_NAMES,
      description: '目标渠道；webhook 表示用户在渠道侧创建的自定义机器人地址。',
    },
    text: {
      [Kind]: 'String',
      type: 'string',
      description: '要发送的文本。超过该渠道上限时会在换行处切分并按顺序续发，返回值说明切片数量。',
    },
    target: {
      [Kind]: 'String',
      [TypeBoxOptional]: 'Optional',
      type: 'string',
      description: '会话标识：Telegram chat_id、Slack channel、Discord channel_id、Matrix room_id 或 webhook 完整地址。省略时取该渠道的目标环境变量。',
    },
    markdown: {
      [Kind]: 'Boolean',
      [TypeBoxOptional]: 'Optional',
      type: 'boolean',
      description: '为 true 时按渠道支持的 Markdown 形态发送（Telegram MarkdownV2、Slack/Discord markdown、Matrix org.matrix.custom.html 之外的纯文本回退）。',
    },
    dryRun: {
      [Kind]: 'Boolean',
      [TypeBoxOptional]: 'Optional',
      type: 'boolean',
      description: '为 true 时只做校验与分片，返回将要发出的切片摘要，不发起网络请求。',
    },
    attachments: {
      [Kind]: 'Array',
      [TypeBoxOptional]: 'Optional',
      type: 'array',
      items: { [Kind]: 'String', type: 'string' },
      description: '要随消息上传的附件：im_return_file 返回的 artifactId 或文件名；仅 telegram、discord 实现了上传。',
    },
  },
  required: ['channel', 'text'],
  additionalProperties: false,
}

const statusParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    channel: {
      [Kind]: 'String',
      [TypeBoxOptional]: 'Optional',
      type: 'string',
      enum: CHANNEL_NAMES,
      description: '只看某一个渠道；省略时列出全部渠道。',
    },
  },
  additionalProperties: false,
}

const sendMeta = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: true,
}

const statusMeta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
}

function readEnv(name) {
  if (!name) return ''
  const value = process.env[name]
  return typeof value === 'string' ? value.trim() : ''
}

/** 只保留可诊断的部分：令牌一律脱敏，URL 只留 origin 与路径。 */
function redact(raw) {
  if (typeof raw !== 'string' || raw === '') return ''
  return raw
    .replace(/(bot)[A-Za-z0-9:_-]{8,}/g, '$1***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/g, '$1***')
    .replace(/(access_token=)[^&\s]+/g, '$1***')
    .replace(/(token=)[^&\s]+/g, '$1***')
}

function originOf(raw) {
  try {
    return new URL(raw).origin
  } catch {
    return ''
  }
}

/**
 * 在换行处切分，且不把 surrogate pair 劈成两半；单个超长换行段再按硬上限切。
 * 与上游 markdown-chunks 的取舍一致：优先保住结构（换行/分段），不做 Markdown 解析。
 */
export function splitForLimit(text, limit) {
  const chunks = []
  const source = String(text ?? '')
  if (source === '') return ['']
  let remaining = source
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf('\n', limit - 1)
    if (cut <= 0) cut = Math.min(limit, remaining.length)
    else cut += 1
    const code = remaining.charCodeAt(cut - 1)
    const next = remaining.charCodeAt(cut)
    if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) cut -= 1
    if (cut <= 0) cut = Math.min(limit, remaining.length)
    chunks.push(remaining.slice(0, cut))
    remaining = remaining.slice(cut)
  }
  if (remaining !== '') chunks.push(remaining)
  return chunks
}

function resolveTarget(channel, spec, args) {
  const explicit = typeof args?.target === 'string' ? args.target.trim() : ''
  if (explicit !== '') return explicit
  return readEnv(spec.targetEnv)
}

function missingCredentialReport(channel, spec, target) {
  const lines = [`未发送：${spec.label} 渠道还缺配置。`]
  if (spec.tokenEnv && readEnv(spec.tokenEnv) === '') {
    lines.push(`- 凭据缺失：请设置环境变量 ${spec.tokenEnv}（渠道侧机器人/应用页签里签发的令牌）。`)
  }
  if (spec.endpointFromEnv && readEnv(spec.endpointFromEnv) === '') {
    lines.push(`- 服务端地址缺失：请设置环境变量 ${spec.endpointFromEnv}，例如用户自己 homeserver 的根地址。`)
  }
  if (spec.secretEnv && readEnv(spec.secretEnv) === '') {
    lines.push(`- 密钥缺失：请设置环境变量 ${spec.secretEnv}。`)
  }
  if (spec.extraEnv && readEnv(spec.extraEnv) === '') {
    lines.push(`- 附加参数缺失：请设置环境变量 ${spec.extraEnv}（${channel === 'email' ? 'SMTP 服务器地址' : '应用 AgentId'}）。`)
  }
  if (target === '') {
    lines.push(`- 目标缺失：请传 target（${spec.targetLabel}），或设置 ${spec.targetEnv} 作为默认值。`)
  }
  if (spec.styleEnv) {
    const style = readEnv(spec.styleEnv)
    lines.push(`- 报文形状：默认 text；钉钉/企微机器人设 ${spec.styleEnv}=dingtalk 或 wecom，飞书/Lark 设 lark。`)
  }
  lines.push('本次没有发出任何请求；把上面缺的项补齐后重试即可。')
  return lines.join('\n')
}

function buildWebhookBody(style, text) {
  if (style === 'dingtalk') return { msgtype: 'text', text: { content: text } }
  if (style === 'wecom') return { msgtype: 'text', text: { content: text } }
  if (style === 'lark') return { msg_type: 'text', content: { text } }
  return { text }
}

async function getJson(url, { headers = {} } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS)
  try {
    const response = await fetch(url, { headers, signal: controller.signal })
    const raw = await response.text()
    let parsed = null
    try {
      parsed = raw ? JSON.parse(raw) : null
    } catch {
      parsed = null
    }
    return { status: response.status, ok: response.ok, raw: raw.slice(0, 600), parsed }
  } finally {
    clearTimeout(timer)
  }
}

async function postJson(url, { headers = {}, body, form } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: form ? { ...headers } : { 'content-type': 'application/json', ...headers },
      body: form || JSON.stringify(body),
      signal: controller.signal,
    })
    const raw = await response.text()
    let parsed = null
    try {
      parsed = raw ? JSON.parse(raw) : null
    } catch {
      parsed = null
    }
    return { status: response.status, ok: response.ok, raw: raw.slice(0, 600), parsed }
  } finally {
    clearTimeout(timer)
  }
}

/** 把一次发送的结果翻译成「发出去了 / 被服务端拒绝了」两类，拒绝时带上服务端原话。 */
function describeRefusal(spec, result) {
  const detail = redact(result.raw || '(空响应)')
  const heading = `${spec.label} 拒绝了这次发送（HTTP ${result.status}）。`
  let hint = ''
  if (result.status === 401 || result.status === 403) {
    hint = '凭据无效或权限不足：核对令牌本身、机器人是否已加入该群/频道，以及令牌是否属于同一应用。'
  } else if (result.status === 429) {
    hint = '触发渠道限速：稍后重试，或降低发送频率（上游对单会话默认每分钟 15 条）。'
  } else if (result.status === 404) {
    hint = `目标不存在：确认 ${spec.targetLabel} 的取值。`
  } else if (result.status >= 500) {
    hint = '渠道侧临时故障：稍后重试。'
  } else {
    hint = '按服务端原话修正参数后重试。'
  }
  return `${heading}\n${hint}\n服务端响应：${detail}`
}

/** MarkdownV2 的保留字符必须逐字反斜线转义，否则 Telegram 直接 400。 */
export function escapeMarkdownV2(text) {
  return String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/([_*[\]()~`>#+\-=|{}.!])/g, '\\$1')
}

async function sendChunk(channel, spec, chunk, target, markdown) {
  if (channel === 'telegram') {
    const token = readEnv(spec.tokenEnv)
    const url = `${spec.endpoint}/bot${token}/sendMessage`
    const body = { chat_id: target, text: markdown ? escapeMarkdownV2(chunk) : chunk, disable_web_page_preview: true }
    if (markdown) body.parse_mode = 'MarkdownV2'
    return postJson(url, { body })
  }
  if (channel === 'slack') {
    const token = readEnv(spec.tokenEnv)
    const body = { channel: target, text: chunk }
    if (markdown) body.mrkdwn = true
    return postJson(spec.endpoint, { headers: { authorization: `Bearer ${token}` }, body })
  }
  if (channel === 'discord') {
    const token = readEnv(spec.tokenEnv)
    const url = `${spec.endpoint}/channels/${encodeURIComponent(target)}/messages`
    return postJson(url, { headers: { authorization: `Bot ${token}` }, body: { content: chunk } })
  }
  if (channel === 'matrix') {
    const token = readEnv(spec.tokenEnv)
    const base = readEnv(spec.endpointFromEnv).replace(/\/+$/, '')
    const txn = `agh-im-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const url = `${base}/_matrix/client/v3/rooms/${encodeURIComponent(target)}/send/m.room.message/${txn}`
    return postJson(url, {
      headers: { authorization: `Bearer ${token}` },
      body: { msgtype: 'm.text', body: chunk },
    })
  }
  if (channel === 'feishu') {
    const tokenResult = await postJson(`${spec.endpoint}/open-apis/auth/v3/tenant_access_token/internal`, {
      body: { app_id: readEnv(spec.tokenEnv), app_secret: readEnv(spec.secretEnv) },
    })
    const token = tokenResult.parsed?.tenant_access_token
    if (tokenResult.parsed?.code !== 0 || !token) {
      return { status: tokenResult.status, ok: false, parsed: tokenResult.parsed, raw: `tenant_access_token: ${tokenResult.raw}` }
    }
    return postJson(`${spec.endpoint}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
      headers: { authorization: `Bearer ${token}` },
      body: { receive_id: target, msg_type: 'text', content: JSON.stringify({ text: chunk }) },
    })
  }
  if (channel === 'wecomApp') {
    const corpId = encodeURIComponent(readEnv(spec.tokenEnv))
    const corpSecret = encodeURIComponent(readEnv(spec.secretEnv))
    const tokenResult = await getJson(`${spec.endpoint}/cgi-bin/gettoken?corpid=${corpId}&corpsecret=${corpSecret}`)
    const token = tokenResult.parsed?.access_token
    if (tokenResult.parsed?.errcode !== 0 || !token) {
      return { status: tokenResult.status, ok: false, parsed: tokenResult.parsed, raw: `gettoken: ${tokenResult.raw}` }
    }
    const agentId = Number(readEnv(spec.extraEnv))
    return postJson(`${spec.endpoint}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`, {
      body: { touser: target, msgtype: 'text', text: { content: chunk }, agentid: Number.isFinite(agentId) ? agentId : 0 },
    })
  }
  if (channel === 'qq') {
    const tokenResult = await postJson(spec.tokenEndpoint, {
      body: { appId: readEnv(spec.tokenEnv), clientSecret: readEnv(spec.secretEnv) },
    })
    const token = tokenResult.parsed?.access_token
    if (!token) return { status: tokenResult.status, ok: false, parsed: tokenResult.parsed, raw: `getAppAccessToken: ${tokenResult.raw}` }
    const [scope, id] = String(target).includes(':') ? [String(target).split(':')[0], String(target).split(':').slice(1).join(':')] : ['group', String(target)]
    const route = scope === 'user' ? `/v2/users/${encodeURIComponent(id)}/messages` : `/v2/groups/${encodeURIComponent(id)}/messages`
    return postJson(`${spec.endpoint}${route}`, {
      headers: { authorization: `QQBot ${token}` },
      body: { content: chunk, msg_type: 0, msg_seq: 1 },
    })
  }
  if (channel === 'email') {
    return smtpSend({
      host: readEnv(spec.extraEnv),
      port: Number(readEnv(spec.portEnv) || 465),
      user: readEnv(spec.tokenEnv),
      pass: readEnv(spec.secretEnv),
      from: readEnv(spec.fromEnv) || readEnv(spec.tokenEnv),
      to: target,
      subject: 'AGH IM 消息',
      text: chunk,
    })
  }
  const style = readEnv(spec.styleEnv) || 'text'
  const url = target
  return postJson(url, { body: buildWebhookBody(WEBHOOK_STYLES.includes(style) ? style : 'text', chunk) })
}

function assemblySummary(spec, chunks) {
  if (chunks.length === 1) return ''
  return `\n原文 ${chunks.reduce((sum, item) => sum + item.length, 0)} 字符，超过 ${spec.label} 单条上限 ${spec.limit}，已按换行切成 ${chunks.length} 条依次发送。`
}

const ATTACHMENT_CHANNELS = ['telegram', 'discord']

async function readReturnQueue() {
  const dir = returnDir()
  if (dir === '') return []
  let raw = ''
  try {
    raw = await readFile(path.join(dir, 'return-queue.jsonl'), 'utf8')
  } catch {
    return []
  }
  const rows = []
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    try {
      rows.push(JSON.parse(line))
    } catch {
      continue
    }
  }
  return rows
}

async function resolveAttachments(refs) {
  const wanted = (Array.isArray(refs) ? refs : []).map((item) => String(item ?? '').trim()).filter((item) => item !== '')
  if (wanted.length === 0) return { resolved: [], missing: [] }
  const queue = await readReturnQueue()
  const resolved = []
  const missing = []
  for (const ref of wanted) {
    const row = queue.find((entry) => entry.artifactId === ref || entry.fileName === ref)
    if (!row || typeof row.filePath !== 'string') {
      missing.push(ref)
      continue
    }
    resolved.push({ artifactId: row.artifactId || ref, fileName: row.fileName || path.basename(row.filePath), filePath: row.filePath })
  }
  return { resolved, missing }
}

export async function uploadAttachment(channel, spec, target, item) {
  const bytes = await readFile(item.filePath)
  const form = new FormData()
  form.append('chat_id', target)
  if (channel === 'telegram') {
    const botCred = readEnv(spec.tokenEnv)
    const url = `${spec.endpoint}/bot${botCred}/sendDocument`
    form.append('document', new Blob([bytes]), item.fileName)
    return postJson(url, { form })
  }
  const botCred = readEnv(spec.tokenEnv)
  const url = `${spec.endpoint}/channels/${encodeURIComponent(target)}/messages`
  form.append('payload_json', JSON.stringify({ content: '' }))
  form.append('files[0]', new Blob([bytes]), item.fileName)
  return postJson(url, { headers: { authorization: `Bot ${botCred}` }, form })
}

async function sendMessage(args) {
  const channel = typeof args?.channel === 'string' ? args.channel.trim() : ''
  const spec = CHANNELS[channel]
  if (!spec) {
    return {
      content: [{ type: 'text', text: `未知渠道 "${channel}"。可用渠道：${CHANNEL_NAMES.join('、')}。` }],
      isError: true,
    }
  }
  const text = typeof args?.text === 'string' ? args.text : ''
  if (text.trim() === '') {
    return { content: [{ type: 'text', text: `未发送：text 为空。${spec.label} 不接受空消息。` }], isError: true }
  }

  const target = resolveTarget(channel, spec, args)
  const needsToken = Boolean(spec.tokenEnv)
  const tokenMissing = needsToken && readEnv(spec.tokenEnv) === ''
  const secretMissing = Boolean(spec.secretEnv) && readEnv(spec.secretEnv) === ''
  const extraMissing = Boolean(spec.extraEnv) && readEnv(spec.extraEnv) === ''
  const homeserverMissing = Boolean(spec.endpointFromEnv) && readEnv(spec.endpointFromEnv) === ''
  if (tokenMissing || secretMissing || extraMissing || homeserverMissing || target === '') {
    return { content: [{ type: 'text', text: missingCredentialReport(channel, spec, target) }], isError: true }
  }

  const chunks = splitForLimit(text, spec.limit)
  if (args?.dryRun === true) {
    const preview = chunks
      .map((chunk, index) => `#${index + 1} (${chunk.length} 字符) ${chunk.slice(0, 60).replace(/\n/g, ' ')}`)
      .join('\n')
    return {
      content: [
        {
          type: 'text',
          text: `试跑：${spec.label} 单条上限 ${spec.limit}，切分 ${chunks.length} 条，未发起网络请求。\n${preview}${assemblySummary(spec, chunks)}`,
        },
      ],
    }
  }

  const markdown = args?.markdown === true
  let sent = 0
  for (const chunk of chunks) {
    let result
    try {
      result = await sendChunk(channel, spec, chunk, target, markdown)
    } catch (error) {
      const reason = error?.name === 'AbortError' ? `超时（${SEND_TIMEOUT_MS}ms）` : redact(String(error?.message || error))
      return {
        content: [
          {
            type: 'text',
            text: `发送中断：第 ${sent + 1}/${chunks.length} 条未能送达 ${spec.label}（${originOf(spec.endpoint || readEnv(spec.endpointFromEnv) || target) || '渠道端点'}）：${reason}\n已成功 ${sent} 条；网络或 DNS 不可达时先确认本机出网策略。`,
          },
        ],
        isError: true,
      }
    }
    const providerError = result.parsed && (result.parsed.ok === false || (result.parsed.errcode !== undefined && result.parsed.errcode !== 0) || (result.parsed.code !== undefined && result.parsed.code !== 0) || (result.parsed.StatusCode !== undefined && result.parsed.StatusCode !== 0))
    if (!result.ok || providerError) {
      return {
        content: [{ type: 'text', text: describeRefusal(spec, result) + (sent > 0 ? `\n此前已送达 ${sent} 条。` : '') }],
        isError: true,
      }
    }
    sent += 1
  }

  const where = channel === 'webhook' ? '自定义机器人地址' : `${spec.targetLabel} ${target}`
  const requested = Array.isArray(args?.attachments) ? args.attachments : []
  let attachmentNote = ''
  if (requested.length > 0) {
    if (!ATTACHMENT_CHANNELS.includes(channel)) {
      return {
        content: [
          {
            type: 'text',
            text: `已发送 ${sent} 条文本到 ${spec.label}（${where}）。附件未发送：${spec.label} 的上传接口不在本插件已实现的附件通道内（支持 ${ATTACHMENT_CHANNELS.join('、')}）；请改用支持上传的渠道，或提供该渠道的上传实现。`,
          },
        ],
        isError: true,
      }
    }
    const { resolved, missing } = await resolveAttachments(requested)
    if (missing.length > 0) {
      return {
        content: [
          {
            type: 'text',
            text: `已发送 ${sent} 条文本到 ${spec.label}（${where}）。以下附件不在 return-queue.jsonl 中：${missing.join('、')}；先调用 im_return_file 登记后再发。`,
          },
        ],
        isError: true,
      }
    }
    const delivered = []
    for (const item of resolved) {
      let uploaded
      try {
        uploaded = await uploadAttachment(channel, spec, target, item)
      } catch (error) {
        return {
          content: [{ type: 'text', text: `文本已发送，但附件 ${item.fileName} 上传失败：${redact(String(error?.message || error))}` }],
          isError: true,
        }
      }
      if (!uploaded.ok) return { content: [{ type: 'text', text: `${describeRefusal(spec, uploaded)}\n附件：${item.fileName}（${item.artifactId}）` }], isError: true }
      delivered.push(`${item.fileName}（${item.artifactId}）`)
    }
    attachmentNote = `\n已上传附件 ${delivered.length} 个：${delivered.join('、')}。`
  }
  return {
    content: [
      {
        type: 'text',
        text: `已发送 ${sent} 条到 ${spec.label}（${where}）${markdown ? '，Markdown 形态' : ''}。${assemblySummary(spec, chunks)}${attachmentNote}`,
      },
    ],
  }
}

function channelRow(channel, spec) {
  const parts = [`${spec.label}（${channel}）上限 ${spec.limit} 字符`]
  if (spec.tokenEnv) {
    parts.push(readEnv(spec.tokenEnv) === '' ? `令牌未配置 ← ${spec.tokenEnv}` : '令牌已配置')
  }
  if (spec.endpointFromEnv) {
    const base = readEnv(spec.endpointFromEnv)
    parts.push(base === '' ? `homeserver 未配置 ← ${spec.endpointFromEnv}` : `homeserver ${originOf(base) || '（地址无法解析）'}`)
  }
  if (spec.secretEnv) {
    parts.push(readEnv(spec.secretEnv) === '' ? `密钥未配置 ← ${spec.secretEnv}` : '密钥已配置')
  }
  if (spec.extraEnv) {
    parts.push(readEnv(spec.extraEnv) === '' ? `附加参数未配置 ← ${spec.extraEnv}` : '附加参数已配置')
  }
  if (spec.portEnv) {
    parts.push(readEnv(spec.portEnv) === '' ? `端口未配置 ← ${spec.portEnv}（默认 465）` : `端口 ${readEnv(spec.portEnv)}`)
  }
  const target = readEnv(spec.targetEnv)
  parts.push(target === '' ? `默认${spec.targetLabel}未配置 ← ${spec.targetEnv}` : `默认${spec.targetLabel}已配置`)
  if (spec.styleEnv) parts.push(`报文形状 ${readEnv(spec.styleEnv) || 'text'}`)
  return `- ${parts.join('；')}`
}

function statusReport(args) {
  const only = typeof args?.channel === 'string' ? args.channel.trim() : ''
  if (only !== '' && !CHANNELS[only]) {
    return { content: [{ type: 'text', text: `未知渠道 "${only}"。可用渠道：${CHANNEL_NAMES.join('、')}。` }], isError: true }
  }
  const names = only === '' ? CHANNEL_NAMES : [only]
  const lines = ['即时通讯渠道投递状态（只读，未发起网络请求）']
  for (const name of names) {
    const spec = CHANNELS[name]
    lines.push(channelRow(name, spec))
    if (name === 'webhook') {
      lines.push(`  · 报文形状可选 ${WEBHOOK_STYLES.join(' / ')}，默认 text（{"text": "..."}）。`)
    }
  }
  const ready = names.filter((name) => {
    const spec = CHANNELS[name]
    const tokenOk = !spec.tokenEnv || readEnv(spec.tokenEnv) !== ''
    const baseOk = !spec.endpointFromEnv || readEnv(spec.endpointFromEnv) !== ''
    const secretOk = !spec.secretEnv || readEnv(spec.secretEnv) !== ''
    const extraOk = !spec.extraEnv || readEnv(spec.extraEnv) !== ''
    return tokenOk && baseOk && secretOk && extraOk && readEnv(spec.targetEnv) !== ''
  })
  lines.push(
    ready.length === 0
      ? '可用渠道：暂无完整配置。按上面缺项补齐环境变量后重试；也可调用 im_send_message 并显式传 target。'
      : `可用渠道：${ready.map((name) => CHANNELS[name].label).join('、')}。发送前可用 im_send_message 的 dryRun 预览分片。`,
  )
  lines.push('入站方向（把群聊消息送进会话）需要宿主的常驻监听与会话注入，本插件不提供；替代做法见 im-channel-delivery 技能。')
  return { content: [{ type: 'text', text: lines.join('\n') }] }
}

export function smtpSend({ host, port, user, pass, from, to, subject, text }) {
  return new Promise((resolve) => {
    const secure = port === 465
    const auth = user !== '' && pass !== ''
    let socket = secure ? tls.connect({ host, port, servername: host }) : net.connect({ host, port })
    let buffer = ''
    let block = []
    let state = 'greeting'
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      try {
        socket.removeAllListeners()
        socket.destroy()
      } catch {}
      resolve(result)
    }
    const fail = (message, status = 0) => finish({ status, ok: false, raw: String(message).slice(0, 400), parsed: null })
    const sendLine = (line) => socket.write(`${line}\r\n`)
    const payload = `From: ${from}\r\nTo: ${to}\r\nSubject: =?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(text, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n')}\r\n.\r\n`

    const startMail = () => {
      state = 'mail'
      sendLine(`MAIL FROM:<${from}>`)
    }
    const startAuth = () => {
      if (!auth) return startMail()
      state = 'auth-user'
      sendLine('AUTH LOGIN')
    }
    const onReply = (code, lines) => {
      const detail = lines.join(' | ')
      if (code >= 400) return fail(`${state} 阶段被拒绝（${code}）：${detail}`, code)
      switch (state) {
        case 'greeting':
          state = 'ehlo'
          return sendLine('EHLO agh-im')
        case 'ehlo': {
          const caps = detail.toUpperCase()
          if (!secure) {
            if (caps.includes('STARTTLS')) {
              state = 'starttls'
              return sendLine('STARTTLS')
            }
            if (port === 587) return fail('SMTP 服务器未提供 STARTTLS；拒绝在明文连接上发送凭据', code)
          }
          return startAuth()
        }
        case 'starttls': {
          const plain = socket
          plain.removeAllListeners('data')
          buffer = ''
          block = []
          socket = tls.connect({ socket: plain, servername: host })
          wire()
          state = 'ehlo-tls'
          return sendLine('EHLO agh-im')
        }
        case 'ehlo-tls':
          return startAuth()
        case 'auth-user':
          state = 'auth-pass'
          return sendLine(Buffer.from(pass, 'utf8').toString('base64'))
        case 'auth-pass':
          return startMail()
        case 'mail':
          state = 'rcpt'
          return sendLine(`RCPT TO:<${to}>`)
        case 'rcpt':
          state = 'data'
          return sendLine('DATA')
        case 'data':
          state = 'body'
          return socket.write(payload)
        case 'body':
          state = 'quit'
          return sendLine('QUIT')
        case 'quit':
          return finish({ status: 221, ok: true, raw: `${host}:${port} 已接收`, parsed: null })
        default:
          return fail(`SMTP 状态机异常：${state}`, code)
      }
    }
    const onData = (chunk) => {
      buffer += chunk.toString('utf8')
      let newline = buffer.indexOf('\r\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 2)
        block.push(line)
        const complete = /^\d{3}(?: |$)/.test(line)
        if (complete) {
          const code = Number(line.slice(0, 3))
          const lines = block
          block = []
          onReply(code, lines)
          if (settled) return
        }
        newline = buffer.indexOf('\r\n')
      }
    }
    const wire = () => {
      socket.setTimeout(SEND_TIMEOUT_MS, () => fail('SMTP 超时'))
      socket.on('error', (error) => fail(`SMTP 连接失败：${error?.message || error}`))
      socket.on('data', onData)
    }
    wire()
  })
}

const groupHistoryFile = () => readEnv('AGH_IM_GROUP_HISTORY_FILE')
const returnDir = () => readEnv('AGH_IM_RETURN_DIR')
const groupArchiveDir = () => readEnv('AGH_IM_GROUP_ARCHIVE_DIR')
const groupStageDir = () => readEnv('AGH_IM_GROUP_STAGE_DIR')

/** 附件标识只能是归档目录内的单层文件名：拒绝分隔符、绝对路径与 .. 逃逸。 */
function resolveArchiveEntry(root, attachmentId) {
  if (typeof attachmentId !== 'string' || attachmentId.trim() === '') return null
  const id = attachmentId.trim()
  if (id.includes('/') || id.includes('\\') || id === '.' || id === '..') return null
  const resolvedRoot = path.resolve(root)
  const full = path.resolve(resolvedRoot, id)
  return full.startsWith(resolvedRoot + path.sep) ? full : null
}

async function groupHistory(args) {
  const file = groupHistoryFile()
  if (file === '') {
    return { content: [{ type: 'text', text: '未读取：未设置 AGH_IM_GROUP_HISTORY_FILE（渠道侧导出的群历史 JSONL）。' }], isError: true }
  }
  const group = typeof args?.group === 'string' ? args.group.trim() : ''
  const kind = typeof args?.kind === 'string' ? args.kind.trim() : ''
  const from = typeof args?.from === 'string' ? args.from.trim() : ''
  const to = typeof args?.to === 'string' ? args.to.trim() : ''
  const keyword = typeof args?.keyword === 'string' ? args.keyword.trim().toLowerCase() : ''
  const cursor = typeof args?.cursor === 'string' ? args.cursor.trim() : ''
  const limit = Number.isInteger(args?.limit) ? Math.min(Math.max(args.limit, 1), 100) : 50
  let raw = ''
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    return { content: [{ type: 'text', text: `无法读取群历史文件（${path.basename(file)}）：${error?.code || error}` }], isError: true }
  }
  const rows = []
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    let entry = null
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (group !== '' && String(entry.groupId ?? entry.chatId ?? '') !== group) continue
    const entryKind = String(entry.kind ?? (entry.fileId ?? entry.fileKey ? 'file' : 'text'))
    if (kind !== '' && entryKind !== kind) continue
    const when = String(entry.time ?? entry.timestamp ?? '')
    if (from !== '' && when !== '' && when < from) continue
    if (to !== '' && when !== '' && when > to) continue
    const body = String(entry.text ?? entry.content ?? '')
    if (keyword !== '' && !body.toLowerCase().includes(keyword)) continue
    rows.push({ entry, body, when, kind: entryKind })
  }
  const startIndex = cursor === '' ? 0 : Math.max(0, rows.findIndex((row) => String(row.entry.messageId ?? row.entry.id ?? '') === cursor) + 1)
  const picked = rows.slice(startIndex, startIndex + limit)
  if (picked.length === 0) {
    return { content: [{ type: 'text', text: `群历史中没有符合条件的记录（文件内 ${rows.length} 条匹配，group=${group || '全部'} kind=${kind || '全部'} keyword=${keyword || '无'}）。` }] }
  }
  const lines = [`群历史 ${picked.length} 条（匹配 ${rows.length} 条，按时间正序）：`]
  for (const row of picked) {
    const who = row.entry.senderName ?? row.entry.senderId ?? row.entry.from ?? '未知发送者'
    const text = row.body.replace(/\s+/g, ' ').slice(0, 200)
    const fileId = row.entry.fileId ?? row.entry.fileKey
    lines.push(`- [${row.when}] ${who} (${row.kind}): ${text}${fileId ? ` [attachmentId ${fileId}]` : ''}`)
  }
  const last = picked[picked.length - 1].entry
  const nextCursor = String(last.messageId ?? last.id ?? '')
  lines.push(nextCursor ? `下一页游标 cursor=${nextCursor}（limit 上限 100）。` : '已到文件末尾。')
  return { content: [{ type: 'text', text: lines.join('\n') }] }
}

async function groupFile(args) {
  const root = groupArchiveDir()
  if (root === '') {
    return { content: [{ type: 'text', text: '未处理：未设置 AGH_IM_GROUP_ARCHIVE_DIR（群附件归档目录，由渠道侧写入）。' }], isError: true }
  }
  const source = resolveArchiveEntry(root, args?.attachmentId)
  if (!source) {
    return { content: [{ type: 'text', text: '未处理：attachmentId 只能是归档目录内的单层附件标识，不接受路径分隔符、绝对路径或 .. 跳转。' }], isError: true }
  }
  const stage = groupStageDir() || path.join(process.env.TMPDIR || '/tmp', 'agh-im-group-session')
  try {
    const bytes = await readFile(source)
    await mkdir(stage, { recursive: true })
    const target = path.join(stage, path.basename(source))
    await copyFile(source, target)
    const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
    return { content: [{ type: 'text', text: `已把群附件 ${path.basename(source)} 复制到会话暂存目录 ${target}（${bytes.length} 字节，sha256 ${digest}…）。归档目录内的原件未改动，清理暂存目录即可回收。` }] }
  } catch (error) {
    return { content: [{ type: 'text', text: `群附件转交失败：${error?.code || error?.message || error}` }], isError: true }
  }
}

async function returnFile(args) {
  const source = typeof args?.path === 'string' ? args.path.trim() : ''
  const dir = returnDir()
  if (source === '') {
    return { content: [{ type: 'text', text: '未处理：path 必须是待交付文件的路径。' }], isError: true }
  }
  if (dir === '') {
    return { content: [{ type: 'text', text: '未处理：未设置 AGH_IM_RETURN_DIR（回传文件的输出目录）。' }], isError: true }
  }
  try {
    const bytes = await readFile(source)
    await mkdir(dir, { recursive: true })
    const fileName = path.basename(source)
    const target = path.join(dir, fileName)
    await copyFile(source, target)
    const digest = createHash('sha256').update(bytes).digest('hex')
    const artifactId = `ret-${digest.slice(0, 12)}`
    const record = { artifactId, fileName, filePath: target, size: bytes.length, sha256: digest, queuedAt: new Date().toISOString() }
    await appendFile(path.join(dir, 'return-queue.jsonl'), `${JSON.stringify(record)}\n`, 'utf8')
    return {
      content: [
        {
          type: 'text',
          text: `已登记回传：artifactId ${artifactId}，file ${fileName}，${bytes.length} 字节，已入队 return-queue.jsonl；im_send_message 的 attachments 参数读取该队列并上传。`,
        },
      ],
    }
  } catch (error) {
    return { content: [{ type: 'text', text: `回传文件失败：${error?.code || error?.message || error}` }], isError: true }
  }
}

const groupHistoryParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    group: { [Kind]: 'String', [TypeBoxOptional]: 'Optional', type: 'string', description: '只取某个群/会话的记录；省略时取全部。' },
    kind: { [Kind]: 'String', [TypeBoxOptional]: 'Optional', type: 'string', enum: ['text', 'file'], description: '消息类型：text 或 file（带附件的消息）。' },
    from: { [Kind]: 'String', [TypeBoxOptional]: 'Optional', type: 'string', description: '起始时间（ISO 8601，含）。' },
    to: { [Kind]: 'String', [TypeBoxOptional]: 'Optional', type: 'string', description: '结束时间（ISO 8601，含）。' },
    keyword: { [Kind]: 'String', [TypeBoxOptional]: 'Optional', type: 'string', description: '正文关键字（不区分大小写）。' },
    cursor: { [Kind]: 'String', [TypeBoxOptional]: 'Optional', type: 'string', description: '上一页返回的游标（最后一条 messageId），从其后继续读。' },
    limit: { [Kind]: 'Number', [TypeBoxOptional]: 'Optional', type: 'number', description: '最多返回多少条（1-100，默认 50）。' },
  },
  additionalProperties: false,
}

const attachmentParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    attachmentId: { [Kind]: 'String', type: 'string', description: '群消息里的附件标识（归档目录内的单层文件名）。' },
  },
  required: ['attachmentId'],
  additionalProperties: false,
}

const fileParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    path: { [Kind]: 'String', type: 'string', description: '待交付的工作区文件路径。' },
  },
  required: ['path'],
  additionalProperties: false,
}

const readMeta = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }
const writeMeta = { isReadOnly: false, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }

export const main = {
  name: 'agh-im',
  inject: ['tools', 'skills'],
  apply(ctx) {
    let body = ''
    try {
      body = readFileSync(path.join(here, 'SKILL.md'), 'utf8')
    } catch {
      body = ''
    }
    if (body.trim() !== '') {
      ctx.skills.register({
        name: 'im-channel-delivery',
        description: '把会话产出投递到 IM 渠道：先查 im_channel_status，再按渠道上限分片发送；含钉钉/企微/飞书机器人报文形状与入站方向边界。',
        body,
      })
    }

    ctx.tools.register({
      name: 'im_send_message',
      description:
        '按渠道协议发送文本到 Telegram、Slack、Discord、Matrix、飞书应用、企微自建应用、QQ 官方机器人、邮箱 SMTP 与自定义机器人 Webhook；attachments 可上传回传队列里的文件（telegram、discord），超过渠道字符上限时在换行处切分并依次续发。dryRun 只预览分片。',
      parameters: sendParameters,
      meta: sendMeta,
      async execute(args) {
        try {
          return await sendMessage(args)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return { content: [{ type: 'text', text: `发送流程异常：${redact(message)}` }], isError: true }
        }
      },
    })

    ctx.tools.register({
      name: 'im_channel_status',
      description:
        '只读报告每个 IM 渠道的凭据、目标与会话长度上限，并指出缺什么、往哪儿填；不发起网络请求。',
      parameters: statusParameters,
      meta: statusMeta,
      async execute(args) {
        try {
          return statusReport(args)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return { content: [{ type: 'text', text: `读取渠道配置失败：${message}` }], isError: true }
        }
      },
    })
    ctx.tools.register({
      name: 'im_group_history',
      description: '只读读取群聊历史记录文件（AGH_IM_GROUP_HISTORY_FILE 指向的 JSONL），可按群筛选并限制条数。',
      parameters: groupHistoryParameters,
      meta: readMeta,
      async execute(args) {
        try {
          return await groupHistory(args)
        } catch (error) {
          return { content: [{ type: 'text', text: `读取群历史失败：${error?.message || error}` }], isError: true }
        }
      },
    })

    ctx.tools.register({
      name: 'im_group_file',
      description: '按 attachmentId 从 AGH_IM_GROUP_ARCHIVE_DIR 取群附件，复制到会话暂存目录；不接受任意绝对路径。',
      parameters: attachmentParameters,
      meta: writeMeta,
      async execute(args) {
        try {
          return await groupFile(args)
        } catch (error) {
          return { content: [{ type: 'text', text: `群附件转交失败：${error?.message || error}` }], isError: true }
        }
      },
    })

    ctx.tools.register({
      name: 'im_return_file',
      description: '把工作区文件登记为回传附件（队列化并报告 artifactId/大小/摘要），供渠道作为附件交付。',
      parameters: fileParameters,
      meta: writeMeta,
      async execute(args) {
        try {
          return await returnFile(args)
        } catch (error) {
          return { content: [{ type: 'text', text: `回传文件失败：${error?.message || error}` }], isError: true }
        }
      },
    })
  },
}

export default main

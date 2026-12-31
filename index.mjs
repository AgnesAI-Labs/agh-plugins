/**
 * AGH conversion of the WorkBuddy connector.
 *
 * Tools and skills over the real WorkBuddy gateway and the real on-disk state:
 *
 *   tools      workbuddy_gateway_catalogue  live /v3/config catalogue
 *              workbuddy_credit_ledger      real ledger files under the harness home
 *              workbuddy_accounts           credential / vault / desktop / pool state
 *              workbuddy_record_balance     writes one day snapshot into the ledger
 *              workbuddy_draw_image         /v2/images/generations, /v2/images/edits
 *              workbuddy_draw_video         /v2/videos/generations + /v2/videos/tasks polling
 *              codebuddy_ask                stream-json CLI bridge
 *   skills     workbuddy-draw-image, workbuddy-draw-video, workbuddy-credit-overview
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { REGION_LABEL, formatLocalTime, inspectCredentials, readLedgers, resolveHome, summarizeLedger } from './lib/state.mjs'
import { GATEWAY, MEDIA_PATHS, credentialCandidates, gatewayFetch, loadCredential, parseJson, regionOf } from './lib/upstream.mjs'
import { runCliTurn } from './lib/cli.mjs'
import { recordLedgerDay } from './lib/ledger.mjs'
import { describeCredits, describeProbe, readPool, recordPoolProbe, rotatePool } from './lib/pool.mjs'
import { checkinClaim, checkinStatus, readDone, recordDone } from './lib/checkin.mjs'
import { readCredits, readEnterpriseCredits } from './lib/credits.mjs'
import { applyFailover, availableAccounts, readPause } from './lib/pause.mjs'
import { downloadResult, pickMediaModel } from './lib/media.mjs'
import { FALLBACK_MODELS, registerModelRoutes, registrationState } from './lib/provider.mjs'
import { displayName, readAliases, setAlias } from './lib/alias.mjs'
import { exportTokens, importTokens } from './lib/transfer.mjs'
import { EFFORTS, applyModelPrefs, readModelPrefs, updateModelPrefs } from './lib/models.mjs'
import { readUsage, recordUsage } from './lib/usage.mjs'
import { bindSession, readSessionBindings, sessionAccountFor } from './lib/sessions.mjs'
import { toDataUrls } from './lib/media-input.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')
const optional = (schema) => ({ ...schema, [Optional]: 'Optional' })

const regionEnum = optional({
  [Kind]: 'Union',
  anyOf: [
    { [Kind]: 'Literal', type: 'string', const: 'cn' },
    { [Kind]: 'Literal', type: 'string', const: 'global' },
  ],
})

function text(value) {
  return { content: [{ type: 'text', text: value }] }
}

function failure(value) {
  return { content: [{ type: 'text', text: value }], isError: true }
}

const cell = (value) => String(value ?? '').replace(/\|/gu, '\\|')

/* ---------------------------------------------------------------- ledger --- */

const ledgerParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    region: regionEnum,
    limit: optional({ [Kind]: 'Integer', type: 'integer', minimum: 1, maximum: 120, default: 14 }),
    format: optional({ [Kind]: 'Union', anyOf: [ { [Kind]: 'Literal', type: 'string', const: 'markdown' }, { [Kind]: 'Literal', type: 'string', const: 'json' } ] }),
  },
}

function renderLedger(args) {
  const home = resolveHome()
  const { ledgers, rejected } = readLedgers(home)
  const region = args.region ? regionOf(args.region) : null
  const selected = ledgers.filter((ledger) => !region || ledger.region === region)
  if (selected.length === 0) {
    return text(
      [
        `## 积分账本（${home}）`,
        '',
        region ? `${REGION_LABEL[region]}还没有账本文件。` : '还没有任何账本文件。',
        '',
        '账本由插件在每次读取余额后按天写入 `agh-connect-workbuddy/ledger/.workbuddy-ledger.<region>.<账号哈希>.json`，',
        '同一天只保留最新一条样本。先用 workbuddy_credits（需要已知账号 id）或 workbuddy_record_balance 写入一条样本，文件就会出现。',
      ].join('\n'),
    )
  }
  const limit = Number.isInteger(args.limit) ? Math.min(Math.max(args.limit, 1), 120) : 14
  const rows = selected.map(summarizeLedger)
  if (args.format === 'json') {
    return text(JSON.stringify({ home, ledgers: rows.map((row) => ({ file: row.file, region: row.region, account: row.account, days: row.days.length, latest: row.latest, delta: row.delta, span: row.span })) }, null, 2))
  }
  const lines = ['## WorkBuddy 积分账本', '', `数据目录：\`${home}\``, '']
  lines.push('| 区域 | 账号 | 采样天数 | 最新日期 | 当前余额 | 较上次 | 区间变化 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- |')
  for (const row of rows) {
    const latest = row.latest
    lines.push(
      `| ${REGION_LABEL[row.region]} | ${displayName(readAliases(home, row.region), row.account)} | ${row.days.length} | ${latest ? latest.day : '—'} | ` +
        `${latest ? latest.total : '—'} | ${row.delta === null ? '—' : row.delta > 0 ? `+${row.delta}` : row.delta} | ` +
        `${row.span === null ? '—' : row.span > 0 ? `+${row.span}` : row.span} |`,
    )
  }
  for (const row of rows) {
    const latest = row.latest
    if (!latest) continue
    const facts = []
    if (latest.dailyPkgCount) facts.push(`签到包 ${latest.dailyPkgCount} 个（共 ${latest.dailyPkgSum}）`)
    if (latest.mainRemain !== null) facts.push(`主包剩余 ${latest.mainRemain}`)
    if (latest.freeRemain !== null) facts.push(`体验/月度包剩余 ${latest.freeRemain}`)
    if (latest.streakDays !== null) facts.push(`连签 ${latest.streakDays} 天`)
    if (latest.checkedIn !== null) facts.push(latest.checkedIn ? '今日已签到' : '今日未签到')
    if (latest.nearestExpiryDays !== null) facts.push(`最近过期 ${latest.nearestExpiryDays} 天`)
    facts.push(`最后采样 ${formatLocalTime(latest.atMs)}`)
    lines.push('', `- ${REGION_LABEL[row.region]} · ${displayName(readAliases(home, row.region), row.account)}：${facts.join('，')}`)
    const tail = row.days.slice(-limit)
    if (tail.length > 1) {
      lines.push('', '  最近样本（日期：余额）：' + tail.map((day) => `${day.day}: ${day.total}`).join('，'))
    }
  }
  if (rejected.length > 0) lines.push('', `另有 ${rejected.length} 个账本文件格式不符（版本或 days 数组不对），已跳过。`)
  return text(lines.join('\n'))
}

/* ------------------------------------------------------------ accounts ---- */

const accountsParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {},
}

function renderPool(args) {
  const home = resolveHome()
  const region = regionOf(args.region)
  const pool = readPool(home, region)
  const lines = [`## WorkBuddy 账号池（${REGION_LABEL[region]}）`, `\n数据目录：\`${home}\``]
  if (!pool.present) {
    lines.push('', `该区域还没有池状态文件 agh-connect-workbuddy/pool.${region}.json。`)
    lines.push('先用 workbuddy_pool_record 记录至少一个账号（探测结果与余额），池状态才会出现。')
    return text(lines.join('\n'))
  }
  if (pool.invalid) {
    lines.push('', `池状态文件版本不是 1（读到 ${pool.version ?? '无'}），已跳过。`)
    return text(lines.join('\n'))
  }
  const ids = [...new Set([...Object.keys(pool.probes), ...Object.keys(pool.credits)])].sort()
  if (args.format === 'json') {
    return text(JSON.stringify({ region, accounts: ids.map((id) => ({ id, probe: pool.probes[id] ?? null, credits: pool.credits[id] ?? null })), rotation: pool.rotation ?? null }, null, 2))
  }
  lines.push('', '| 账号 | 最近测速 | 最近余额读数 |', '| --- | --- | --- |')
  const aliases = readAliases(home, region)
  for (const id of ids) lines.push(`| ${displayName(aliases, id)} | ${describeProbe(pool.probes[id])} | ${describeCredits(pool.credits[id])} |`)
  if (pool.rotation && typeof pool.rotation.accountId === 'string') {
    lines.push('', `当前轮换到 \`${pool.rotation.accountId.slice(0, 8)}\`（${formatLocalTime(Number(pool.rotation.atMs))}）。`)
  } else {
    lines.push('', '还没有轮换记录。')
  }
  lines.push('', '本工具只读池状态，不改成员、不换号、不发请求。')
  return text(lines.join('\n'))
}

function renderAccounts(args) {
  const home = resolveHome()
  const state = inspectCredentials(home)
  const lines = ['## WorkBuddy 本机登录状态', '', `数据目录：\`${home}\``, '']
  lines.push('| 区域 | 状态 | 凭据文件 | 大小（字节） |')
  lines.push('| --- | --- | --- | --- |')
  for (const row of state.rows) {
    lines.push(
      `| ${REGION_LABEL[row.region]} | ${row.state} | ${cell(row.file ?? '—')} | ${row.size ?? '—'} |`,
    )
  }
  lines.push('', '凭据内容不会被读出：这里只报告文件是否存在与大小；插件不从这些文档里取 token，也不读取账号 id 或过期时间。')
  if (state.vaultRows.length > 0) {
    const vaultAliases = readAliases(home, 'cn')
    lines.push('', '加密凭据库 `workbuddy-vault/`：' + state.vaultRows.map((row) => {
      const base = row.directory ? `${row.name}/` : /^[0-9a-f]{24}$/.test(row.name.replace(/\.json$/, '')) ? displayName(vaultAliases, row.name.replace(/\.json$/, '')) : row.name
      return `${base}（${row.size ?? '—'}）`
    }).join('，'))
  }
  if (Array.isArray(state.vaultAccounts) && state.vaultAccounts.length > 0) {
    const aliasMap = { cn: readAliases(home, 'cn'), global: readAliases(home, 'global') }
    lines.push('', '凭据库账号文件：' + state.vaultAccounts.map((row) => {
      const id = row.name.replace(/\.json$/, '')
      const label = /^[0-9a-f]{24}$/.test(id) ? displayName(aliasMap[row.region], id) : row.name
      return `${REGION_LABEL[row.region]}/${label}（${row.size}）`
    }).join('，'))
  }
  if (state.poolFiles.length > 0) lines.push('', `账号池：${state.poolFiles.join('，')}`)
  if (state.deviceFiles.length > 0) lines.push('', `设备身份：${state.deviceFiles.join('，')}`)
  const loggedIn = []
  lines.push('', '这张表只说明哪些文件在盘上；插件取 token 走 WORKBUDDY_CN_TOKEN / WORKBUDDY_GLOBAL_TOKEN（或 WORKBUDDY_TOKEN）与 agh-connect-workbuddy/tokens/<region>.json；插件不从这些文档里取 token。')
  return text(lines.join('\n'))
}

/* ----------------------------------------------------------- catalogue ---- */

const catalogueParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: { region: regionEnum },
}

function modelsFromConfig(config) {
  if (!config || typeof config !== 'object') return []
  const buckets = []
  if (Array.isArray(config.models)) buckets.push(config.models)
  for (const key of ['data', 'chat', 'llm', 'config']) {
    const value = config[key]
    if (value && Array.isArray(value.models)) buckets.push(value.models)
  }
  return buckets
    .flat()
    .filter((row) => row && typeof row === 'object')
    .map((row) => ({
      id: String(row.id ?? row.model ?? row.name ?? '—'),
      name: String(row.displayName ?? row.name ?? row.id ?? '—'),
      multiplier: Number.isFinite(row.creditMultiplier) ? row.creditMultiplier : Number.isFinite(row.multiplier) ? row.multiplier : null,
      contextWindow: Number.isFinite(row.contextWindow) ? row.contextWindow : null,
      maxTokens: Number.isFinite(row.maxTokens) ? row.maxTokens : null,
      image: row.supportsImage === true || row.imageInput === true || (Array.isArray(row.input) && row.input.includes('image')),
    }))
}

async function renderCatalogue(args) {
  const region = regionOf(args.region)
  const credential = loadCredential(region)
  if (!credential.token) {
    return failure(
      `## 模型目录（${REGION_LABEL[region]}）\n\n${REGION_LABEL[region]}没有可用登录凭据（检查过 \`${credential.home}\`）。\n` +
        '设置 WORKBUDDY_CN_TOKEN / WORKBUDDY_GLOBAL_TOKEN（或写入 agh-connect-workbuddy/tokens/<region>.json）后重试。',
    )
  }
  const result = await gatewayFetch(`${GATEWAY[region].billing}/v3/config`, { token: credential.token, region })
  if (!result.ok) return failure(`## 模型目录（${REGION_LABEL[region]}）\n\n读取上游 /v3/config 失败：${result.text}`)
  const models = modelsFromConfig(parseJson(result.text))
  try { mkdirSync(join(resolveHome(), 'agh-connect-workbuddy'), { recursive: true, mode: 0o700 }); writeFileSync(join(resolveHome(), 'agh-connect-workbuddy', `catalogue.${region}.json`), JSON.stringify({ version: 1, atMs: Date.now(), models }, null, 2) + '\n', { mode: 0o600 }) } catch {}
  if (models.length === 0) {
    return text(
      `## 模型目录（${REGION_LABEL[region]}）\n\n上游 /v3/config 已返回，但响应里没有可识别的 models 数组；` +
        `响应前 200 字符：${result.text.slice(0, 200)}`,
    )
  }
  models.sort((a, b) => (a.multiplier ?? Number.POSITIVE_INFINITY) - (b.multiplier ?? Number.POSITIVE_INFINITY) || a.id.localeCompare(b.id))
  const lines = [`## 模型目录（${REGION_LABEL[region]}，凭据 ${credential.file}）`, '', '| 模型 | 名称 | 积分倍率 | 图片输入 |', '| --- | --- | --- | --- |']
  for (const model of models) {
    lines.push(`| ${cell(model.id)} | ${cell(model.name)} | ${model.multiplier === null ? '未给出' : `${model.multiplier}×`} | ${model.image ? '是' : '否'} |`)
  }
  lines.push('', `共 ${models.length} 个模型，读取自上游 /v3/config；倍率随上游活动变化。`)
  return text(lines.join('\n'))
}

/* --------------------------------------------------------------- media ---- */

function resolveMediaEndpoint(kind, args, credential) {
  if (!credential.token) {
    return failure(`未执行${kind}：该区域没有可用登录凭据（检查过 \`${credential.home}\`）。设置区域 token 后重试。`)
  }
  if (kind === '视频') return { endpoint: MEDIA_PATHS.videoGenerate }
  const reference = Array.isArray(args.image) ? args.image.length > 0 : typeof args.image === 'string' && args.image.trim() !== ''
  return { endpoint: reference ? MEDIA_PATHS.imageEdit : MEDIA_PATHS.imageGenerate }
}

async function pollVideoTask(region, token, taskId) {
  const deadline = Date.now() + 600_000
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5_000))
    const polled = await gatewayFetch(`${GATEWAY[region].chat}${MEDIA_PATHS.videoTasks}`, {
      token,
      region,
      method: 'POST',
      body: { task_id: taskId },
      timeoutMs: 60_000,
    })
    if (!polled.ok) return { ok: false, text: polled.text }
    const payload = parseJson(polled.text)
    const status = payload && typeof payload === 'object' ? String(payload.status ?? payload.state ?? payload.data?.status ?? '') : ''
    const url = payload && typeof payload === 'object' ? payload.url ?? payload.video_url ?? payload.data?.url ?? payload.data?.video_url ?? null : null
    if (typeof url === 'string' && url !== '') return { ok: true, text: url }
    if (/fail|error|cancel/iu.test(status)) return { ok: false, text: `任务 ${taskId} 状态为 ${status}；上游未给出视频地址。` }
  }
  return { ok: false, text: `任务 ${taskId} 在 600 秒内没有完成；它可能仍在上游排队。` }
}

async function runMedia(kind, args, buildBody) {
  const region = regionOf(args.region)
  const credential = loadCredential(region)
  const resolved = resolveMediaEndpoint(kind, args, credential)
  if (!resolved.endpoint) return resolved
  const response = await gatewayFetch(`${GATEWAY[region].chat}${resolved.endpoint}`, {
    token: credential.token,
    region,
    method: 'POST',
    body: buildBody(),
    timeoutMs: kind === '视频' ? 120_000 : 240_000,
  })
  if (!response.ok) return failure(`${kind}失败：${response.text}`)
  const payload = parseJson(response.text)
  if (kind === '视频') {
    const taskId =
      payload && typeof payload === 'object'
        ? payload.task_id ?? payload.data?.task_id ?? payload.id ?? payload.data?.id ?? null
        : null
    if (typeof taskId !== 'string' && typeof taskId !== 'number') {
      return text(`${kind}请求已被上游接受，但响应里没有任务 id，无法轮询结果。上游响应前 400 字符：${response.text.slice(0, 400)}`)
    }
    const finished = await pollVideoTask(region, credential.token, String(taskId))
    if (!finished.ok) return failure(`${kind}未完成：${finished.text}`)
    const savedVideo = await downloadResult(resolveHome(), finished.text, 'video')
    if (savedVideo.ok) return text(`${kind}完成，已保存到 ${savedVideo.path}（${savedVideo.bytes} 字节）。上游地址：${finished.text}`)
    return text(`${kind}完成，但本地保存失败：${savedVideo.text}\n上游地址：${finished.text}`)
  }
  const imagePayload = parseJson(response.text)
  const url = imagePayload && typeof imagePayload === 'object' ? imagePayload.url ?? imagePayload.data?.[0]?.url ?? null : null
  if (typeof url === 'string') {
    const savedImage = await downloadResult(resolveHome(), url, 'image')
    if (savedImage.ok) return text(`${kind}完成，已保存到 ${savedImage.path}（${savedImage.bytes} 字节）。上游地址：${url}`)
    return text(`${kind}完成，但本地保存失败：${savedImage.text}\n上游地址：${url}`)
  }
  return text(`${kind}请求已被上游接受，但没有直接返回结果地址。上游响应前 400 字符：${response.text.slice(0, 400)}`)
}

const creditsParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    region: regionEnum,
    enterprise: optional({ [Kind]: 'Boolean', type: 'boolean', default: false, description: '按企业积分表读取（remain = limitNum - credit）。' }),
    format: optional({ [Kind]: 'Union', anyOf: [ { [Kind]: 'Literal', type: 'string', const: 'markdown' }, { [Kind]: 'Literal', type: 'string', const: 'json' } ] }),
  },
}

const poolParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: { region: regionEnum },
}

const checkinParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: { region: regionEnum },
}

const failoverParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['accountId'],
  properties: {
    accountId: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 64 },
    status: optional({ [Kind]: 'Integer', type: 'integer', minimum: 0, maximum: 99999, default: 0, description: '6004 表示上游明确限流。' }),
    model: optional({ [Kind]: 'String', type: 'string', maxLength: 200 }),
    region: regionEnum,
  },
}

const searchParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['query'],
  properties: {
    query: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 400 },
    region: regionEnum,
  },
}

const aliasParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    accountId: optional({ [Kind]: 'String', type: 'string', maxLength: 64, description: '省略时列出该区域所有别名。' }),
    name: optional({ [Kind]: 'String', type: 'string', maxLength: 64, description: '空字符串表示清除别名。' }),
    region: regionEnum,
  },
}

const transferParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: { [Kind]: 'Union', anyOf: [ { [Kind]: 'Literal', type: 'string', const: 'export' }, { [Kind]: 'Literal', type: 'string', const: 'import' } ] },
    path: optional({ [Kind]: 'String', type: 'string', minLength: 1, maxLength: 4096, description: 'import 时的迁移包路径。' }),
    region: regionEnum,
    all: optional({ [Kind]: 'Boolean', type: 'boolean', default: false }),
  },
}

const modelSettingsParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    action: optional({ [Kind]: 'Union', anyOf: ['list','enable','disable','image','effort','tool'].map((value) => ({ [Kind]: 'Literal', type: 'string', const: value })) }),
    modelId: optional({ [Kind]: 'String', type: 'string', maxLength: 200 }),
    value: optional({ [Kind]: 'Union', anyOf: [ { [Kind]: 'Boolean', type: 'boolean' }, { [Kind]: 'String', type: 'string', maxLength: 16 } ] }),
    region: regionEnum,
  },
}

const sessionAccountParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionKey: optional({ [Kind]: 'String', type: 'string', maxLength: 200 }),
    accountId: optional({ [Kind]: 'String', type: 'string', maxLength: 64, description: '空字符串表示清除绑定。' }),
    region: regionEnum,
  },
}

const growthParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    action: optional({ [Kind]: 'Union', anyOf: [ { [Kind]: 'Literal', type: 'string', const: 'status' }, { [Kind]: 'Literal', type: 'string', const: 'redeem' } ] }),
    tier: optional({ [Kind]: 'Union', anyOf: [ { [Kind]: 'Literal', type: 'string', const: '7d' }, { [Kind]: 'Literal', type: 'string', const: '14d' }, { [Kind]: 'Literal', type: 'string', const: '28d' } ] }),
    confirmSpend: optional({ [Kind]: 'Boolean', type: 'boolean', default: false }),
    region: regionEnum,
  },
}

const travelParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    action: optional({ [Kind]: 'Union', anyOf: ['status','depart','claim'].map((value) => ({ [Kind]: 'Literal', type: 'string', const: value })) }),
    location_id: optional({ [Kind]: 'Integer', type: 'integer', minimum: 1 }),
    record_id: optional({ [Kind]: 'Integer', type: 'integer', minimum: 1 }),
    confirmSpend: optional({ [Kind]: 'Boolean', type: 'boolean', default: false }),
    region: regionEnum,
  },
}

const loginParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    action: optional({ [Kind]: 'Union', anyOf: ['start','poll','status'].map((value) => ({ [Kind]: 'Literal', type: 'string', const: value })) }),
    region: regionEnum,
  },
}

const benefitsParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    action: optional({ [Kind]: 'Union', anyOf: [ { [Kind]: 'Literal', type: 'string', const: 'status' }, { [Kind]: 'Literal', type: 'string', const: 'claim' } ] }),
    kind: optional({ [Kind]: 'Union', anyOf: [ { [Kind]: 'Literal', type: 'string', const: 'compensation' }, { [Kind]: 'Literal', type: 'string', const: 'gift' } ] }),
    confirmSpend: optional({ [Kind]: 'Boolean', type: 'boolean', default: false }),
    region: regionEnum,
  },
}

const usageParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    region: regionEnum,
    format: optional({ [Kind]: 'Union', anyOf: [ { [Kind]: 'Literal', type: 'string', const: 'markdown' }, { [Kind]: 'Literal', type: 'string', const: 'json' } ] }),
  },
}

const statusParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    format: optional({ [Kind]: 'Union', anyOf: [ { [Kind]: 'Literal', type: 'string', const: 'markdown' }, { [Kind]: 'Literal', type: 'string', const: 'json' } ], description: 'json 返回可直接消费的结构化状态。' }),
  },
}

const logoutParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    region: regionEnum,
    all: optional({ [Kind]: 'Boolean', type: 'boolean', default: false, description: '两个区域都删除。' }),
  },
}

const poolRecordParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['accountId'],
  properties: {
    accountId: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 64 },
    ok: optional({ [Kind]: 'Boolean', type: 'boolean', default: true }),
    latencyMs: optional({ [Kind]: 'Number', type: 'number', minimum: 0 }),
    creditsTotal: optional({ [Kind]: 'Number', type: 'number' }),
    region: regionEnum,
  },
}

const poolRotateParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    region: regionEnum,
    accountId: optional({ [Kind]: 'String', type: 'string', minLength: 1, maxLength: 64, description: '24 位 hex 账号哈希；省略时选余额最大的账号。' }),
  },
}

const balanceParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['total'],
  properties: {
    total: { [Kind]: 'Number', type: 'number', description: '当前剩余积分合计。' },
    region: regionEnum,
    accountId: optional({ [Kind]: 'String', type: 'string', minLength: 1, maxLength: 64, description: '24 位 hex 账号哈希；默认取凭据里的账号。' }),
    dailyPkgCount: optional({ [Kind]: 'Number', type: 'number', minimum: 0 }),
    dailyPkgSum: optional({ [Kind]: 'Number', type: 'number', minimum: 0 }),
    mainRemain: optional({ [Kind]: 'Number', type: 'number' }),
    freeRemain: optional({ [Kind]: 'Number', type: 'number' }),
    streakDays: optional({ [Kind]: 'Number', type: 'number', minimum: 0 }),
    checkedIn: optional({ [Kind]: 'Boolean', type: 'boolean' }),
    nearestExpiryDays: optional({ [Kind]: 'Number', type: 'number', minimum: 0 }),
  },
}

const imageParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['prompt', 'size'],
  properties: {
    prompt: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 4000, description: '生成提示词。' },
    size: { [Kind]: 'String', type: 'string', minLength: 3, maxLength: 16, description: '必填：宽x高（例如 1024x1024、1280x720）或 auto。' },
    image: optional({ [Kind]: 'Array', type: 'array', maxItems: 4, items: { [Kind]: 'String', type: 'string', minLength: 4, maxLength: 200000 }, description: '参考图数组（最多 4 张），与源工具一致：只收数组。' }),
    watermark: optional({ [Kind]: 'Boolean', type: 'boolean', default: false, description: '是否加平台水印（源工具映射为 miora footnote）。' }),
    model: optional({ [Kind]: 'String', type: 'string', maxLength: 200 }),
    confirmSpend: optional({ [Kind]: 'Boolean', type: 'boolean', default: false, description: '必填 true：确认这次调用会真实扣积分。' }),
    region: regionEnum,
  },
}

const videoParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['prompt'],
  properties: {
    prompt: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 4000 },
    image: optional({ [Kind]: 'Union', anyOf: [ { [Kind]: 'String', type: 'string', minLength: 4, maxLength: 200000 }, { [Kind]: 'Array', type: 'array', maxItems: 1, items: { [Kind]: 'String', type: 'string', minLength: 4, maxLength: 200000 } } ] }),
    last_image: optional({ [Kind]: 'Union', anyOf: [ { [Kind]: 'String', type: 'string', minLength: 4, maxLength: 200000 }, { [Kind]: 'Array', type: 'array', maxItems: 1, items: { [Kind]: 'String', type: 'string', minLength: 4, maxLength: 200000 } } ] }),
    reference_images: optional({ [Kind]: 'Array', type: 'array', maxItems: 4, items: { [Kind]: 'String', type: 'string', minLength: 4, maxLength: 200000 } }),
    reference_videos: optional({ [Kind]: 'Array', type: 'array', maxItems: 4, items: { [Kind]: 'String', type: 'string', minLength: 4, maxLength: 200000 } }),
    reference_audios: optional({ [Kind]: 'Array', type: 'array', maxItems: 4, items: { [Kind]: 'String', type: 'string', minLength: 4, maxLength: 200000 } }),
    model: optional({ [Kind]: 'String', type: 'string', maxLength: 200 }),
    seconds: optional({ [Kind]: 'Integer', type: 'integer', minimum: 1, maximum: 30, default: 5 }),
    resolution: optional({ [Kind]: 'String', type: 'string', maxLength: 32 }),
    aspect_ratio: optional({ [Kind]: 'String', type: 'string', maxLength: 16 }),
    negative_prompt: optional({ [Kind]: 'String', type: 'string', maxLength: 2000 }),
    enable_audio: optional({ [Kind]: 'Boolean', type: 'boolean' }),
    confirmSpend: optional({ [Kind]: 'Boolean', type: 'boolean', default: false, description: '必填 true：确认这次调用会真实扣积分。' }),
    region: regionEnum,
  },
}

/* ---------------------------------------------------------- CLI bridge ---- */

const askParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    message: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 20000, description: '交给本机 CodeBuddy CLI 的任务内容（与源工具同名）。' },
    prompt: optional({ [Kind]: 'String', type: 'string', maxLength: 20000, description: 'message 的旧别名，保留兼容。' }),
    working_dir: optional({ [Kind]: 'String', type: 'string', maxLength: 4096 }),
    cwd: optional({ [Kind]: 'String', type: 'string', maxLength: 4096, description: 'working_dir 的别名。' }),
    session_id: optional({ [Kind]: 'String', type: 'string', maxLength: 200 }),
    effort: optional({ [Kind]: 'String', type: 'string', maxLength: 16 }),
    model: optional({ [Kind]: 'String', type: 'string', maxLength: 200 }),
    allow_unattended: optional({ [Kind]: 'Boolean', type: 'boolean', default: false, description: 'true 时使用 --permission-mode bypassPermissions。' }),
    permissionMode: optional({ [Kind]: 'String', type: 'string', maxLength: 32 }),
    timeoutSeconds: optional({ [Kind]: 'Integer', type: 'integer', minimum: 5, maximum: 1800, default: 300 }),
    maxTurns: optional({ [Kind]: 'Integer', type: 'integer', minimum: 1, maximum: 200, default: 30 }),
    region: regionEnum,
  },
}

/* -------------------------------------------------------------- plugin ---- */

export const main = {
  inject: ['tools', 'skills', 'providers', 'projections', 'eventLog'],
  async apply(ctx) {
    const mediaSwitches = (() => {
      const prefs = readModelPrefs(resolveHome(), 'cn')
      const tools = prefs.tools ?? {}
      return {
        image: tools.image === true || process.env.WORKBUDDY_IMAGE_TOOL === '1',
        video: tools.video === true || process.env.WORKBUDDY_VIDEO_TOOL === '1',
      }
    })()
    ctx.tools.register({
      name: 'workbuddy_gateway_catalogue',
      description:
        'Fetch the live WorkBuddy model catalogue for one region (cn or global) from the gateway /v3/config endpoint using the plugin credential (WORKBUDDY_CN_TOKEN / WORKBUDDY_GLOBAL_TOKEN or a plugin-scoped token file), and render it as a credit-multiplier table. Reports a readable message when the region has no credential or the gateway is unreachable. Read-only: it lists models and never runs one.',
      parameters: catalogueParameters,
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
      async execute(args) {
        return renderCatalogue(args ?? {})
      },
    })

    ctx.tools.register({
      name: 'workbuddy_credit_ledger',
      description:
        'Summarise the WorkBuddy credit ledger written on this machine: reads `.workbuddy-ledger.<region>.<account>.json` files under agh-connect-workbuddy/ledger/ and reports per account and region the sampling days, newest balance, change since the previous sample, package breakdown, check-in streak and expiry. Local and read-only: no network call, no file write.',
      parameters: ledgerParameters,
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute(args) {
        return renderLedger(args ?? {})
      },
    })

    ctx.tools.register({
      name: 'workbuddy_accounts',
      description:
        'Report which WorkBuddy state files exist under the harness home: credential file names (.workbuddy-auth.<region>.json and the legacy file), workbuddy-vault directory entries, account-pool, device and daily-task files, with sizes. Only file presence and size are reported; the documents are not parsed and no token, account id or expiry is read from them. Gateway tokens come from WORKBUDDY_CN_TOKEN / WORKBUDDY_GLOBAL_TOKEN or the plugin-scoped token file.',
      parameters: accountsParameters,
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute(args) {
        return renderAccounts(args ?? {})
      },
    })

    ctx.tools.register({
      name: 'workbuddy_credits',
      description:
        'Read the domestic WorkBuddy credit balance: POST /v2/billing/meter/get-user-resource with the documented p_tcaca resource window, then apply the upstream rules (CapacityUnit credits/credit or SubProductCode resource_points, CycleCapacityRemain else CapacityRemain, *Precise preferred, monthly resources kept, exhausted or expired gifts dropped) and report the summed remaining credits with the package counts. When the resolved account id is known the total is also recorded as today ledger snapshot. Requires a configured plugin credential.',
      parameters: creditsParameters,
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
      async execute(args) {
        const region = regionOf(args?.region)
        const credential = loadCredential(region)
        if (!credential.token) return failure('没有可用的 WorkBuddy token：设置 WORKBUDDY_CN_TOKEN（或 WORKBUDDY_TOKEN），或写入 <AGH_HOME>/agh-connect-workbuddy/tokens/cn.json。')
        const enterprise = args?.enterprise === true
        const result = enterprise ? await readEnterpriseCredits(credential.token) : await readCredits(region, credential.token)
        if (!result.ok) return failure('读取积分失败：' + result.text)
        if (args?.format === 'json') {
          return text(JSON.stringify({ region, total: result.total, kept: result.kept, monthly: result.monthly, dropped: result.dropped, nearestExpiryMs: result.nearestExpiryMs ?? null, enterprise: result.enterprise === true }, null, 2))
        }
        const parts = [
          '剩余积分 ' + String(result.total),
          '计入 ' + String(result.kept) + ' 个资源（其中月度 ' + String(result.monthly) + ' 个）',
          '剔除 ' + String(result.dropped) + ' 个（非积分单位或已用完/过期）',
        ]
        if (typeof result.nearestExpiryMs === 'number') parts.push('最近过期 ' + new Date(result.nearestExpiryMs).toISOString().slice(0, 10))
        try { if (ctx.eventLog && typeof ctx.eventLog.emit === 'function') ctx.eventLog.emit('workbuddy/credits-read', { total: result.total, region }) } catch {}
        const accountId = credential.accountId || process.env.WORKBUDDY_ACCOUNT_ID || ''
        let written = null
        if (accountId) {
          written = recordLedgerDay(resolveHome(), { region, accountId, total: result.total })
        }
        const label = accountId ? displayName(readAliases(resolveHome(), region), accountId) : ''
        return text(parts.join('；') + '。' + (written ? `已写入账本 ${written}（${label}）` : '账号 id 未知，未写入账本（避免覆盖其他账号的采样）。'))
      },
    });

    ctx.tools.register({
      name: 'workbuddy_pool',
      description:
        'Report the WorkBuddy account-pool state for one region from this package pool store (agh-connect-workbuddy/pool.<region>.json, written by workbuddy_pool_record): per-account last probe fact and last shared balance reading, plus the current rotation account. Local and read-only: it never changes pool membership, never switches accounts and never contacts WorkBuddy.',
      parameters: poolParameters,
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute(args) {
        return renderPool(args ?? {})
      },
    })

    ctx.tools.register({
      name: 'workbuddy_checkin',
      description:
        'Run the domestic WorkBuddy daily check-in: reads /v2/billing/meter/checkin-activity-status first, claims /v2/billing/meter/daily-checkin when today is not done, and records the local day in .workbuddy-daydone-checkin.cn.json so a second call on the same day reports that instead of claiming twice. Spends no credits; the claim grants the daily allowance. The international region has no check-in programme and is refused locally without a request.',
      parameters: checkinParameters,
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
      async execute(args) {
        const region = regionOf(args?.region)
        const home = resolveHome()
        const credential = loadCredential(region)
        if (region === 'global') return failure('国际版没有每日签到活动；本调用未发起请求。')
        if (!credential.token) return failure('没有可用的 WorkBuddy 国内版 token（环境变量 WORKBUDDY_CN_TOKEN 或 WORKBUDDY_TOKEN），未发起请求。')
        const day = new Date().toISOString().slice(0, 10)
        const done = readDone(home, region)
        if (done && done.day === day) return text(`今天（${day}）已经签到过，未重复请求。`)
        const status = await checkinStatus(region, credential.token)
        if (!status.ok) return failure(`读取签到状态失败：${status.text}`)
        if (status.done) {
          recordDone(home, region, day, 'already-done')
          return text(`上游显示今天已签到，已记录本地日期 ${day}。`)
        }
        const claim = await checkinClaim(region, credential.token)
        if (!claim.ok) return failure(`签到失败：${claim.text}`)
        recordDone(home, region, day, claim.text.slice(0, 200))
        return text(`签到完成（${day}）。上游响应前 300 字符：${claim.text.slice(0, 300)}`)
      },
    })

    ctx.tools.register({
      name: 'workbuddy_pool_failover',
      description:
        'Record an account failure and apply the pool policy from the source cascade rules: an explicit upstream throttle (status 6004) pauses the whole pool for that model by 5, 10, 20, 40 or 60 minutes depending on how many distinct accounts tripped it inside 30 minutes, while any other status pauses only that account for one minute. Writes .workbuddy-pause.<region>.json and reports the pause in minutes, the account count and which accounts are usable again. Local policy only: it makes no upstream request and does not itself switch the served account — pair it with workbuddy_pool_rotate.',
      parameters: failoverParameters,
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
      async execute(args) {
        const accountId = typeof args?.accountId === 'string' ? args.accountId : ''
        if (accountId === '') return failure('参数 accountId 必填：请输入失败的账号哈希。')
        const status = Number.isFinite(Number(args?.status)) ? Number(args.status) : 0
        const region = regionOf(args?.region)
        const home = resolveHome()
        const outcome = applyFailover(home, region, { accountId, status, model: typeof args?.model === 'string' && args.model !== '' ? args.model : 'default' })
        if (!outcome.ok) return failure(outcome.text)
        const parts = [
          outcome.pausedPool ? '已按 6004 暂停全池 ' + String(outcome.minutes) + ' 分钟' : '已暂停该账号 ' + String(outcome.minutes) + ' 分钟',
          '暂停记录账号数 ' + String(outcome.accounts),
          outcome.available.length > 0 ? '可用账号：' + outcome.available.map((id) => id.slice(0, 8)).join(', ') : '当前没有可用账号',
        ]
        return text(parts.join('；') + '。')
      },
    });

    ctx.tools.register({
      name: 'workbuddy_pool_record',
      description:
        'Record one measured pool fact for an account into this package pool store (agh-connect-workbuddy/pool.<region>.json): whether the probe succeeded, its latency and, when known, the credit total read for that account. Nothing else creates that store, so record at least one fact before using workbuddy_pool or workbuddy_pool_rotate. Local write only, no upstream request.',
      parameters: poolRecordParameters,
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
      async execute(args) {
        const accountId = typeof args?.accountId === 'string' ? args.accountId : ''
        const outcome = recordPoolProbe(resolveHome(), regionOf(args?.region), {
          accountId,
          ok: args?.ok !== false,
          latencyMs: Number(args?.latencyMs),
          creditsTotal: Number(args?.creditsTotal),
        })
        return outcome.ok ? text(`已记录 ${accountId.slice(0, 8)}；池内共 ${outcome.accounts} 个账号。`) : failure(outcome.text)
      },
    })

    ctx.tools.register({
      name: 'workbuddy_pool_rotate',
      description:
        'Change which account this package uses for that region: writes the active-account record agh-connect-workbuddy/active.<region>.json, after which the credential loader prefers that account plugin-scoped token file, so the catalogue, media, check-in and CLI tools make their upstream calls with it. With no accountId the account holding the largest last-known balance is chosen; if no account carries a numeric balance the call fails instead of picking arbitrarily. It changes only this package\u0027s local selection: it does not modify pool membership, does not touch the WorkBuddy desktop login and makes no network request.',
      parameters: poolRotateParameters,
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
      async execute(args) {
        const home = resolveHome()
        const region = regionOf(args?.region)
        const outcome = rotatePool(home, region, typeof args?.accountId === 'string' && args.accountId !== '' ? args.accountId : undefined)
        return outcome.ok ? text(outcome.text) : failure(outcome.text)
      },
    })

    ctx.tools.register({
      name: 'workbuddy_record_balance',
      description:
        'Record one workbuddy balance sample into the local credit ledger, the same write the source plugin performs on every balance read. Writes `.workbuddy-ledger.<region>.<account>.json` under the harness home as `{version:1, days:[…]}` with one row per local day (a later sample replaces an earlier one for the same day, 60 days retained, atomic rename, mode 0600). Pass total plus any package breakdown you actually read; nothing is inferred.',
      parameters: balanceParameters,
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
      async execute(args) {
        const total = Number(args?.total)
        if (!Number.isFinite(total)) return failure('参数 total 必填，且必须是数字（当前剩余积分合计）。')
        const region = regionOf(args.region)
        const home = resolveHome()
        const credential = loadCredential(region)
        const written = recordLedgerDay(home, {
          region,
          accountId: typeof args.accountId === 'string' && args.accountId !== '' ? args.accountId : credential.accountId ?? '',
          total,
          dailyPkgCount: Number(args.dailyPkgCount),
          dailyPkgSum: Number(args.dailyPkgSum),
          mainRemain: Number(args.mainRemain),
          freeRemain: Number(args.freeRemain),
          streakDays: Number(args.streakDays),
          checkedIn: args.checkedIn,
          nearestExpiryDays: Number(args.nearestExpiryDays),
        })
        if (!written) return failure(`未能写入账本；请确认 ${home} 可写。`)
        return text(`已写入账本：${written}（${REGION_LABEL[region]}，余额 ${total}）。`)
      },
    })

    if (mediaSwitches.image) ctx.tools.register({
      name: 'workbuddy_draw_image',
      description:
        'Generate one WorkBuddy image for one region. Requires a configured plugin credential (environment token or plugin-scoped token file). Uses POST /v2/images/generations, or /v2/images/edits when a reference image is supplied. Spends real credits per image. Pass prompt and size (both required) plus an optional image array for image-to-image, and set confirmSpend: true to authorise the charge; without it the call is refused before any request.',
      parameters: imageParameters,
      meta: { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: true },
      async execute(args) {
        if (!args || typeof args.prompt !== 'string' || args.prompt.trim() === '') {
          return failure('参数 prompt 必填，且必须是非空字符串。')
        }
        if (args?.confirmSpend !== true) return failure('这会真实扣积分：请在同一次调用里传 confirmSpend: true 以确认。')
        const rawSize = typeof args.size === 'string' ? args.size.trim() : ''
        const size = /^auto$/iu.test(rawSize) ? 'auto' : rawSize.replace(/[X×]/gu, 'x')
        if (!/^(auto|[0-9]+x[0-9]+)$/u.test(size)) return failure('参数 size 必须是「宽x高」（支持 x/X/×）或 auto，例如 1024x1024。')
        if ([ '2560x2560', '3072x3072', '4096x4096' ].includes(size)) return failure('上游已知会拒绝该尺寸：' + size + '；请换成 2560x1440 或更小的比例。')
        const imageInput = Array.isArray(args.image) ? args.image : []
        const converted = imageInput.length > 0 ? await toDataUrls(imageInput) : { ok: true, dataUrls: [] }
        if (!converted.ok) return failure(`参考图不可用：${converted.text}`)
        return runMedia('生图', args, () => ({
          prompt: args.prompt,
          size,
          ...(converted.dataUrls.length > 0 ? { image: converted.dataUrls } : {}),
          ...(typeof args.model === 'string' && args.model !== '' ? { model: args.model } : {}),
          ...(typeof args.watermark === 'boolean' ? { footnote: args.watermark } : {}),
        }))
      },
    })

    if (mediaSwitches.video) ctx.tools.register({
      name: 'workbuddy_draw_video',
      description:
        'Generate one WorkBuddy video for one region. Requires a configured plugin credential. Submits POST /v2/videos/generations, then polls /v2/videos/tasks every 5 seconds for up to 600 seconds until the video address appears. Spends real credits: set confirmSpend: true to authorise the charge, otherwise the call is refused before any request. Also pass prompt, seconds and any reference frames.',
      parameters: videoParameters,
      meta: { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: true },
      async execute(args) {
        if (!args || typeof args.prompt !== 'string' || args.prompt.trim() === '') {
          return failure('参数 prompt 必填，且必须是非空字符串。')
        }
        if (args?.confirmSpend !== true) return failure('这会真实扣积分：请在同一次调用里传 confirmSpend: true 以确认。')
        const frames = []
        for (const value of [args.image, args.last_image]) {
          if (Array.isArray(value)) { for (const entry of value) if (typeof entry === 'string' && entry !== '') frames.push(entry) } else if (typeof value === 'string' && value !== '') frames.push(value)
        }
        const convertedFrames = frames.length > 0 ? await toDataUrls(frames) : { ok: true, dataUrls: [] }
        if (!convertedFrames.ok) return failure(`参考帧不可用：${convertedFrames.text}`)
        const refImages = Array.isArray(args.reference_images) && args.reference_images.length > 0 ? await toDataUrls(args.reference_images) : { ok: true, dataUrls: [] }
        if (!refImages.ok) return failure(`参考图不可用：${refImages.text}`)
        const refVideos = Array.isArray(args.reference_videos) && args.reference_videos.length > 0 ? await toDataUrls(args.reference_videos) : { ok: true, dataUrls: [] }
        if (!refVideos.ok) return failure(`参考视频不可用：${refVideos.text}`)
        const refAudios = Array.isArray(args.reference_audios) && args.reference_audios.length > 0 ? await toDataUrls(args.reference_audios) : { ok: true, dataUrls: [] }
        if (!refAudios.ok) return failure(`参考音频不可用：${refAudios.text}`)
        const firstFrame = convertedFrames.dataUrls[0]
        const lastFrame = convertedFrames.dataUrls[1]
        let videoModel = typeof args.model === 'string' && args.model !== '' ? args.model : null
        if (!videoModel) {
          const region = regionOf(args.region)
          const credential = loadCredential(region)
          if (!credential.token) return failure('没有可用的 WorkBuddy token：设置 WORKBUDDY_CN_TOKEN / WORKBUDDY_GLOBAL_TOKEN，或写入 agh-connect-workbuddy/tokens/<region>.json。')
          const picked = await pickMediaModel(region, credential.token, 'video')
          if (!picked.ok) return failure(`无法确定视频模型：${picked.text}`)
          videoModel = picked.model
        }
        return runMedia('生视频', args, () => ({
          prompt: args.prompt,
          model: videoModel,
          seconds: Number.isInteger(args.seconds) ? args.seconds : 5,
          watermark: true,
          ...(firstFrame ? { image_url: firstFrame } : {}),
          ...(lastFrame ? { last_image_url: lastFrame } : {}),
          ...(refImages.dataUrls.length > 0 ? { reference_images: refImages.dataUrls.map((url) => ({ image_url: url })) } : {}),
          ...(refVideos.dataUrls.length > 0 ? { reference_videos: refVideos.dataUrls.map((url) => ({ video_url: url })) } : {}),
          ...(refAudios.dataUrls.length > 0 ? { reference_audios: refAudios.dataUrls.map((url) => ({ audio_url: url })) } : {}),
          ...(typeof args.negative_prompt === 'string' && args.negative_prompt !== '' ? { negative_prompt: args.negative_prompt } : {}),
          extra_parameters: {
            ...(typeof args.resolution === 'string' ? { resolution: args.resolution } : {}),
            ...(typeof args.aspect_ratio === 'string' ? { aspect_ratio: args.aspect_ratio } : {}),
            ...(typeof args.enable_audio === 'boolean' ? { enable_audio: args.enable_audio } : {}),
          },
        }))
      },
    })

    ctx.tools.register({
      name: 'codebuddy_ask',
      description:
        'Hand a task to the local CodeBuddy CLI and return its output, the equivalent of the source plugin CLI bridge. Runs the binary named by WORKBUDDY_CLI_BIN (default codebuddy) in the given working directory in stream-json mode: the prompt is written to stdin, never to argv, permission requests are denied, and the turn ends on the CLI result frame. Use only when the user asks for the local CLI route; it executes a real process on this machine.',
      parameters: askParameters,
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
      async execute(args) {
        const message = typeof args?.message === 'string' && args.message.trim() !== '' ? args.message : typeof args?.prompt === 'string' ? args.prompt : ''
        if (message.trim() === '') {
          return failure('参数 message 必填，且必须是非空字符串。')
        }
        const credential = loadCredential(regionOf(args.region))
        const result = await runCliTurn({
          prompt: String(message),
          cwd: (() => { const dir = typeof args.working_dir === 'string' && args.working_dir.trim() !== '' ? args.working_dir : args.cwd; return typeof dir === 'string' && dir.trim() !== '' ? dir.trim() : process.cwd() })(),
          token: credential.token ?? process.env.CODEBUDDY_AUTH_TOKEN,
          binary: process.env.WORKBUDDY_CLI_BIN || 'codebuddy',
          permissionMode: typeof args.permissionMode === 'string' ? args.permissionMode : args.allow_unattended === true ? 'bypassPermissions' : 'default',
          sessionId: typeof args.session_id === 'string' ? args.session_id : '',
          maxTurns: Number.isInteger(args.maxTurns) ? args.maxTurns : 30,
          model: typeof args.model === 'string' ? args.model : '',
          effort: typeof args.effort === 'string' ? args.effort : '',
          timeoutMs: Math.min(Math.max(Number(args.timeoutSeconds) || 300, 5), 1800) * 1000,
        })
        return result.ok ? text(result.text) : failure(result.text)
      },
    })


    // Scheduled check-in, mirroring the source auto-check-in tick. Opt-in: it only
    // runs when WORKBUDDY_AUTO_CHECKIN=1, so a package install never claims credits
    // on its own. Six-hourly; the day store prevents a second claim per day.
    if (process.env.WORKBUDDY_AUTO_CHECKIN === '1') {
      const tick = async () => {
        try {
          const region = 'cn'
          const credential = loadCredential(region)
          if (!credential.token) return
          const home = resolveHome()
          const day = new Date().toISOString().slice(0, 10)
          const done = readDone(home, region)
          if (done && done.day === day) return
          const status = await checkinStatus(region, credential.token)
          if (!status.ok) return
          if (status.done) { recordDone(home, region, day, 'already-done'); return }
          const claim = await checkinClaim(region, credential.token)
          if (claim.ok) recordDone(home, region, day, claim.text.slice(0, 200))
        } catch {
          // a scheduled tick never breaks the host
        }
      }
      const timer = setInterval(() => { void tick() }, 6 * 3600 * 1000)
      if (typeof timer.unref === 'function') timer.unref()
      if (typeof ctx.effect === 'function') ctx.effect(() => () => clearInterval(timer))
      void tick()
    }


    // Model routes: register the two WorkBuddy providers when the host exposes the
    // extension API. Failures are logged, never fatal.
    const cataloguePath = (region) => join(resolveHome(), 'agh-connect-workbuddy', `catalogue.${region}.json`)
    const fallbackFor = (region) => (FALLBACK_MODELS[region] ?? []).map((id) => ({ id, multimodal: false, contextWindow: null, maxTokens: null, name: null }))
    const modelsFor = (region) => {
      const home = resolveHome()
      try {
        const parsed = JSON.parse(readFileSync(cataloguePath(region), 'utf8'))
        const rows = Array.isArray(parsed.models) ? parsed.models.filter((row) => row && row.id).map((row) => ({ id: String(row.id), multimodal: row.image === true, contextWindow: Number.isFinite(row.contextWindow) ? row.contextWindow : null, maxTokens: Number.isFinite(row.maxTokens) ? row.maxTokens : null, name: typeof row.name === 'string' ? row.name : null })) : []
        return applyModelPrefs(rows.length > 0 ? rows : fallbackFor(region), readModelPrefs(home, region))
      } catch {
        return applyModelPrefs(fallbackFor(region), readModelPrefs(home, region))
      }
    }
    try {
        const loadApi = async () => {
          for (const specifier of ['@agnes/extension-api', '@agnes/plugin-runtime']) {
            try {
              const mod = await import(specifier)
              if (mod && typeof mod.defineModelAdapter === 'function' && mod.modelAdapterKind) return mod
            } catch {}
          }
          throw new Error('没有可用的 model-adapter API（@agnes/extension-api / @agnes/plugin-runtime）')
        }
        const api = await loadApi()
        registerModelRoutes(ctx, {
          defineModelAdapter: api.defineModelAdapter,
          modelAdapterKind: api.modelAdapterKind,
          modelsFor,
          credentialFor: (region) => loadCredential(region),
          credentialCandidates: (region) => credentialCandidates(region),
          modelPrefs: (region) => readModelPrefs(resolveHome(), region),
          sessionAccount: (sessionKey, region) => sessionAccountFor(resolveHome(), region, sessionKey),
          onUsage: (region, tokens) => recordUsage(resolveHome(), region, tokens),
          pausePolicy: (region, model) => { const record = readPause(resolveHome(), region); const now = Date.now(); const accounts = Object.entries(record.model.accounts ?? {}).filter(([, value]) => Number(value.untilMs) > now).map(([id]) => id); const sameModel = !record.model.name || record.model.name === 'default' || record.model.name === model; return { accounts: sameModel ? accounts : [], poolUntilMs: sameModel ? Number(record.model.pauseUntilMs ?? 0) : 0 } },
          onFailure: (region, fact) => { try { applyFailover(resolveHome(), region, fact) } catch {} },
          log: (line) => { if (ctx.logger && typeof ctx.logger.info === 'function') ctx.logger.info(`agh-connect-workbuddy: ${line}`) },
        })
    } catch (cause) {
        if (ctx.logger && typeof ctx.logger.warn === 'function') ctx.logger.warn(`agh-connect-workbuddy: model routes unavailable (${cause && cause.message ? cause.message : cause})`)
    }


    ctx.tools.register({
      name: 'workbuddy_status',
      description:
        'Report this package status like the source doctor/status commands: which regions have a usable credential (environment token or plugin token file), how many credential candidates the adapter could rotate through, which plugin stores exist (token files, pool, ledger days, pause record, persisted catalogue) with sizes and timestamps, and whether each region gateway base URL is overridden. Local and read-only; no network request is made.',
      parameters: statusParameters,
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute(args) {
        const home = resolveHome()
        const asJson = args?.format === 'json'
        const snapshot = { home, regions: {}, ledger: null, pool: null }
        const lines = ['## WorkBuddy 状态', '', `数据目录：\`${home}\``]
        for (const region of ['cn', 'global']) {
          const credential = loadCredential(region)
          const candidates = credentialCandidates(region)
          const base = GATEWAY[region].chat
          lines.push('', `### ${REGION_LABEL[region]}`)
          lines.push(`- 凭据：${credential.token ? '可用' : '不可用'}${credential.file ? `（${credential.desktop ? '桌面登录（需 WORKBUDDY_USE_DESKTOP_LOGIN=1）' : credential.file}）` : ''}`)
          lines.push(`- 可轮换候选：${candidates.length} 个`)
          lines.push(`- 网关：${base}`)
          snapshot.regions[region] = { credential: Boolean(credential.token), file: credential.file ?? null, candidates: candidates.length, base, registered: registrationState.registered }
          lines.push(`- 模型路由：${registrationState.registered ? '已注册' : '未注册'}（${registrationState.detail}）`)
          lines.push(`- 账号别名：${Object.keys(readAliases(home, region)).length} 个`)
          try {
            const catalogue = JSON.parse(readFileSync(join(home, 'agh-connect-workbuddy', `catalogue.${region}.json`), 'utf8'))
            lines.push(`- 已缓存目录：${Array.isArray(catalogue.models) ? catalogue.models.length : 0} 个模型（${new Date(catalogue.atMs).toISOString()}）`)
          } catch {
            lines.push('- 已缓存目录：无（将回落到内置名单）')
          }
        }
        const ledger = readLedgers(home)
        lines.push('', `账本：${ledger.ledgers.length} 个账号文件，${ledger.ledgers.reduce((sum, row) => sum + row.days.length, 0)} 条日样本`)
        const pool = readPool(home, 'cn')
        lines.push(`国内池：${Object.keys(pool.probes).length} 个账号记录`)
        const usageCn = readUsage(home, 'cn')
        lines.push(`模型用量：${usageCn.turns} 次请求，输入 ${usageCn.input} / 输出 ${usageCn.output} tokens`)
        snapshot.usage = { cn: usageCn }
        snapshot.ledger = { accounts: ledger.ledgers.length, days: ledger.ledgers.reduce((sum, row) => sum + row.days.length, 0) }
        snapshot.pool = { accounts: Object.keys(pool.probes).length }
        snapshot.routes = { registered: registrationState.registered, detail: registrationState.detail }
        return text(asJson ? JSON.stringify(snapshot, null, 2) : lines.join('\n'))
      },
    })

    ctx.tools.register({
      name: 'workbuddy_logout',
      description:
        'Remove this package stored credentials for a region: deletes the plugin token files under agh-connect-workbuddy/tokens/ and the active-account record, so later calls fall back to the environment token only. Local write; it never touches the WorkBuddy desktop login or the application-owned .workbuddy-* documents. Pass region (cn or global) or all: true.',
      parameters: logoutParameters,
      meta: { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: false },
      async execute(args) {
        const home = resolveHome()
        const regions = args?.all === true ? ['cn', 'global'] : [regionOf(args?.region)]
        const removed = []
        for (const region of regions) {
          const dir = join(home, 'agh-connect-workbuddy', 'tokens')
          try {
            for (const name of readdirSync(dir)) {
              if (!name.startsWith(region)) continue
              rmSync(join(dir, name), { force: true })
              removed.push(`tokens/${name}`)
            }
          } catch {}
          try {
            rmSync(join(home, 'agh-connect-workbuddy', `active.${region}.json`), { force: true })
            removed.push(`active.${region}.json`)
          } catch {}
        }
        return text(removed.length > 0 ? `已删除：${removed.join(', ')}。` : '没有可删除的本插件凭据。')
      },
    })


    ctx.tools.register({
      name: 'workbuddy_search',
      description:
        'Run a WorkBuddy-backed web search through the desktop gateway fast path (POST {chat}/agenttool/v1/search), returning title, url and snippet per result. Requires a configured plugin credential for the region; the result list is rendered as Markdown. This is the tool counterpart of the source search provider, not a host search takeover.',
      parameters: searchParameters,
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true },
      async execute(args) {
        const query = typeof args?.query === 'string' ? args.query.trim() : ''
        if (query === '') return failure('参数 query 必填。')
        const region = regionOf(args?.region)
        const credential = loadCredential(region)
        if (!credential.token) return failure('没有可用的 WorkBuddy token：设置 WORKBUDDY_CN_TOKEN / WORKBUDDY_GLOBAL_TOKEN，或写入 agh-connect-workbuddy/tokens/<region>.json。')
        const result = await gatewayFetch(`${GATEWAY[region].chat}/agenttool/v1/search`, { token: credential.token, region, method: 'POST', body: { query }, timeoutMs: 60_000 })
        if (!result.ok) return failure(`检索失败：${result.text}`)
        const payload = parseJson(result.text)
        const rows = payload && Array.isArray(payload.results) ? payload.results : []
        if (rows.length === 0) return text(`上游没有返回结果。响应前 200 字符：${result.text.slice(0, 200)}`)
        const lines = [`## WorkBuddy 检索：${query}`, '']
        for (const row of rows.slice(0, 20)) {
          lines.push(`- [${String(row.title ?? '(无标题)')}](${String(row.url ?? '')})`)
          if (typeof row.snippet === 'string' && row.snippet !== '') lines.push(`  ${row.snippet.slice(0, 300)}`)
        }
        return text(lines.join('\n'))
      },
    })


    ctx.tools.register({
      name: 'workbuddy_alias',
      description:
        'List, set or clear a local display alias for a WorkBuddy account (store: agh-connect-workbuddy/aliases.<region>.json). Names are trimmed, limited to 32 visible characters, reject control and bidi-override characters, and get a numeric suffix when already taken; an empty name clears the alias. Aliases never leave this machine and are not sent upstream.',
      parameters: aliasParameters,
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
      async execute(args) {
        const home = resolveHome()
        const region = regionOf(args?.region)
        const accountId = typeof args?.accountId === 'string' ? args.accountId.trim() : ''
        if (!accountId) {
          const aliases = readAliases(home, region)
          const entries = Object.entries(aliases)
          if (entries.length === 0) return text('该区域还没有别名。')
          return text(['## 账号别名', ...entries.map(([id, name]) => `- ${displayName(aliases, id)}` )].join('\n'))
        }
        const outcome = setAlias(home, region, accountId, typeof args?.name === 'string' ? args.name : '')
        return outcome.ok ? text(outcome.text) : failure(outcome.text)
      },
    })


    ctx.tools.register({
      name: 'workbuddy_transfer',
      description:
        'Export or import this package credential bundle: action=export writes agh-connect-workbuddy/transfer.json (mode 0600) holding the region token files and reports account ids and the path; action=import reads a bundle path and restores the token files with mode 0600. Token values are never printed and the WorkBuddy desktop login is not touched.',
      parameters: transferParameters,
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
      async execute(args) {
        const home = resolveHome()
        const action = typeof args?.action === 'string' ? args.action : ''
        if (action === 'export') {
          const regions = args?.all === true ? ['cn', 'global'] : [regionOf(args?.region)]
          const outcome = exportTokens(home, regions)
          if (!outcome.ok) return failure(outcome.text)
          return text(`已导出 ${outcome.accounts.length} 个账号凭据到 ${outcome.path}（${outcome.accounts.join(', ')}）。文件权限 0600，token 不会显示。`)
        }
        if (action === 'import') {
          const source = typeof args?.path === 'string' ? args.path.trim() : ''
          if (source === '') return failure('action=import 需要 path。')
          const outcome = importTokens(home, source)
          if (!outcome.ok) return failure(outcome.text)
          return text(`已导入 ${outcome.written.length} 个 token 文件：${outcome.written.join(', ')}。`)
        }
        return failure('参数 action 必须是 export 或 import。')
      },
    })


    ctx.tools.register({
      name: 'workbuddy_model_settings',
      description:
        'Manage per-model preferences for one region (store: agh-connect-workbuddy/models.<region>.json): list the current settings, enable or disable a model id (disabled models disappear from the registered routes), override the image-input flag per model, or set the default reasoning effort. Local configuration only; disabling a model never calls upstream and re-enabling restores it.',
      parameters: modelSettingsParameters,
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
      async execute(args) {
        const home = resolveHome()
        const region = regionOf(args?.region)
        const action = typeof args?.action === 'string' ? args.action : 'list'
        if (action === 'list') {
          const prefs = readModelPrefs(home, region)
          const enabled = Object.entries(prefs.enabled)
          const image = Object.entries(prefs.image)
          const lines = [`## 模型设置（${REGION_LABEL[region]}）`, '']
          lines.push(`- 默认推理档：${prefs.effort ?? '未设置'}`)
          lines.push(`- 已关闭模型：${enabled.filter(([, value]) => value === false).map(([id]) => id).join(', ') || '无'}`)
          lines.push(`- 图片输入覆盖：${image.map(([id, value]) => `${id}=${value ? '开' : '关'}`).join(', ') || '无'}`)
          return text(lines.join('\n'))
        }
        const modelId = typeof args?.modelId === 'string' ? args.modelId.trim() : ''
        if (action === 'enable' || action === 'disable') {
          if (modelId === '') return failure('需要 modelId。')
          const outcome = updateModelPrefs(home, region, { enabled: { [modelId]: action === 'enable' } })
          return outcome.ok ? text(`已${action === 'enable' ? '启用' : '关闭'} ${modelId}。`) : failure(outcome.text)
        }
        if (action === 'image') {
          if (modelId === '' || typeof args?.value !== 'boolean') return failure('image 需要 modelId 与 value（true/false）。')
          const outcome = updateModelPrefs(home, region, { image: { [modelId]: args.value } })
          return outcome.ok ? text(`已把 ${modelId} 的图片输入设为${args.value ? '开' : '关'}。`) : failure(outcome.text)
        }
        if (action === 'tool') {
          const which = typeof args?.modelId === 'string' ? args.modelId : ''
          if (!['image', 'video'].includes(which)) return failure('tool 需要 modelId 为 image 或 video，value 为 true/false。')
          if (typeof args?.value !== 'boolean') return failure('tool 需要 value 为 true/false。')
          const outcome = updateModelPrefs(home, region, { tools: { [which]: args.value } })
          return outcome.ok ? text(`已${args.value ? '开启' : '关闭'} ${which} 工具；重启会话后生效。`) : failure(outcome.text)
        }
        if (action === 'effort') {
          const effort = typeof args?.value === 'string' ? args.value : ''
          if (effort !== '' && !EFFORTS.includes(effort)) return failure(`value 必须是 ${EFFORTS.join('/')} 之一。`)
          const outcome = updateModelPrefs(home, region, { effort: effort === '' ? null : effort })
          return outcome.ok ? text(effort === '' ? '已清除默认推理档。' : `已把默认推理档设为 ${effort}。`) : failure(outcome.text)
        }
        return failure('action 必须是 list/enable/disable/image/effort。')
      },
    })


    ctx.tools.register({
      name: 'workbuddy_session_account',
      description:
        'Bind one WorkBuddy account to one session (store: agh-connect-workbuddy/sessions.<region>.json). With sessionKey only, the listing shows current bindings; with accountId it binds, and an empty accountId clears the binding. The adapter resolves the bound account first when streaming, so a session keeps its own credential while other sessions keep the package-wide selection. Local configuration only; upstream login and pool membership are untouched.',
      parameters: sessionAccountParameters,
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
      async execute(args) {
        const home = resolveHome()
        const region = regionOf(args?.region)
        const sessionKey = typeof args?.sessionKey === 'string' ? args.sessionKey : ''
        if (typeof args?.accountId !== 'string') {
          const bindings = readSessionBindings(home, region)
          const entries = Object.entries(bindings)
          if (entries.length === 0) return text('该区域还没有会话账号绑定。')
          const aliases = readAliases(home, region)
          return text(['## 会话账号', ...entries.map(([session, account]) => `- ${session} → ${displayName(aliases, account)}`)].join('\n'))
        }
        const outcome = bindSession(home, region, sessionKey, args.accountId)
        if (!outcome.ok) return failure(outcome.text)
        return text(outcome.bound ? `已将会话 ${sessionKey} 绑定到 ${outcome.bound.slice(0, 8)}。` : `已清除会话 ${sessionKey} 的账号绑定。`)
      },
    })


    ctx.tools.register({
      name: 'workbuddy_growth',
      description:
        'Read the domestic WorkBuddy growth activity and redeem a streak tier. status (default) fetches GET /v2/activity/growth/heatmap and GET /activity/growth/streak and reports today activity, streak days, makeup cards and redemption status; redeem requires tier (7d/14d/28d) plus confirmSpend: true and posts /activity/growth/redeem. Requires a domestic plugin credential; the international region has no growth programme.',
      parameters: growthParameters,
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
      async execute(args) {
        const region = regionOf(args?.region)
        if (region === 'global') return failure('国际版没有成长中心活动，未发起请求。')
        const credential = loadCredential(region)
        if (!credential.token) return failure('没有可用的 WorkBuddy 国内版 token，未发起请求。')
        const base = GATEWAY.cn.billing
        if ((args?.action ?? 'status') === 'status') {
          const readGrowth = async (path) => {
            const first = await gatewayFetch(`${base}/v2${path}`, { token: credential.token, region, timeoutMs: 30_000 })
            if (first.ok) return first
            return gatewayFetch(`${base}${path}`, { token: credential.token, region, timeoutMs: 30_000 })
          }
          const heat = await readGrowth('/activity/growth/heatmap')
          const streak = await readGrowth('/activity/growth/streak')
          const lines = ['## WorkBuddy 成长中心', '']
          if (heat.ok) {
            const env = parseJson(heat.text)
            const today = env && env.data && env.data.today ? env.data.today : {}
            lines.push(`- 今日活跃：${today.is_active === true ? '是' : '否'}（分数 ${today.score ?? '—'}，${today.status_text ?? ''}）`)
          } else lines.push(`- 热力图读取失败：${heat.text}`)
          if (streak.ok) {
            const env = parseJson(streak.text)
            const data = env && env.data ? env.data : {}
            lines.push(`- 连签：${data.streak ?? '—'} 天，补签卡：${data.makeup_cards ?? '—'}，兑换状态：${data.redemption_status ?? '—'}`)
          } else lines.push(`- 连签读取失败：${streak.text}`)
          return text(lines.join('\n'))
        }
        const tier = typeof args?.tier === 'string' ? args.tier : ''
        if (!['7d', '14d', '28d'].includes(tier)) return failure('redeem 需要 tier：7d / 14d / 28d。')
        if (args?.confirmSpend !== true) return failure('这会消耗连签兑换额度：请在同一次调用里传 confirmSpend: true。')
        const response = await gatewayFetch(`${base}/activity/growth/redeem`, { token: credential.token, region, method: 'POST', body: { tier, client_token: randomUUID() }, timeoutMs: 60_000 })
        if (!response.ok) return failure(`兑换失败：${response.text}`)
        return text(`已提交 ${tier} 兑换。上游响应前 300 字符：${response.text.slice(0, 300)}`)
      },
    })


    // Catalogue refresh: fetch and persist each region catalogue when a credential
    // exists, then repeat every six hours. Failures are silent by design (a stale
    // roster is better than a failed activate), and the interval is cleared with
    // the plugin effect.
    const refreshCatalogues = async () => {
      for (const region of ['cn', 'global']) {
        try {
          const credential = loadCredential(region)
          if (!credential.token) continue
          const listed = await gatewayFetch(`${GATEWAY[region].billing}/v3/config`, { token: credential.token, region, timeoutMs: 20_000 })
          if (!listed.ok) continue
          const models = modelsFromConfig(parseJson(listed.text))
          if (models.length === 0) continue
          mkdirSync(join(resolveHome(), 'agh-connect-workbuddy'), { recursive: true, mode: 0o700 })
          writeFileSync(join(resolveHome(), 'agh-connect-workbuddy', `catalogue.${region}.json`), JSON.stringify({ version: 1, atMs: Date.now(), models }, null, 2) + '\n', { mode: 0o600 })
        } catch {
          // keep the previous catalogue
        }
      }
    }
    void refreshCatalogues()
    {
      const timer = setInterval(() => { void refreshCatalogues() }, 6 * 3600 * 1000)
      if (typeof timer.unref === 'function') timer.unref()
      if (typeof ctx.effect === 'function') ctx.effect(() => () => clearInterval(timer))
    }


    ctx.tools.register({
      name: 'workbuddy_travel',
      description:
        'Domestic Buddy cat travel: status (default) reads travel/status and travel/config with the source /v2-then-bare fallback and reports the current state, available locations and any claimable record; depart requires location_id plus confirmSpend: true and posts travel/depart; claim requires record_id plus confirmSpend: true and posts travel/claim. Requires a domestic plugin credential; the international region has no travel programme.',
      parameters: travelParameters,
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
      async execute(args) {
        const region = regionOf(args?.region)
        if (region === 'global') return failure('国际版没有猫猫旅行活动，未发起请求。')
        const credential = loadCredential(region)
        if (!credential.token) return failure('没有可用的 WorkBuddy 国内版 token，未发起请求。')
        const base = GATEWAY.cn.billing
        const read = async (path) => {
          const first = await gatewayFetch(`${base}/v2${path}`, { token: credential.token, region, timeoutMs: 30_000 })
          if (first.ok) return first
          return gatewayFetch(`${base}${path}`, { token: credential.token, region, timeoutMs: 30_000 })
        }
        const action = typeof args?.action === 'string' ? args.action : 'status'
        if (action === 'status') {
          const status = await read('/activity/growth/buddy/travel/status')
          const config = await read('/activity/growth/buddy/travel/config')
          const lines = ['## 猫猫旅行', '']
          if (status.ok) {
            const data = (parseJson(status.text) || {}).data || {}
            lines.push(`- 状态：${data.state ?? data.status ?? '未知'}${data.current_location_id !== undefined ? `，所在地 ${data.current_location_id}` : ''}`)
            if (Array.isArray(data.claimable) && data.claimable.length > 0) lines.push(`- 可领取记录：${data.claimable.length} 条`)
          } else lines.push(`- 读取状态失败：${status.text}`)
          if (config.ok) {
            const data = (parseJson(config.text) || {}).data || {}
            const locations = Array.isArray(data.locations) ? data.locations : Array.isArray(data.list) ? data.list : []
            lines.push(`- 可选地点：${locations.length > 0 ? locations.map((row) => `${row.id ?? row.location_id}(${row.name ?? ''})`).join(', ') : '未返回'}`)
          } else lines.push(`- 读取配置失败：${config.text}`)
          return text(lines.join('\n'))
        }
        if (args?.confirmSpend !== true) return failure('这会在上游产生状态变更：请在同一次调用里传 confirmSpend: true。')
        if (action === 'depart') {
          const locationId = Number(args?.location_id)
          if (!Number.isFinite(locationId)) return failure('depart 需要 location_id。')
          const response = await gatewayFetch(`${base}/activity/growth/buddy/travel/depart`, { token: credential.token, region, method: 'POST', body: { location_id: locationId }, timeoutMs: 60_000 })
          if (!response.ok) return failure(`出发失败：${response.text}`)
          return text(`已提交前往 ${locationId} 的出发请求。上游响应前 300 字符：${response.text.slice(0, 300)}`)
        }
        if (action === 'claim') {
          const recordId = Number(args?.record_id)
          if (!Number.isFinite(recordId)) return failure('claim 需要 record_id。')
          const response = await gatewayFetch(`${base}/activity/growth/buddy/travel/claim`, { token: credential.token, region, method: 'POST', body: { record_id: recordId }, timeoutMs: 60_000 })
          if (!response.ok) return failure(`领取失败：${response.text}`)
          return text(`已提交领取记录 ${recordId}。上游响应前 300 字符：${response.text.slice(0, 300)}`)
        }
        return failure('action 必须是 status / depart / claim。')
      },
    })


    ctx.tools.register({
      name: 'workbuddy_login',
      description:
        'Browser sign-in against the WorkBuddy plugin API. action=start requests {base}/v2/plugin/auth/state?platform=workbuddy, stores the state with a ten-minute expiry and returns the login URL to open; action=poll exchanges {base}/v2/plugin/auth/token?state=… and, on success, saves the credential to agh-connect-workbuddy/tokens/<region>.json (mode 0600) without printing it; action=status reports the pending session. The token is never returned in tool output.',
      parameters: loginParameters,
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
      async execute(args) {
        const home = resolveHome()
        const region = regionOf(args?.region)
        const action = typeof args?.action === 'string' ? args.action : 'status'
        const sessionPath = join(home, 'agh-connect-workbuddy', `login.${region}.json`)
        const readSession = () => { try { return JSON.parse(readFileSync(sessionPath, 'utf8')) } catch { return null } }
        if (action === 'status') {
          const session = readSession()
          if (!session) return text('没有进行中的登录会话。')
          const left = Math.max(0, Math.round((Number(session.expiresAtMs) - Date.now()) / 1000))
          return text(`进行中的登录：${REGION_LABEL[region]}，剩余 ${left} 秒。`)
        }
        const base = GATEWAY[region].billing
        if (action === 'start') {
          const started = await gatewayFetch(`${base}/v2/plugin/auth/state?platform=workbuddy`, { token: 'x', region, method: 'GET', timeoutMs: 30_000 })
          if (!started.ok) return failure(`申请登录状态失败：${started.text}`)
          const envelope = parseJson(started.text) || {}
          if (envelope.code !== 0) return failure(`申请登录状态返回 code=${String(envelope.code)}`)
          const data = envelope.data || {}
          const state = typeof data.state === 'string' ? data.state : ''
          const url = typeof data.url === 'string' ? data.url : typeof data.qr_url === 'string' ? data.qr_url : ''
          if (state === '') return failure('上游没有返回 state。')
          try {
            mkdirSync(join(home, 'agh-connect-workbuddy'), { recursive: true, mode: 0o700 })
            writeFileSync(sessionPath, JSON.stringify({ version: 1, state, base, region, expiresAtMs: Date.now() + 600_000 }, null, 2) + '\n', { mode: 0o600 })
          } catch (cause) { return failure(`保存登录会话失败：${cause.message}`) }
          return text(url !== '' ? `请在浏览器打开：${url}（10 分钟内用 workbuddy_login action=poll 完成）` : '已获取 state，但没有返回登录链接；请重试或改用环境变量 token。')
        }
        if (action === 'poll') {
          const session = readSession()
          if (!session) return failure('没有进行中的登录会话，请先 action=start。')
          if (Number(session.expiresAtMs) <= Date.now()) return failure('登录会话已过期，请重新 action=start。')
          const polled = await gatewayFetch(`${session.base}/v2/plugin/auth/token?state=${encodeURIComponent(session.state)}`, { token: 'x', region, method: 'GET', timeoutMs: 30_000 })
          if (!polled.ok) return failure(`轮询登录失败：${polled.text}`)
          const envelope = parseJson(polled.text) || {}
          const data = envelope.data || {}
          const accessToken = typeof data.accessToken === 'string' ? data.accessToken : ''
          if (accessToken === '') {
            return text(`登录尚未完成（code=${String(envelope.code)}）。请继续在浏览器确认后再次 poll。`)
          }
          try {
            const dir = join(home, 'agh-connect-workbuddy', 'tokens')
            mkdirSync(dir, { recursive: true, mode: 0o700 })
            const path = join(dir, `${region}.json`)
            const temporary = `${path}.tmp-${process.pid}`
            writeFileSync(temporary, JSON.stringify({ accessToken, accountId: data.uid ?? data.accountId ?? null, expiresAtMs: typeof data.expiresAtMs === 'number' ? data.expiresAtMs : null }, null, 2) + '\n', { mode: 0o600 })
            renameSync(temporary, path)
            rmSync(sessionPath, { force: true })
            return text(`登录成功，凭据已保存到 agh-connect-workbuddy/tokens/${region}.json（0600）。token 不会显示。`)
          } catch (cause) {
            return failure(`保存凭据失败：${cause.message}`)
          }
        }
        return failure('action 必须是 start / poll / status。')
      },
    })


    ctx.tools.register({
      name: 'workbuddy_benefits',
      description:
        'Read and claim WorkBuddy promotional benefits on the domestic billing host: status reads /billing/meter/compensation-status and /billing/meter/check-gift-claimed and reports active/claimed/credit per kind; claim requires kind (compensation or gift) plus confirmSpend: true and posts /billing/meter/claim-compensation or /billing/meter/claim-gift, then re-reads the status so the answer reflects the server. Requires a domestic plugin credential; enterprise accounts are refused locally because every upstream write rejects them.',
      parameters: benefitsParameters,
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
      async execute(args) {
        const region = regionOf(args?.region)
        if (region === 'global') return failure('国际版没有这套福利接口，未发起请求。')
        const credential = loadCredential(region)
        if (!credential.token) return failure('没有可用的 WorkBuddy 国内版 token，未发起请求。')
        const base = GATEWAY.cn.billing
        const statusPaths = { compensation: '/billing/meter/compensation-status', gift: '/billing/meter/check-gift-claimed' }
        const claimPaths = { compensation: '/billing/meter/claim-compensation', gift: '/billing/meter/claim-gift' }
        const read = async (path) => {
          const first = await gatewayFetch(`${base}/v2${path}`, { token: credential.token, region, method: 'POST', body: {}, timeoutMs: 30_000 })
          if (first.ok) {
            const parsed = parseJson(first.text)
            if (!parsed || parsed.code === 0) return first
          }
          return gatewayFetch(`${base}${path}`, { token: credential.token, region, method: 'POST', body: {}, timeoutMs: 30_000 })
        }
        const describe = (kind, result) => {
          if (!result.ok) return `- ${kind}：读取失败（${result.text.slice(0, 80)}）`
          const data = (parseJson(result.text) || {}).data || {}
          const view = `active=${data.active === true} claimed=${data.claimed === true} credit=${data.credit_num ?? 0}`
          return `- ${kind}：${view}`
        }
        if ((args?.action ?? 'status') === 'status') {
          const lines = ['## WorkBuddy 福利', '']
          for (const kind of ['compensation', 'gift']) lines.push(describe(kind, await read(statusPaths[kind])))
          return text(lines.join('\n'))
        }
        const kind = typeof args?.kind === 'string' ? args.kind : ''
        if (!(kind in claimPaths)) return failure('claim 需要 kind：compensation 或 gift。')
        if (args?.confirmSpend !== true) return failure('这会向上游提交领取：请在同一次调用里传 confirmSpend: true。')
        const posted = await gatewayFetch(`${base}${claimPaths[kind]}`, { token: credential.token, region, method: 'POST', body: {}, timeoutMs: 60_000 })
        if (!posted.ok) return failure(`领取失败：${posted.text}`)
        const after = await read(statusPaths[kind])
        return text(`已提交 ${kind} 领取。\n${describe(kind, after)}`)
      },
    })


    // Projection: count sessions opened for this profile, so the client can show a
    // WorkBuddy presence line without querying anything.
    try {
      if (ctx.projections && typeof ctx.projections.register === 'function') {
        ctx.projections.register({
          name: 'workbuddy.credits',
          stateVersion: 1,
          stateSchema: { type: 'object', properties: { total: { type: 'number' }, region: { type: 'string' } }, required: ['total'], additionalProperties: false },
          init: () => ({ total: 0, region: 'cn' }),
          apply: (state, event) => {
            const data = event && typeof event === 'object' ? (event.data ?? event.payload ?? {}) : {}
            const total = Number(data.total)
            if (!Number.isFinite(total)) return state
            return { total, region: typeof data.region === 'string' ? data.region : 'cn' }
          },
          view: (state) => ({ label: 'WorkBuddy 积分', total: Number(state && state.total) || 0, region: (state && state.region) || 'cn' }),
        })
      }
    } catch (cause) {
      if (ctx.logger && typeof ctx.logger.warn === 'function') ctx.logger.warn(`agh-connect-workbuddy: projection unavailable (${cause && cause.message ? cause.message : cause})`)
    }


    ctx.tools.register({
      name: 'workbuddy_usage',
      description:
        'Report the token usage this package recorded from measured model responses: per region the request count and input/output/cache-read/cache-write totals from agh-connect-workbuddy/usage.<region>.json, plus the last update time. Local and read-only; it never calls upstream and does not estimate what it did not measure.',
      parameters: usageParameters,
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
      async execute(args) {
        const home = resolveHome()
        const regions = args?.region ? [regionOf(args.region)] : ['cn', 'global']
        const rows = regions.map((region) => ({ region, ...readUsage(home, region) }))
        if (args?.format === 'json') return text(JSON.stringify({ home, usage: rows }, null, 2))
        const lines = ['## WorkBuddy 模型用量', '', '| 区域 | 请求数 | 输入 tokens | 输出 tokens | 缓存命中 | 最后更新 |', '| --- | --- | --- | --- | --- | --- |']
        for (const row of rows) {
          lines.push(`| ${REGION_LABEL[row.region]} | ${row.turns} | ${row.input} | ${row.output} | ${row.cacheRead} | ${row.updatedAtMs ? new Date(row.updatedAtMs).toISOString().slice(0, 19).replace('T', ' ') : '—'} |`)
        }
        lines.push('', '只统计插件实测到的响应；没有 usage 帧的请求不计入，也不做估算。')
        return text(lines.join('\n'))
      },
    })

    for (const [name, file, description] of [
      ['workbuddy-draw-image', './skills/workbuddy-draw-image/SKILL.md', 'WorkBuddy 生图：调用前报价与确认、尺寸与参考图、扣费与失败处理。'],
      ['workbuddy-draw-video', './skills/workbuddy-draw-video/SKILL.md', 'WorkBuddy 生视频：时长与参考帧、提交与等待、扣费与失败处理。'],
      ['workbuddy-credit-overview', './skills/workbuddy-credit-overview/SKILL.md', '按真实账本文件汇总积分，并区分本机凭据状态与上游目录。'],
    ]) {
      ctx.skills.register({ name, description, body: readFileSync(new URL(file, import.meta.url), 'utf8') })
    }
  },
}

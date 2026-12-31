// Agnes 社区插件：小鲸鱼余额挂件。
//
// 上游是「宿主插件 + Web 客户端组件」的产品：右下角小鲸鱼挂件、点击查余额的泡泡、
// 轮次结束/提问/授权/余额过低的提醒、按密钥指纹分本的用量账本，以及 Electron 桌面模式。
// 本插件把它搬到 Agnes 的四层上：
//   · 工具面 tools     —— 余额查询、账本汇总、提醒策略、配置自检（全部只读）；
//   · 状态行 slots     —— 常驻一行「余额 / 今日已观测消费」；
//   · 客户端组件       —— client/agnes.client.json 声明的角落挂件（鲸鱼按钮 + 泡泡）；
//   · 技能 skills      —— 数据目录、api 契约、记账口径与不可移植边界。

import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { allModels, executeBalance, getPath, parseBalance, buildRequest, usesSecretTemplate, KEY_SOURCES } from './lib/balance.mjs'
import { loadLedgers, summarize, totals, beijingDay } from './lib/ledger.mjs'
import { observeOnce, snapshot as stateSnapshot } from './lib/observe.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')
const here = path.dirname(fileURLToPath(import.meta.url))

export function whaleDir() {
  // 只用插件自己的数据目录（<AGH_HOME>/data/whale-widget/），不扫描宿主 home。
  const base = (process.env.AGH_HOME || '').trim() || path.join(os.homedir(), '.agh')
  return path.join(path.resolve(base), 'data', 'whale-widget')
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

const fmt = (n, currency) => `${Number(n).toFixed(4).replace(/0+$/, '').replace(/\.$/, '.00')} ${currency || ''}`.trim()

/* ------------------------------ 参数 ------------------------------ */

const obj = (properties, description) => ({
  [Kind]: 'Object',
  type: 'object',
  description,
  properties,
  additionalProperties: false,
})
const opt = (schema) => ({ ...schema, [Optional]: 'Optional' })

const balanceParameters = obj(
  {
    model: opt({ [Kind]: 'String', type: 'string', description: '模型 id（默认 deepseek 内置模型；可用 whale_setup_check 查看全部 id）。' }),
  },
  '余额查询参数（全部可选）。',
)
const usageParameters = obj(
  {
    days: opt({ [Kind]: 'Number', type: 'number', description: '最近多少天，默认 7，范围 1-366。' }),
  },
  '账本汇总参数（全部可选）。',
)
const emptyParameters = obj({}, '无参数。')

const readLocal = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }
const readRemote = { isReadOnly: true, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true }

const text = (t) => ({ content: [{ type: 'text', text: t }] })
const fail = (t) => ({ content: [{ type: 'text', text: t }], isError: true })

/* ------------------------------ 工具 ------------------------------ */

async function balanceReport(ctx, args) {
  const dir = whaleDir()
  const registry = readJson(path.join(dir, 'api.json'))
  const models = allModels(registry)
  const wanted = typeof args?.model === 'string' ? args.model.trim() : ''
  const model = wanted ? models.find((m) => String(m.id) === wanted) : models[0]
  if (!model) {
    return fail(`没有 id 为「${wanted}」的余额模型。可用模型：${models.map((m) => m.id).join('、')}`)
  }
  try {
    const result = await executeBalance(model, ctx)
    const lines = [`模型：${model.label}（${model.id}${model.builtin ? '，内置' : ''}）`, `观测时间：${beijingDay()}（北京时间）`]
    if (result.kind === 'quota') {
      lines.push('', '订阅额度：')
      for (const w of result.windows) {
        const pct = w.percent === null ? '—' : `${w.percent.toFixed(1)}%`
        const reset = w.resetAt ? `，重置于 ${String(w.resetAt)}` : ''
        lines.push(`  · ${w.name}：已用 ${pct}${reset}`)
      }
    } else {
      lines.push('', '余额：')
      for (const b of result.balances) lines.push(`  · ${fmt(b.amount, b.currency)}`)
      if (result.total !== null && result.total !== undefined) lines.push(`  额度上限：${fmt(result.total, result.currency)}`)
      if (result.used !== null && result.used !== undefined) lines.push(`  已用：${fmt(result.used, result.currency)}`)
      if (result.items && result.items.length > 1) {
        lines.push('', `明细 ${result.items.length} 项：`)
        for (const item of result.items) lines.push(`  · ${fmt(item.amount, item.currency)}`)
      }
      if (result.balances.length > 1) lines.push('', '提示：多币种余额分别记账，账本不会把不同币种相加。')
    }
    lines.push('', `凭据来源：${KEY_SOURCES}`)
    return text(lines.join('\n'))
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return fail(
      [
        `余额查询失败（模型 ${model.label}）：${message}`,
        '修复步骤：',
        `  1. 凭据：在 AGH 凭据里添加 ${model.keyRef || '该模型的 keyRef'}（插件只读凭据存储，不读环境变量）。`,
        '  2. 请求：核对 api.json 里该模型的 request.url 与 response 的 JSON 路径；内置模型不需要配置。',
        '  3. 网络：当前档位需允许出网；自建网关要在该模型上设置 allowCustomHost: true，否则凭据不会发送。',
      ].join('\n'),
    )
  }
}

function usageReport(args) {
  const requested = Number(args?.days)
  const days = Number.isFinite(requested) ? Math.min(366, Math.max(1, Math.round(requested))) : 7
  const dir = whaleDir()
  const sources = loadLedgers(dir)
  if (sources.length === 0) {
    return text(
      [
        `账本尚未建立：${dir}`,
        '账本由本插件的观察循环写入 state.json（每次取到余额就按北京时间自然日记一行）；需要历史数据时，把旧挂件的 usage.json / usage-archive.json 放到该目录。',
      ].join('\n'),
    )
  }
  const rows = summarize(sources, { days })
  if (rows.length === 0) return text(`账本存在但没有可用日行：${sources.map((s) => s.file).join('、')}`)
  const lines = [
    `用量账本（最近 ${days} 天内的 ${rows.length} 行，按北京时间自然日）`,
    `数据来源：${sources.map((s) => `${s.kind}`).join('、')}`,
    '',
    '| 日期 | 币种 | 已观测消费 | 本数 | 部分数据 | 备注 |',
    '| --- | --- | --- | --- | --- | --- |',
  ]
  for (const row of rows) {
    const notes = []
    if (row.needsReview) notes.push('有到账待核对')
    if (row.overlapped.length) notes.push(`${row.overlapped.length} 本窗口重叠未计入`)
    if (row.legacy) notes.push('含旧版汇总')
    if (row.partial) notes.push(row.partialReason || '部分数据')
    lines.push(
      `| ${row.day} | ${row.currency} | ${row.amount.toFixed(4)} | ${row.books} | ${row.partial ? '是' : '否'} | ${notes.join('；') || '—'} |`,
    )
  }
  lines.push('', '合计（按币种分别累计，同日同币种仅合并窗口不重叠的本）：')
  for (const t of totals(rows)) lines.push(`  · ${fmt(t.amount, t.currency)}`)
  if (!rows.some((r) => r.day === beijingDay())) lines.push('', '提示：今天还没有观测记录 —— 挂件没在跑，或余额接口没取到数。')
  return text(lines.join('\n'))
}

function reminderReport() {
  const dir = whaleDir()
  const usage = readJson(path.join(dir, 'usage.json')) || {}
  const alert = usage.alert && typeof usage.alert === 'object' ? usage.alert : {}
  const budget = usage.budget && typeof usage.budget === 'object' ? usage.budget : {}
  const events = usage.events && typeof usage.events === 'object' ? usage.events : {}
  const row = (name, on, extra) => `| ${name} | ${on === false ? '关' : '开'} | ${extra || '—'} |`
  const lines = [
    '提醒策略（来自 usage.json；本插件只执行余额阈值与预算超支两类，提问/授权等待没有钩子可用）',
    '',
    '| 提醒 | 状态 | 参数 |',
    '| --- | --- | --- |',
    row('余额过低', alert.on, `阈值 ${alert.below ?? 5}${alert.autoClose === false ? '，常驻' : `，${alert.ttlSec ?? 6}s 自动关闭`}`),
    row('预算超支', budget.on, `阈值 ${budget.amount ?? 10}${budget.autoClose === false ? '，常驻' : `，${budget.ttlSec ?? 6}s 自动关闭`}`),
    row('每轮花费', events.turnCost?.on, events.turnCost?.bubbleOn === false ? '不出泡泡' : `泡泡开${events.turnCost?.systemNotify ? ' + 系统通知' : ''}`),
    row('任务结束', events.taskEnd?.on, `音效 ${events.taskEnd?.sel || 'frag:cost_a'}`),
    row('提问等待', events.question?.on, events.question?.autoClose ? `${events.question.ttlSec ?? 180}s 自动关闭` : '等用户回答后关闭'),
    row('授权等待', events.approval?.on, events.approval?.autoClose ? `${events.approval.ttlSec ?? 180}s 自动关闭` : '等用户回答后关闭'),
    '',
    `时段切换提示：${usage.periodTip?.on === false ? '关' : '开'}；自动刷新提示：${usage.autoRefreshTip ? '开' : '关'}`,
    '说明：本插件只读取这份设置并解释语义；真正弹泡泡、播音效的是挂件本体（Web 客户端组件）。',
  ]
  return text(lines.join('\n'))
}

function setupReport() {
  const dir = whaleDir()
  const registry = readJson(path.join(dir, 'api.json'))
  const models = allModels(registry)
  const sources = loadLedgers(dir)
  const rows = summarize(sources, { days: 7 })
  const entries = [
    ['数据目录', dir, existsSync(dir)],
    ['余额模型配置 api.json', path.join(dir, 'api.json'), existsSync(path.join(dir, 'api.json'))],
    ['观察账本 state.json', path.join(dir, 'state.json'), existsSync(path.join(dir, 'state.json'))],
    ['旧版账本 usage.json', path.join(dir, 'usage.json'), existsSync(path.join(dir, 'usage.json'))],
    ['历史归档 usage-archive.json', path.join(dir, 'usage-archive.json'), existsSync(path.join(dir, 'usage-archive.json'))],
  ]
  let assetCount = 0
  try {
    assetCount = readdirSync(path.join(here, 'assets')).length
  } catch {
    assetCount = 0
  }
  const lines = ['小鲸鱼余额挂件自检', '', '| 项目 | 路径 | 状态 |', '| --- | --- | --- |']
  for (const [label, file, ok] of entries) lines.push(`| ${label} | ${file} | ${ok ? '就位' : '缺失'} |`)
  const shell = process.env.AGH_HOME ? 'AGH_HOME/data/whale-widget' : '默认 ~/.agh/data/whale-widget'
  lines.push('', `随包素材：assets/ 下 ${assetCount} 个文件（角色图、泡泡图、切入音效），无需放进数据目录`)
  lines.push(`数据目录来源：${shell}`)
  lines.push('', `可用余额模型（${models.length}）：`)
  for (const m of models) {
    lines.push(`  · ${m.id}（${m.label}${m.builtin ? '，内置模板' : ''}${m.kind === 'quota' ? '，额度型' : ''}，凭据 ${m.keyRef || '无'}）`)
  }
  lines.push('', `账本来源：${sources.length ? sources.map((s) => s.kind).join('、') : '未发现'}；最近 7 天可用日行 ${rows.length} 行`)
  lines.push('', '界面：客户端组件 client/agnes.client.json 已声明（右下角鲸鱼按钮 + 泡泡），状态行插槽提供余额与今日消费。')
  lines.push('边界：桌面模式（透明窗口、系统音频律动）与 MOD 运行时依赖 Electron 壳，社区插件无法表达；见技能说明。')
  if (!existsSync(dir) || !existsSync(path.join(dir, 'state.json'))) {
    lines.push('', '下一步：让挂件跑一次以生成数据目录，或把旧挂件的 whale-widget 目录复制到上面显示的路径。')
  }
  return text(lines.join('\n'))
}

/* ------------------------------ 状态行 ------------------------------ */

function statusLine() {
  try {
    const dir = whaleDir()
    const sources = loadLedgers(dir)
    if (sources.length === 0) return { text: '小鲸鱼：等待账本（挂件尚未写入用量）', level: 'info' }
    const rows = summarize(sources, { days: 2, now: Date.now() })
    const today = beijingDay()
    const todays = rows.filter((r) => r.day === today)
    if (todays.length === 0) return { text: '小鲸鱼：今天还没有观测记录', level: 'info' }
    const parts = todays.map((r) => fmt(r.amount, r.currency))
    const partial = todays.some((r) => r.partial)
    return { text: `小鲸鱼：今日已观测消费 ${parts.join(' / ')}${partial ? '（部分数据）' : ''}`, level: 'info' }
  } catch {
    return { text: '小鲸鱼：账本暂不可读', level: 'warn' }
  }
}

/* ------------------------------ 插件入口 ------------------------------ */

export const inject = ['tools', 'skills', 'slots', 'services', 'hooks', 'eventLog']

export function apply(ctx) {
  let body = ''
  try {
    body = readFileSync(path.join(here, 'SKILL.md'), 'utf8')
  } catch {
    body = ''
  }
  if (body.trim() !== '') {
    ctx.skills.register({
      name: 'whale-widget-config',
      description: '小鲸鱼余额挂件的数据目录、api.json 契约、内置模型与凭据来源、1e-8 定点记账口径、提醒语义与不可移植边界。',
      body,
    })
  }

  ctx.tools.register({
    name: 'whale_balance',
    description:
      '查询账户余额或订阅额度：默认用内置 DeepSeek 模板（/user/balance，多币种 balance_infos），也可指定 api.json 里的模型；凭据只从 AGH 凭据存储（ctx.credentials.resolve）解析，未配置或不可达时返回修复步骤。',
    parameters: balanceParameters,
    meta: readRemote,
    async execute(args) {
      try {
        return await balanceReport(ctx, args)
      } catch (err) {
        return fail(`余额查询失败：${err instanceof Error ? err.message : String(err)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'whale_usage_summary',
    description:
      '按北京时间自然日汇总账本（state.json、usage-archive.json 与旧版 usage.json），同币种合并、窗口重叠时取较大者，部分数据单独标注。只读本地文件。',
    parameters: usageParameters,
    meta: readLocal,
    async execute(args) {
      try {
        return usageReport(args)
      } catch (err) {
        return fail(`读取账本失败：${err instanceof Error ? err.message : String(err)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'whale_reminder_policy',
    description: '解释 usage.json 里的提醒设置（余额阈值、预算、轮次与等待提醒的开关和自动关闭时长），并说明本插件实际只执行余额与预算两类。只读。',
    parameters: emptyParameters,
    meta: readLocal,
    async execute() {
      try {
        return reminderReport()
      } catch (err) {
        return fail(`读取提醒设置失败：${err instanceof Error ? err.message : String(err)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'whale_setup_check',
    description: '报告挂件数据目录、余额模型（含内置模板）、账本来源、素材与客户端组件是否就位，并说明哪部分只留在挂件本体里。只读。',
    parameters: emptyParameters,
    meta: readLocal,
    async execute() {
      try {
        return setupReport()
      } catch (err) {
        return fail(`自检失败：${err instanceof Error ? err.message : String(err)}`)
      }
    },
  })

  try {
    ctx.slots.register('status.line', () => statusLine())
  } catch {
    /* 没有状态行插槽的宿主仍保留工具与客户端组件。 */
  }

  // 观察循环：上游观察余额并写账本；这里定时 + 轮次结束双路径触发，
  // 写插件自己的 state.json，并通过声明的 profile 服务交给客户端。
  let timer = null
  const tick = () => {
    observeOnce(whaleDir(), ctx, readJson(path.join(whaleDir(), 'api.json')))
      .then((state) => {
        if (state && ctx.eventLog && typeof ctx.eventLog.append === 'function') {
          try {
            ctx.eventLog.append('whale-widget.observe', {
              balance: state.balance || null,
              reminders: Array.isArray(state.reminders) ? state.reminders : [],
              at: state.updatedAt || Date.now(),
            })
          } catch {
            /* 事件日志不可用时仍保留 state.json */
          }
        }
      })
      .catch(() => {})
  }
  try {
    timer = setInterval(tick, 60000)
    if (timer && typeof timer.unref === 'function') timer.unref()
  } catch {
    timer = null
  }

  // 轮次结束与停止都是上游的提醒触发点。
  if (ctx.hooks && typeof ctx.hooks.register === 'function') {
    for (const event of ['turn_end', 'turn_stopping']) {
      try {
        ctx.hooks.register(event, () => {
          tick()
          return null
        })
      } catch {
        /* 该宿主不支持这个钩子时保留定时路径 */
      }
    }
  }

  if (ctx.services && typeof ctx.services.register === 'function') {
    try {
      ctx.services.register({
        name: 'whale.state',
        kind: 'query',
        scope: 'profile',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: { type: 'object' },
        timeoutMs: 5000,
        maxResultBytes: 65536,
        handler: () => stateSnapshot(whaleDir()),
      })
    } catch {
      /* 服务不可用时客户端显示空态，不回退到虚构数字 */
    }
  }
}

export const name = 'agh-whale-widget'
export const main = { name, inject, apply }

export { getPath, parseBalance, buildRequest, usesSecretTemplate }

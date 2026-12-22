// Agnes 社区插件：腾讯会议 CLI（tmeet）接入。
//
// 上游是两件东西：一个 Go 写的「腾讯会议命令行工具」（README 里给出 npm 全局安装
// 方式，二进制按平台分发）和一份同仓的 CLI-SKILL（主 SKILL.md + 场景手册 +
// 逐命令参考）。两者合起来才有意义：技能告诉模型怎么用，CLI 才真正落到腾讯会议
// 开放平台。
//
// 本插件的接入方式：
//   - `tmeet_query` / `tmeet_command` 把上游 CLI 的命令面按「只读 / 写入」两档
//     暴露成 AGH 工具，argv 原样透传，不重写上游参数契约；
//   - `tmeet_docs` 读取随包分发的场景手册与命令参考（上游技能里的相对路径）；
//   - `tmeet_doctor` 做接入自检：二进制是否就位、登录态是否有效；
//   - 注册 `tmeet` 技能，保留上游全部场景索引、命令总览与安全规则。
//
// 二进制不在本包内（上游走 npm 全局安装 + 平台产物），所以工具在未安装或未登录时
// 返回可读的修复步骤而不是抛错；`auth login` 与 `event consume` 属于前台等待与
// 长驻流，插件不代为执行。

import { spawn } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const here = path.dirname(fileURLToPath(import.meta.url))
const DOCS_ROOT = path.join(here, 'docs')

/** 上游文档里每个命令组的只读子命令。 */
const READ_ONLY = {
  auth: ['status'],
  meeting: ['get', 'list', 'list-ended', 'search', 'invitees-list', 'attachment-download'],
  record: ['search', 'content', 'access'],
  report: ['participants', 'participants-export', 'waiting-room-log', 'job-result'],
  control: [],
  minutes: ['search', 'get'],
  contact: ['search', 'lookup-by-phone', 'lookup-by-email'],
  app: ['get'],
  tshoot: ['log'],
  event: ['list', 'schema', 'status'],
}

/** 上游文档里每个命令组的写入（变更远端状态）子命令。 */
const WRITE = {
  auth: ['logout'],
  meeting: ['create', 'update', 'cancel', 'list-add', 'invitees-add', 'invitees-remove', 'invitees-replace'],
  record: ['share-set', 'settings-set', 'permission-apply'],
  report: [],
  control: ['call', 'kick', 'waiting-room'],
  minutes: [],
  contact: [],
  app: ['set'],
  tshoot: ['feedback'],
  event: ['stop'],
}

/** 只能在用户终端里跑的命令：前者前台等授权，后者是长驻 NDJSON 流。 */
const TERMINAL_ONLY = [
  ['auth', 'login'],
  ['event', 'consume'],
]

const MAX_STREAM_CHARS = 200_000
const DEFAULT_TIMEOUT_MS = 120_000

const readMeta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: true,
}

const writeMeta = {
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  isOpenWorld: true,
}

const argsSchema = {
  type: 'array',
  items: { [Kind]: 'String', type: 'string' },
  description:
    '等价于 `tmeet` 后面的参数数组，逐项透传、不经 shell。例：["meeting","list","--start","2026-04-01T00:00:00+08:00"]。',
}

function describeVocabulary(table) {
  return Object.entries(table)
    .filter(([, subs]) => subs.length > 0)
    .map(([group, subs]) => `${group}: ${subs.join(' / ')}`)
    .join('\n')
}

function quoteArg(arg) {
  if (/^[A-Za-z0-9@%_+=:,./-]+$/.test(arg)) return arg
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

function renderCommand(args) {
  return `tmeet ${args.map(quoteArg).join(' ')}`
}

/** 解析可执行文件：优先 TMEET_BIN，否则用 PATH 上的 tmeet。 */
function resolveBinary() {
  const explicit = (process.env.TMEET_BIN || '').trim()
  return explicit === '' ? 'tmeet' : explicit
}

function runCli(args, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const bin = resolveBinary()
  return new Promise((resolve) => {
    let settled = false
    let stdout = ''
    let stderr = ''
    let timer = null
    const finish = (payload) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(payload)
    }
    let child
    try {
      child = spawn(bin, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      finish({ spawnError: error instanceof Error ? error.message : String(error), bin })
      return
    }
    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
      finish({
        timedOut: true,
        bin,
        stdout,
        stderr,
        code: null,
      })
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      if (stdout.length < MAX_STREAM_CHARS) stdout += chunk.toString('utf8').slice(0, MAX_STREAM_CHARS - stdout.length)
    })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_STREAM_CHARS) stderr += chunk.toString('utf8').slice(0, MAX_STREAM_CHARS - stderr.length)
    })
    child.on('error', (error) => {
      finish({ spawnError: error instanceof Error ? error.message : String(error), bin, code: null, stdout, stderr })
    })
    child.on('close', (code) => {
      finish({ code, bin, stdout, stderr })
    })
  })
}

function textResult(text, isError = false) {
  return isError
    ? { content: [{ type: 'text', text }], isError: true }
    : { content: [{ type: 'text', text }] }
}

function classify(args, table) {
  if (!Array.isArray(args) || args.length === 0) {
    return { ok: false, detail: '缺少命令参数。' }
  }
  const cleaned = []
  for (const raw of args) {
    if (typeof raw !== 'string') return { ok: false, detail: 'args 里每一项都必须是字符串。' }
    if (raw === '') return { ok: false, detail: 'args 里不允许空字符串。' }
    cleaned.push(raw)
  }
  const group = cleaned[0]
  if (!Object.prototype.hasOwnProperty.call(table, group)) {
    return { ok: false, detail: `未知命令组 "${group}"。` }
  }
  const sub = cleaned[1]
  if (sub === undefined) return { ok: false, detail: `命令组 "${group}" 缺少子命令。` }
  if (sub.startsWith('-')) return { ok: false, detail: `命令组 "${group}" 缺少子命令，收到的是选项 "${sub}"。` }
  if (TERMINAL_ONLY.some(([g, s]) => g === group && s === sub)) {
    return {
      ok: false,
      terminalOnly: true,
      detail: `tmeet ${group} ${sub} 不能通过插件工具执行：${group === 'auth' ? '它输出授权链接后前台等待用户完成登录' : '它是长驻 NDJSON 事件流'}。请在终端里直接运行该命令。`,
    }
  }
  if (!table[group].includes(sub)) {
    const allowed = table[group]
    return {
      ok: false,
      detail: `tmeet ${group} ${sub} 不属于本工具负责的范围。本工具支持：\n${describeVocabulary(table)}`,
    }
  }
  return { ok: true, args: cleaned }
}

function listDocNames(prefix = DOCS_ROOT, relBase = '') {
  const out = []
  let entries = []
  try {
    entries = readdirSync(prefix, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = relBase === '' ? entry.name : `${relBase}/${entry.name}`
    const full = path.join(prefix, entry.name)
    if (entry.isDirectory()) {
      out.push(...listDocNames(full, rel))
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      try {
        statSync(full)
        out.push(rel)
      } catch {}
    }
  }
  return out
}

function normalizeDocName(name) {
  return String(name || '')
    .trim()
    .replace(/^\.\//, '')
    .replace(/^docs\//, '')
    .replace(/\\/g, '/')
}

function readDoc(name) {
  const names = listDocNames()
  if (names.length === 0) {
    return { text: '插件包内没有找到随包文档（docs/ 缺失或被裁剪）。请重新安装插件包。', isError: true }
  }
  const wanted = normalizeDocName(name)
  if (wanted === '') {
    return {
      text: `缺少 name 参数。可用文档（共 ${names.length} 篇）：\n${names.join('\n')}\n\n用法：tmeet_docs { name: "scenes/schedule-query.md" }`,
      isError: true,
    }
  }
  let hit = names.find((candidate) => candidate === wanted)
  if (!hit) {
    const suffix = names.filter((candidate) => candidate.endsWith(`/${wanted}`) || path.basename(candidate) === wanted)
    if (suffix.length === 1) hit = suffix[0]
    else if (suffix.length > 1) {
      return { text: `文档名 "${wanted}" 有多个候选，请写明前缀：\n${suffix.join('\n')}`, isError: true }
    }
  }
  if (!hit) {
    return {
      text: `没有名为 "${wanted}" 的文档。可用文档（共 ${names.length} 篇）：\n${names.join('\n')}`,
      isError: false,
    }
  }
  try {
    const body = readFileSync(path.join(DOCS_ROOT, hit), 'utf8')
    return { text: `<!-- docs/${hit} -->\n${body}`, isError: false }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { text: `读取 docs/${hit} 失败：${message}`, isError: true }
  }
}

function formatRun(command, result) {
  const lines = [`$ ${command}`]
  if (result.spawnError) {
    lines.push(`启动失败：${result.spawnError}`)
    lines.push('修复步骤：')
    lines.push('  1. 安装 CLI：npm install -g @tencentcloud/tmeet@latest')
    lines.push('  2. 确认 `tmeet` 在 PATH 上，或把可执行文件绝对路径放进 TMEET_BIN 环境变量。')
    lines.push('  3. 在终端执行一次 `tmeet auth login` 完成腾讯会议授权。')
    return { text: lines.join('\n'), isError: true }
  }
  if (result.timedOut) {
    lines.push('执行超时，进程已被终止；结果未知，重试前先用对应的查询命令核对状态。')
    if (result.stdout.trim() !== '') lines.push('stdout:', result.stdout.trim())
    if (result.stderr.trim() !== '') lines.push('stderr:', result.stderr.trim())
    return { text: lines.join('\n'), isError: true }
  }
  const stdout = result.stdout.trim()
  const stderr = result.stderr.trim()
  if (stdout !== '') lines.push('stdout:', stdout)
  if (stderr !== '') lines.push('stderr:', stderr)
  if (stdout === '' && stderr === '') lines.push('（无输出）')
  lines.push(`exit: ${result.code === null ? 'unknown' : result.code}`)
  const failed = result.code !== 0
  if (failed && stderr.includes('user config is empty')) {
    lines.push('说明：本机还没有登录态，请在终端执行 `tmeet auth login` 后再重试。')
  }
  return { text: lines.join('\n'), isError: failed }
}

const docsMeta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
}

const queryParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    args: argsSchema,
    timeoutMs: {
      [Kind]: 'Number',
      [Optional]: 'Optional',
      type: 'integer',
      minimum: 1000,
      maximum: 300000,
      description: '命令超时（毫秒），默认 120000。',
    },
  },
  required: ['args'],
  additionalProperties: false,
}

const commandParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    args: argsSchema,
    timeoutMs: {
      [Kind]: 'Number',
      [Optional]: 'Optional',
      type: 'integer',
      minimum: 1000,
      maximum: 300000,
      description: '命令超时（毫秒），默认 120000。',
    },
  },
  required: ['args'],
  additionalProperties: false,
}

const docsParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    name: {
      [Kind]: 'String',
      [Optional]: 'Optional',
      type: 'string',
      description: '文档名，与上游技能里的相对路径一致，如 scenes/schedule-query.md、references/tmeet-record-content.md。',
    },
    list: {
      [Kind]: 'Boolean',
      [Optional]: 'Optional',
      type: 'boolean',
      description: '为 true 时只列出全部可用文档名。',
    },
  },
  additionalProperties: false,
}

const doctorParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    runStatus: {
      [Kind]: 'Boolean',
      [Optional]: 'Optional',
      type: 'boolean',
      description: '为 false 时只报告二进制解析结果，不执行 tmeet auth status（默认 true）。',
    },
  },
  additionalProperties: false,
}

async function doctorReport(args) {
  const bin = resolveBinary()
  const lines = ['腾讯会议 CLI（tmeet）接入自检']
  lines.push(`可执行文件: ${bin}${(process.env.TMEET_BIN || '').trim() === '' ? '（来自 PATH）' : '（来自 TMEET_BIN）'}`)
  const configDir = (process.env.TMEET_CLI_CONFIG_DIR || '').trim()
  const dataDir = (process.env.TMEET_CLI_DATA_DIR || '').trim()
  lines.push(`配置目录: ${configDir === '' ? '默认（~/.tmeet/）' : configDir}`)
  lines.push(`数据目录: ${dataDir === '' ? '平台默认' : dataDir}`)
  if (args?.runStatus === false) {
    lines.push('已按参数跳过登录态检查。')
    return { text: lines.join('\n'), isError: false }
  }
  const result = await runCli(['auth', 'status'], { timeoutMs: 5000 })
  if (result.spawnError) {
    lines.push(`登录态: 无法检查，启动失败（${result.spawnError}）。`)
    lines.push('修复步骤: npm install -g @tencentcloud/tmeet@latest，或把可执行文件路径写入 TMEET_BIN。')
    return { text: lines.join('\n'), isError: false }
  }
  const out = `${result.stdout}\n${result.stderr}`.trim()
  if (result.timedOut) {
    lines.push('登录态: 检查超时（5s）。')
  } else if (/Not logged in/i.test(out)) {
    lines.push('登录态: 未登录。请在终端执行 `tmeet auth login` 完成授权后再重试。')
  } else if (/Logged in/i.test(out)) {
    const tokenLine = out.split(/\r?\n/).find((line) => /AccessToken:/i.test(line))
    lines.push(`登录态: 已登录${tokenLine ? `（${tokenLine.trim().replace(/\s+/g, ' ')}）` : ''}。`)
  } else if (out === '') {
    lines.push(`登录态: 未知（exit ${result.code === null ? 'unknown' : result.code}，无输出）。`)
  } else {
    lines.push(`登录态: 未知（exit ${result.code === null ? 'unknown' : result.code}）。`)
    lines.push(out.split(/\r?\n/).slice(0, 5).join('\n'))
  }
  return { text: lines.join('\n'), isError: false }
}

export const main = {
  name: '@tencentcloud/tmeet',
  inject: ['tools', 'skills'],
  apply(ctx) {
    let skillBody = ''
    try {
      skillBody = readFileSync(path.join(here, 'SKILL.md'), 'utf8')
    } catch {
      skillBody = ''
    }
    if (skillBody.trim() !== '') {
      ctx.skills.register({
        name: 'tmeet',
        description:
          '腾讯会议 CLI：建会/改会/取消会议、找会议与录制、读纪要/待办/逐字稿、邀请与移除参会人、会中呼叫踢人、参会与等候室报告、录制权限与分享配置、元宝笔记、事件订阅、应用配置。',
        body: skillBody,
      })
    }

    ctx.tools.register({
      name: 'tmeet_query',
      description: `执行只读的腾讯会议 CLI 命令（不改变远端状态）。args 为 tmeet 后的参数数组，例：["meeting","list"]。支持：\n${describeVocabulary(READ_ONLY)}`,
      parameters: queryParameters,
      meta: readMeta,
      async execute(args) {
        const verdict = classify(args?.args, READ_ONLY)
        if (!verdict.ok) {
          return textResult(verdict.detail, true)
        }
        const result = await runCli(verdict.args, { timeoutMs: args?.timeoutMs ?? DEFAULT_TIMEOUT_MS })
        const formatted = formatRun(renderCommand(verdict.args), result)
        return textResult(formatted.text, formatted.isError)
      },
    })

    ctx.tools.register({
      name: 'tmeet_command',
      description: `执行会改变腾讯会议远端状态的 CLI 命令。执行前必须先向用户展示目标与影响并取得明确确认；args 为 tmeet 后的参数数组，例：["meeting","update","--meeting-code","931945029","--subject","周会"]。支持：\n${describeVocabulary(WRITE)}`,
      parameters: commandParameters,
      meta: writeMeta,
      async execute(args) {
        const verdict = classify(args?.args, WRITE)
        if (!verdict.ok) {
          return textResult(verdict.detail, true)
        }
        const result = await runCli(verdict.args, { timeoutMs: args?.timeoutMs ?? DEFAULT_TIMEOUT_MS })
        const formatted = formatRun(renderCommand(verdict.args), result)
        return textResult(formatted.text, formatted.isError)
      },
    })

    ctx.tools.register({
      name: 'tmeet_docs',
      description:
        '读取本插件随包分发的腾讯会议 CLI 场景手册与命令参考（等价于上游技能里的 scenes/、references/ 相对路径）。name 缺省或 list=true 时列出全部文档名。',
      parameters: docsParameters,
      meta: docsMeta,
      async execute(args) {
        if (args?.list === true || args?.name === undefined || args?.name === '') {
          const names = listDocNames()
          return textResult(`可用文档（共 ${names.length} 篇）：\n${names.join('\n')}`)
        }
        const doc = readDoc(args.name)
        return textResult(doc.text, doc.isError)
      },
    })

    ctx.tools.register({
      name: 'tmeet_doctor',
      description:
        '只读自检：报告 tmeet 可执行文件解析结果、配置目录来源，并尝试读取登录态；未安装或未登录时给出修复步骤。',
      parameters: doctorParameters,
      meta: readMeta,
      async execute(args) {
        try {
          const report = await doctorReport(args)
          return textResult(report.text, report.isError)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return textResult(`自检失败：${message}\n下一步：确认本机已安装 tmeet 并可在 PATH 上找到。`, true)
        }
      },
    })
  },
}

export default main


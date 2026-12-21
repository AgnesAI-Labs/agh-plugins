// Agnes 社区插件：Argo 多源检索与核验工具面。
//
// 上游是原宿主插件：它把本机 argo 检索进程（MCP stdio / CLI 单发）包装成原生工具、
// 内置检索 provider 接缝、子代理编排（wide_research）和浏览器工作台。AGH 只提供
// tools / skills / hooks / services / providers 等表面，没有检索 provider 接缝、
// 没有子代理编排、也没有插件自带浏览器面板，因此这里保留可移植的核心：
//   - 14 个 argo 原生工具（名称、description、参数 schema、参数白名单与上游一致）
//   - argo_doctor 只读自检工具（报告入口命令解析结果，不联网）
//   - argo-research skill：把上游 wide_research 的取证规范改写成宿主代理可直接
//     执行的流程（多轨规划 → 并行检索 → 信源账本 → 汇总），不再依赖子代理。
//
// 工具调用走本机 argo 进程：默认 `npx -y github:taxueseek/argo call <tool> <json>`，
// 指向本机 mcp_server.py 时改用 `--call`。进程不可用、超时或被服务拒绝时返回可读
// 错误文本，不抛出未捕获异常，也不把任何密钥写进输出。

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TOOL_SPECS } from './tools.mjs'

const PACKAGE_ROOT = dirname(fileURLToPath(import.meta.url))
const SKILL_PATH = join(PACKAGE_ROOT, 'skills', 'argo-research', 'SKILL.md')

export const CANONICAL_TOOLS = Object.freeze([
  'argo_search',
  'argo_fetch',
  'argo_code',
  'argo_evidence',
  'argo_clarify',
  'argo_crawl',
])

export const DEFAULTS = Object.freeze({
  command: 'npx',
  args: Object.freeze(['-y', 'github:taxueseek/argo']),
  tools: CANONICAL_TOOLS,
  timeoutMs: 60_000,
  maxChars: 24_000,
  keyRefs: Object.freeze(['DEEPSEEK_API_KEY']),
  argoEnv: Object.freeze([]),
})

// 外部进程调用类工具：会启动 npx（写包缓存、可能触发下载）并消耗第三方额度，
// 因此都不声明 isReadOnly；只有不联网的 argo_doctor / argo_local_read 声明只读。
const META_EXTERNAL = Object.freeze({
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: true,
})

const META_EXEC = Object.freeze({
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  isOpenWorld: true,
})

const META_LOCAL_READ = Object.freeze({
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
})

const META_DOCTOR = Object.freeze({
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
})

const Kind = Symbol.for('TypeBox.Kind')

const doctorParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    tool: {
      [Kind]: 'String',
      type: 'string',
      description: '可选：只看某个 argo 工具是否已注册（缺省列出全部）。',
    },
  },
  additionalProperties: false,
}

function ok(value) {
  return { content: [{ type: 'text', text: String(value) }] }
}

function fail(message) {
  return { content: [{ type: 'text', text: `argo 调用失败：${message}` }], isError: true }
}

function clip(value, maximum) {
  const text = String(value)
  return text.length <= maximum ? text : `${text.slice(0, Math.max(0, maximum - 1))}…`
}

function asStringArray(value, maximum) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed === '') continue
    out.push(trimmed)
    if (out.length >= maximum) break
  }
  return out
}

function resolveEntry(config = {}) {
  const command = typeof config.command === 'string' && config.command.trim() !== ''
    ? config.command.trim()
    : (typeof process.env.ARGO_SEARCH_PYTHON === 'string' && process.env.ARGO_SEARCH_PYTHON.trim() !== ''
      ? process.env.ARGO_SEARCH_PYTHON.trim()
      : DEFAULTS.command)
  const configuredArgs = asStringArray(config.args, 32)
  if (configuredArgs.length > 0) return { command, args: configuredArgs }
  const serverScript = typeof process.env.ARGO_SEARCH_MCP_SERVER === 'string'
    ? process.env.ARGO_SEARCH_MCP_SERVER.trim()
    : ''
  if (serverScript !== '') return { command, args: [serverScript] }
  return { command, args: [...DEFAULTS.args] }
}

function resolveTimeout(config = {}) {
  const value = Number(config.timeoutMs)
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULTS.timeoutMs
}

function resolveMaxChars(config = {}) {
  const value = Number(config.maxChars)
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULTS.maxChars
}

function enabledTools(config = {}) {
  const configured = asStringArray(config.tools, 32)
  const names = configured.length > 0 ? configured : [...DEFAULTS.tools]
  const out = []
  for (const name of names) {
    if (TOOL_SPECS[name] !== undefined && !out.includes(name)) out.push(name)
  }
  return out
}

// 只把白名单里的凭证名与本机已存在的开关转发进子进程；值不进任何输出。
function childEnv(config = {}) {
  const env = { ...process.env }
  const refs = asStringArray(config.keyRefs, 64).length > 0
    ? asStringArray(config.keyRefs, 64)
    : [...DEFAULTS.keyRefs]
  const forwarded = []
  for (const ref of refs) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) continue
    if (typeof process.env[ref] === 'string' && process.env[ref] !== '') forwarded.push(ref)
  }
  for (const entry of asStringArray(config.argoEnv, 64)) {
    const eq = entry.indexOf('=')
    if (eq <= 0) continue
    const key = entry.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    env[key] = entry.slice(eq + 1).trim()
  }
  return { env, forwarded }
}

function spawnArgs(entry, tool, payload) {
  const usesMcpServerScript = entry.args.some((arg) => arg.endsWith('mcp_server.py'))
  return usesMcpServerScript
    ? [...entry.args, '--call', tool, payload]
    : [...entry.args, 'call', tool, payload]
}

function pickArgs(args, allowed) {
  const out = {}
  for (const [key, value] of Object.entries(args ?? {})) {
    if (!allowed.includes(key)) continue
    if (value === undefined || value === null || value === '') continue
    out[key] = value
  }
  return out
}

function unwrapPayload(stdout) {
  const trimmed = stdout.trim()
  if (trimmed === '') return ''
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return trimmed
  }
  const body = parsed?.content?.[0]?.text
  if (typeof body === 'string' && body.trim() !== '') return body
  return trimmed
}

function errorText(stdout, stderr) {
  const body = unwrapPayload(stdout)
  if (body !== '') return body
  return stderr.trim() !== '' ? stderr.trim() : 'argo 进程没有输出'
}

function runArgoCall({ command, args, env, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('调用已取消'))
      return
    }
    const winShell = process.platform === 'win32' && /(?:^|[\\/])(?:npx|npm)(?:\.cmd)?$|\.cmd$|\.bat$/i.test(String(command))
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
      ...(winShell ? { shell: true } : {}),
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer = null
    const MAX_BYTES = 4 * 1024 * 1024
    const detachAbort = () => signal?.removeEventListener?.('abort', onAbort)
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      detachAbort()
      fn(value)
    }
    const onAbort = () => {
      try { child.kill() } catch {}
      settle(reject, new Error('调用已取消'))
    }
    if (signal?.addEventListener) signal.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      try { child.kill() } catch {}
      settle(reject, new Error(`argo 进程超时（${timeoutMs}ms）`))
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_BYTES) stdout += chunk
    })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 256 * 1024) stderr += chunk
    })
    child.on('error', (err) => settle(reject, err))
    child.on('close', (code) => {
      if (code === 0) {
        settle(resolve, stdout)
        return
      }
      settle(reject, new Error(`argo 进程退出码 ${code}：${clip(errorText(stdout, stderr), 500)}`))
    })
  })
}

function describeEntry(config) {
  const { command, args } = resolveEntry(config)
  const shellLike = /\s/.test(command)
  const resolvable = shellLike || command.includes('/') || command.includes('\\')
    ? shellLike || existsSync(command)
    : true
  return { command, args, resolvable }
}

function formatDoctor(config) {
  const tools = enabledTools(config)
  const entry = describeEntry(config)
  const { forwarded } = childEnv(config)
  const lines = [
    'Argo 接入自检',
    `入口命令：${entry.command}`,
    `入口参数：${entry.args.length > 0 ? entry.args.join(' ') : '(空)'}`,
    `入口可执行：${entry.resolvable ? '是' : '否（命令不存在，检查 command / ARGO_SEARCH_PYTHON）'}`,
    `单次超时：${resolveTimeout(config)}ms`,
    `返回上限：${resolveMaxChars(config)} 字符`,
    `已启用的 argo 工具：${tools.length > 0 ? tools.join(', ') : '(无)'}`,
    `已转发的凭证名：${forwarded.length > 0 ? forwarded.join(', ') : '(无；未配置的凭证不会转发)'}`,
    `已转发的引擎开关：${asStringArray(config.argoEnv, 64).length} 项`,
    `调用形态：${entry.args.some((arg) => arg.endsWith('mcp_server.py')) ? '本机 mcp_server.py --call' : 'argo CLI call'}`,
    '提示：真实调用需要 Node.js 18+；本机 python3 入口需要 Python 3.9+ 与 PyYAML。',
  ]
  return lines.join('\n')
}

export function apply(ctx, config = {}) {
  const toolList = enabledTools(config)
  const external = toolList.filter((name) => name !== 'argo_recompute')

  for (const name of toolList) {
    const spec = TOOL_SPECS[name]
    if (spec === undefined) continue
    const isExec = name === 'argo_recompute'
    const isLocalRead = name === 'argo_local_read'
    const meta = isExec ? META_EXEC : (isLocalRead ? META_LOCAL_READ : META_EXTERNAL)
    ctx.tools.register({
      name,
      description: spec.description,
      parameters: spec.parameters,
      meta,
      async execute(args = {}, exec) {
        try {
          const picked = pickArgs(args, spec.allowed)
          const payload = JSON.stringify(picked)
          const entry = resolveEntry(config)
          const { env } = childEnv(config)
          const stdout = await runArgoCall({
            command: entry.command,
            args: spawnArgs(entry, name, payload),
            env,
            timeoutMs: resolveTimeout(config),
            signal: exec?.signal,
          })
          const body = unwrapPayload(stdout)
          if (body === '') return fail(`${name} 没有返回内容`)
          return ok(clip(body, resolveMaxChars(config)))
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error))
        }
      },
    })
  }

  ctx.tools.register({
    name: 'argo_doctor',
    description: '检查 Argo 接入配置：入口命令与参数、可执行性、已启用工具、超时与凭证转发名单。不联网、不启动外部进程，排障时先跑它。',
    parameters: doctorParameters,
    meta: META_DOCTOR,
    async execute(args = {}) {
      try {
        const wanted = typeof args?.tool === 'string' ? args.tool.trim() : ''
        if (wanted !== '') {
          const known = TOOL_SPECS[wanted] !== undefined
          const enabled = toolList.includes(wanted)
          return ok(`argo 工具 ${wanted}：${known ? 'AGH 侧已实现' : '未知工具'}；${enabled ? '当前已注册' : '当前未在 tools 配置中启用'}。`)
        }
        return ok(formatDoctor(config))
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error))
      }
    },
  })

  if (typeof ctx.skills?.register === 'function' && external.length > 0) {
    try {
      const body = readFileSync(SKILL_PATH, 'utf8')
      ctx.skills.register({
        name: 'argo-research',
        description: '用 Argo 工具做多轨检索、来源核验与信源账本汇总；替代上游依赖子代理的 wide_research 编排。',
        body,
      })
    } catch (error) {
      if (typeof ctx.logger?.warn === 'function') {
        ctx.logger.warn(`argo-research skill 未注册：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  return { tools: [...toolList, 'argo_doctor'] }
}

export const main = { name: 'argo', apply }
export default main

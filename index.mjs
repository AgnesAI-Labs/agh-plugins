// ByteRover 本地知识树适配插件（AGH 版）。
//
// 对应 source/ 的能力矩阵（search / remember / status）：
//   1. 检查 brv 与本机知识目录是否可用            → brv status
//   2. 查询知识树中与问题相关的上下文             → brv query -- <问题>
//   3. 把新的结论归档进知识树                     → brv curate -- <内容>
//   4. 解析实际使用的知识目录（不调用 CLI）       → 目录解析
//
// 为什么不使用 source 里的 provider-sdk 注册方式：那套 API 由上游的 Memory Spaces
// 父插件包提供（peerDependency），属于生态内组合约定而不是 AGH 宿主能力；AGH 侧
// 用工具面表达同样的三个动作即可，无需宿主改动。brv 未安装或未就绪时，工具返回
// 带安装指引的可读错误文本，而不是抛出未捕获异常。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import process from 'node:process'
import {
  describeKnowledgeDirectory,
  ensureKnowledgeDirectory,
  INSTALL_GUIDANCE,
  resolveKnowledgeDirectory,
  runBrv,
} from './lib/brv.mjs'

const Kind = Symbol.for('TypeBox.Kind')

const DEFAULT_QUERY_TIMEOUT_MS = 10_000
const DEFAULT_CURATE_TIMEOUT_MS = 120_000
const STATUS_TIMEOUT_MS = 15_000
const QUERY_MAX_CHARS = 5_000
const RESULT_MAX_CHARS = 8_000

const SKILL_DIR = new URL('./skills/', import.meta.url)

const string = (extra = {}) => ({ [Kind]: 'String', type: 'string', ...extra })

const integer = (extra = {}) => ({ [Kind]: 'Integer', type: 'integer', ...extra })

const object = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const noParameters = object({})

const queryParameters = object({
  query: string({
    minLength: 1,
    maxLength: QUERY_MAX_CHARS,
    description: '要查询的问题或关键词；超过 5000 字符会被截断。',
  }),
  timeoutMs: integer({
    minimum: 1_000,
    maximum: 120_000,
    description: '可选的查询超时毫秒数，默认 10000。',
  }),
})

const curateParameters = object({
  content: string({
    minLength: 1,
    maxLength: 200_000,
    description: '要归档进知识树的内容，通常是一段结论、约定或事实说明。',
  }),
  timeoutMs: integer({
    minimum: 1_000,
    maximum: 600_000,
    description: '可选的归档超时毫秒数，默认 120000（brv curate 会做异步抽取）。',
  }),
})

const directoryParameters = object({
  workingDirectory: string({
    maxLength: 4_096,
    description: '可选：覆盖本次解析使用的知识目录，相对路径按 AGH 状态目录解析。',
  }),
})

const statusMeta = Object.freeze({
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
})

const queryMeta = Object.freeze({
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
})

const directoryMeta = Object.freeze({
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
})

const curateMeta = Object.freeze({
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  isOpenWorld: false,
})

function textResult(payload) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
  return { content: [{ type: 'text', text }] }
}

function errorResult(message) {
  return { content: [{ type: 'text', text: message }], isError: true }
}

function describeError(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

async function guard(run) {
  try {
    return textResult(await run())
  }
  catch (error) {
    return errorResult(describeError(error))
  }
}

function numberOption(value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} 必须是正数毫秒值，收到 ${String(value)}。`)
  }
  return Math.trunc(parsed)
}

// 插件配置（AGH 中通过插件配置面板写入）与工具参数共同决定一次调用。
function readSettings(env = process.env) {
  const cliPath = String(env.AGH_BYTEROVER_CLI_PATH ?? '').trim() || 'brv'
  const apiKey = String(env.BRV_API_KEY ?? '').trim()
  const defaultDirectory = String(env.AGH_BYTEROVER_DIR ?? '').trim()
  const queryTimeoutMs = numberOption(env.AGH_BYTEROVER_QUERY_TIMEOUT_MS, DEFAULT_QUERY_TIMEOUT_MS, 'AGH_BYTEROVER_QUERY_TIMEOUT_MS')
  const curateTimeoutMs = numberOption(env.AGH_BYTEROVER_CURATE_TIMEOUT_MS, DEFAULT_CURATE_TIMEOUT_MS, 'AGH_BYTEROVER_CURATE_TIMEOUT_MS')
  return { cliPath, apiKey, defaultDirectory, queryTimeoutMs, curateTimeoutMs }
}

function knowledgeDirectory(settings, workingDirectory) {
  return ensureKnowledgeDirectory(resolveKnowledgeDirectory({
    workingDirectory: String(workingDirectory ?? '').trim() || undefined,
    defaultDirectory: settings.defaultDirectory || undefined,
  }))
}

async function invokeBrv(settings, args, { directory, timeoutMs, signal }) {
  const result = await runBrv({
    command: settings.cliPath,
    args,
    cwd: directory,
    env: process.env,
    timeoutMs,
    apiKey: settings.apiKey,
    ...(signal === undefined ? {} : { signal }),
  })
  const stdout = result.stdout.trim()
  const stderr = result.stderr.trim()
  if (result.exitCode !== 0) {
    throw new Error(stderr || stdout || `brv 退出码 ${String(result.exitCode)}`)
  }
  return stdout
}

function summarize(stdout) {
  if (stdout.length < 20 || /^no relevant (?:context|memories)\b/iu.test(stdout)) {
    return { found: false, hint: 'ByteRover 没有找到相关的记忆。' }
  }
  const content = stdout.length > RESULT_MAX_CHARS
    ? `${stdout.slice(0, RESULT_MAX_CHARS)}\n\n[... 已截断]`
    : stdout
  return { found: true, content }
}

export const byteroverPlugin = {
  name: 'agh-mnemon-provider-byterover',
  inject: ['tools', 'skills'],

  apply(ctx) {
    // 宿主配置对象在不同 AGH 版本里可能不可读，这里只从环境变量与工具参数取配置。
    const settings = () => readSettings()

    ctx.tools.register({
      name: 'byterover_status',
      description: '检查本机 brv CLI 与 ByteRover 知识目录是否可用（执行 brv status），返回健康状态、使用的可执行文件与知识目录。',
      parameters: noParameters,
      meta: statusMeta,
      async execute(_input, extra) {
        return guard(async () => {
          const current = settings()
          const directory = knowledgeDirectory(current)
          try {
            const stdout = await invokeBrv(current, ['status'], {
              directory,
              timeoutMs: STATUS_TIMEOUT_MS,
              signal: extra?.signal,
            })
            return { healthy: true, cliPath: current.cliPath, directory, output: stdout }
          }
          catch (error) {
            return { healthy: false, cliPath: current.cliPath, directory, error: describeError(error) }
          }
        })
      },
    })

    ctx.tools.register({
      name: 'byterover_query',
      description: '在 ByteRover 本地知识树中查询与问题相关的上下文（执行 brv query -- <问题>）；没有命中时返回空结果与提示。',
      parameters: queryParameters,
      meta: queryMeta,
      async execute({ query, timeoutMs } = {}, extra) {
        return guard(async () => {
          const question = String(query ?? '').trim()
          if (question === '') throw new Error('query 不能为空。')
          const current = settings()
          const directory = knowledgeDirectory(current)
          const stdout = await invokeBrv(current, ['query', '--', question.slice(0, QUERY_MAX_CHARS)], {
            directory,
            timeoutMs: numberOption(timeoutMs, current.queryTimeoutMs, 'timeoutMs'),
            signal: extra?.signal,
          })
          return { provider: 'byterover', directory, ...summarize(stdout) }
        })
      },
    })

    ctx.tools.register({
      name: 'byterover_curate',
      description: '把一段结论或事实归档进 ByteRover 本地知识树（执行 brv curate -- <内容>）。这是写入操作，写完后知识树会异步抽取。',
      parameters: curateParameters,
      meta: curateMeta,
      async execute({ content, timeoutMs } = {}, extra) {
        return guard(async () => {
          const body = String(content ?? '').trim()
          if (body === '') throw new Error('content 不能为空。')
          const current = settings()
          const directory = knowledgeDirectory(current)
          await invokeBrv(current, ['curate', '--', body], {
            directory,
            timeoutMs: numberOption(timeoutMs, current.curateTimeoutMs, 'timeoutMs'),
            signal: extra?.signal,
          })
          return {
            provider: 'byterover',
            directory,
            action: 'stored',
            summary: 'ByteRover 已把这段记忆归档进本地知识树。',
          }
        })
      },
    })

    ctx.tools.register({
      name: 'byterover_knowledge_dir',
      description: '解析 ByteRover 本次会使用的本地知识目录绝对路径（不调用 brv、不写入文件）。',
      parameters: directoryParameters,
      meta: directoryMeta,
      async execute({ workingDirectory } = {}) {
        return guard(async () => {
          const current = settings()
          const directory = resolveKnowledgeDirectory({
            workingDirectory: String(workingDirectory ?? '').trim() || undefined,
            defaultDirectory: current.defaultDirectory || undefined,
          })
          return { ...describeKnowledgeDirectory(directory), cliPath: current.cliPath }
        })
      },
    })

    ctx.skills.register({
      name: 'byterover-memory',
      description: '在需要跨会话保留结论时，用 byterover_query 检索、byterover_curate 归档，并先确认知识目录。',
      body: readFileSync(fileURLToPath(new URL('byterover-memory/SKILL.md', SKILL_DIR)), 'utf8'),
    })
  },
}

export default byteroverPlugin

export { INSTALL_GUIDANCE }

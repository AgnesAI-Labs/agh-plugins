// AGH 社区插件：managed-agents 运行时接入。
//
// 上游包 managed-agents（SandBase Harness）是一个本地优先、可自托管的 AI 代理
// 运行时，自带一个 stdio MCP 桥（src/mcp/server.ts），对外暴露六个会话级工具：
// list_agents / create_session / run_session / get_session / list_artifacts /
// stop_session。桥本身不含运行时，它把请求转发给使用者自己启动的运行时地址
// （环境变量 MANAGED_AGENTS_URL，可选 MANAGED_AGENTS_API_KEY）。
//
// 因此接入方式是 mcp_bridge：
//   - mcp.json 声明上游发布的桥镜像（需 Docker 与已启动的运行时）；
//   - 本文件只注册一个只读工具，检查本机是否具备启动该桥的前提条件，
//     并把地址缺失、Docker 缺失等失败翻译成可读的中文修复步骤。
// 服务端六个工具由 MCP 连接在使用者启用后提供；本插件不伪造任何服务端工具，
// 也不在运行时地址不可达时假装调用成功。

import path from 'node:path'
import { statSync } from 'node:fs'

const Kind = Symbol.for('TypeBox.Kind')
const TypeBoxOptional = Symbol.for('TypeBox.Optional')

const MCP_SERVER_NAME = 'managed-agents'
const RUNTIME_URL_ENV = 'MANAGED_AGENTS_URL'
const RUNTIME_KEY_ENV = 'MANAGED_AGENTS_API_KEY'
const DEFAULT_RUNTIME_URL = 'http://host.docker.internal:3000'

const statusParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    runtimeUrl: {
      [Kind]: 'String',
      [TypeBoxOptional]: 'Optional',
      type: 'string',
      description: '要检查的运行时地址；留空则读取环境变量 MANAGED_AGENTS_URL。',
    },
  },
  additionalProperties: false,
}

const readMeta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
}

function envValue(name) {
  const raw = process.env[name]
  return typeof raw === 'string' ? raw.trim() : ''
}

function parseUrl(value) {
  try {
    return new URL(value)
  } catch {
    return null
  }
}

function findExecutable(name) {
  const raw = process.env.PATH || ''
  for (const dir of raw.split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, name)
    try {
      const stat = statSync(candidate)
      if (stat.isFile()) return candidate
    } catch {
      // 目录不存在或不可读：继续找下一个 PATH 项。
    }
  }
  return null
}

function bridgeReport(args) {
  const configuredUrl = (args?.runtimeUrl || '').trim()
  const envUrl = envValue(RUNTIME_URL_ENV)
  const effectiveUrl = configuredUrl || envUrl
  const apiKey = envValue(RUNTIME_KEY_ENV)
  const lines = [`MCP 连接: ${MCP_SERVER_NAME}`, '桥镜像: ghcr.io/sandbaseai/sandbase-harness-mcp:0.3.8（stdio，由 docker run 启动）']

  if (!effectiveUrl) {
    lines.push(`${RUNTIME_URL_ENV}: 未设置`)
    lines.push(
      `结论: 桥不知道要连哪台运行时。先启动 managed-agents 运行时（默认 ${DEFAULT_RUNTIME_URL} 对应宿主 3000 端口），再把 ${RUNTIME_URL_ENV} 设成它对外可访问的地址。`,
    )
    lines.push(`示例: export ${RUNTIME_URL_ENV}=${DEFAULT_RUNTIME_URL}`)
  } else {
    const parsed = parseUrl(effectiveUrl)
    if (!parsed) {
      lines.push(`${RUNTIME_URL_ENV}: ${effectiveUrl}（不是合法的 http/https 地址）`)
      lines.push(`结论: 请把 ${RUNTIME_URL_ENV} 改成形如 http://host.docker.internal:3000 的绝对地址。`)
    } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      lines.push(`${RUNTIME_URL_ENV}: ${effectiveUrl}（协议 ${parsed.protocol} 不受支持）`)
      lines.push('结论: 桥只支持 http/https，请改成 http(s) 地址。')
    } else {
      lines.push(`${RUNTIME_URL_ENV}: 已设置（${parsed.origin}${parsed.pathname}）`)
      lines.push('地址格式: 通过')
      if (parsed.hostname === 'host.docker.internal') {
        lines.push('提示: 桥运行在容器内，host.docker.internal 需要 Linux 上的 --add-host=host.docker.internal:host-gateway；mcp.json 已带上该参数。')
      }
      lines.push('连通性: 未探测。本工具只读且不发起网络请求，运行时是否可达请在启用连接后由桥自身的报错确认。')
    }
  }

  lines.push(apiKey ? `${RUNTIME_KEY_ENV}: 已设置（值不显示）` : `${RUNTIME_KEY_ENV}: 未设置，仅在运行时要求鉴权时才需要`)
  const dockerPath = findExecutable('docker')
  lines.push(
    dockerPath
      ? `Docker: 已找到（${dockerPath}）`
      : 'Docker: PATH 中未找到 docker；桥镜像以容器方式运行，请先安装并启动 Docker。',
  )
  lines.push('启用后可用工具: list_agents, create_session, run_session, get_session, list_artifacts, stop_session。')
  return { content: [{ type: 'text', text: lines.join('\n') }] }
}

export const main = {
  name: 'managed-agents',
  inject: ['tools'],
  apply(ctx) {
    ctx.tools.register({
      name: 'managed_agents_bridge_status',
      description:
        '检查 managed-agents 的 MCP 桥启动前提：运行时地址（MANAGED_AGENTS_URL）格式、是否配置了 API Key、以及桥镜像的启动方式。只读，不发起网络请求、不打印密钥。',
      parameters: statusParameters,
      meta: readMeta,
      async execute(args) {
        try {
          return bridgeReport(args)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return {
            content: [{ type: 'text', text: `检查桥启动前提失败：${message}\n下一步：确认环境变量可读后重试。` }],
            isError: true,
          }
        }
      },
    })
  },
}

export default main

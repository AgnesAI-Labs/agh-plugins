// Agnes 社区插件：OpenPets 桌宠接入。
//
// 上游 npm 包 `@open-pets/mcp` 是 OpenPets 桌面应用的 MCP 服务端：
//   - 默认 stdio（`open-pets-mcp`，可选 `--pet <petId>`）；
//   - `--transport http [--port <port>]` 时改为在本机 127.0.0.1 上监听
//     `POST /mcp` 的 Streamable HTTP 端点，默认端口 7901，并要求
//     `Authorization: Bearer <token>`（令牌来自 OPENPETS_MCP_HTTP_TOKEN，
//     未设置时进程启动时随机生成并打印到 stderr）。
// 服务端自行通过 tools/list 注册 openpets_status / openpets_react /
// openpets_say；本插件不复制、不伪造这些工具，只做三件事：
//   1. mcp.json 原样声明上游 stdio 启动命令（npx -y @open-pets/mcp）；
//   2. 注册一个只读自检工具 `openpets_connection_status`，报告声明的连接、
//      Node/npx 就位情况、@open-pets/client 是否能解析、可选 bearer 变量是否
//      设置，并在缺失时给出可复制的修复步骤；不发起任何网络请求、不启动服务；
//   3. 附带 `openpets-companion-messaging` 技能，说明上游的互动约定。

import { accessSync, constants, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const Kind = Symbol.for('TypeBox.Kind')
const TypeBoxOptional = Symbol.for('TypeBox.Optional')

const here = path.dirname(fileURLToPath(import.meta.url))

const MCP_SERVER_NAME = 'openpets'
const FALLBACK_COMMAND = 'npx -y @open-pets/mcp'
const CLIENT_SPECIFIER = '@open-pets/client'
const HTTP_TOKEN_VARIABLE = 'OPENPETS_MCP_HTTP_TOKEN'
const DEFAULT_HTTP_ENDPOINT = 'http://127.0.0.1:7901/mcp'

const statusParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    includePaths: {
      [Kind]: 'Boolean',
      [TypeBoxOptional]: 'Optional',
      type: 'boolean',
      description: '为 true 时在结果中列出被检查的 PATH 目录，便于排查自定义安装位置。',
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

function isExecutableFile(target) {
  try {
    accessSync(target, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function findOnPath(command) {
  const rawPath = process.env.PATH || ''
  const directories = rawPath.split(path.delimiter).filter(Boolean)
  const extensions =
    process.platform === 'win32'
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
      : ['']
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = path.join(directory, command + extension)
      if (isExecutableFile(candidate)) return candidate
    }
  }
  return null
}

/** 读出 mcp.json 里声明的连接，作为诊断默认值；只读文件，不启动任何进程。 */
function declaredServers() {
  try {
    const parsed = JSON.parse(readFileSync(path.join(here, 'mcp.json'), 'utf8'))
    const servers = parsed?.mcpServers
    if (!servers || typeof servers !== 'object') return []
    return Object.entries(servers).map(([name, entry]) => {
      const record = entry && typeof entry === 'object' ? entry : {}
      const command = typeof record.command === 'string' ? record.command : ''
      const args = Array.isArray(record.args) ? record.args.filter((item) => typeof item === 'string') : []
      const url = typeof record.url === 'string' ? record.url : ''
      const type = typeof record.type === 'string' ? record.type : command ? 'stdio' : url ? 'http' : 'unknown'
      return { name, type, command, args, url }
    })
  } catch {
    return []
  }
}

/** 从给定目录尝试解析客户端依赖；只读，不执行任何上游代码。 */
function resolveClient(baseDir) {
  try {
    const req = createRequire(path.join(baseDir, '__agh_probe__.cjs'))
    return req.resolve(CLIENT_SPECIFIER)
  } catch {
    return null
  }
}

function describeDeclared(servers) {
  if (servers.length === 0) {
    return [`mcp.json 声明: 读取失败，回退到上游默认命令 ${FALLBACK_COMMAND}（stdio）。`]
  }
  const lines = []
  for (const server of servers) {
    if (server.type === 'http') {
      lines.push(`mcp.json 声明: 连接 ${server.name}（${server.type}）→ ${server.url || DEFAULT_HTTP_ENDPOINT}`)
    } else {
      const full = [server.command, ...server.args].filter(Boolean).join(' ')
      lines.push(`mcp.json 声明: 连接 ${server.name}（${server.type}）→ ${full || FALLBACK_COMMAND}`)
    }
  }
  return lines
}

function statusReport(args) {
  const servers = declaredServers()
  const node = findOnPath('node')
  const npx = findOnPath('npx')
  const clientFromPlugin = resolveClient(here)
  const clientFromCwd = resolveClient(process.cwd())
  const tokenSet = typeof process.env[HTTP_TOKEN_VARIABLE] === 'string' && process.env[HTTP_TOKEN_VARIABLE].trim() !== ''
  const tokenValid = tokenSet && /^[A-Za-z0-9._~-]{32,128}$/.test(process.env[HTTP_TOKEN_VARIABLE].trim())
  const petArgs = servers.flatMap((server) => server.args.filter((item) => item === '--pet' || item.startsWith('--pet=')))

  const lines = ['OpenPets 桌宠连接自检（MCP 服务端: @open-pets/mcp）']
  lines.push(...describeDeclared(servers))
  lines.push(`Node 运行时: ${process.version}（进程内可见）`)
  lines.push(`PATH 中的 node: ${node || '未找到'}`)
  lines.push(`PATH 中的 npx: ${npx || '未找到'}`)
  lines.push(
    `本机 ${CLIENT_SPECIFIER} 解析结果: ${
      clientFromPlugin || clientFromCwd || '插件目录与当前工作目录都未解析到（npx -y 会在首次连接时联网安装依赖）'
    }`,
  )
  lines.push(
    `可选 bearer 环境变量 ${HTTP_TOKEN_VARIABLE}: ${
      tokenSet ? (tokenValid ? '已设置，格式符合上游 32–128 位 URL 安全字符约束' : '已设置，但长度或字符不符合上游约束，HTTP 模式会直接报错退出') : '未设置（HTTP 模式改用启动时随机生成、稍后失效的令牌）'
    }`,
  )
  lines.push(
    petArgs.length > 0
      ? `目标桌宠: 声明命令里带了 ${petArgs.join(' ')}，stdio 模式只作用于已安装的该桌宠。`
      : '目标桌宠: 声明命令未带 --pet，stdio 模式目标是桌面应用的默认桌宠；如需指定，在 mcp.json 的 args 末尾追加 --pet <petId>（id 形如 ^[a-z0-9][a-z0-9_-]{0,63}$，且不能是 builtin）。',
  )

  if (npx && node) {
    lines.push('结论: 声明命令所需的 node 与 npx 已就位；连接启用后由服务端通过 tools/list 注册 openpets_status、openpets_react、openpets_say。')
  } else {
    lines.push('结论: 当前无法按声明的命令启动该 MCP 服务，修复步骤：')
    lines.push('  1. 安装 Node.js 20 或更高版本（自带 npx），确认 node -v 与 npx --version 可执行。')
    lines.push('  2. 或在 AGH 的连接设置里把 command 改为本机已安装的 open-pets-mcp 可执行文件绝对路径，args 留空。')
    lines.push('  3. 保存后重新做连接测试，再手动启用。')
  }

  lines.push(
    `HTTP 模式（可选）: 先在本机运行 open-pets-mcp --transport http --port 7901，再把连接改成 ${DEFAULT_HTTP_ENDPOINT} 并带上 Authorization: Bearer <令牌>。HTTP 模式共享默认桌宠，不接受 --pet。`,
  )
  lines.push('说明: OpenPets 桌面应用必须在本机运行；本插件只做声明与自检，不复制服务端工具，也不发起任何网络请求。')

  if (args?.includePaths) {
    const directories = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
    lines.push(`PATH 目录（${directories.length} 个）:`)
    for (const directory of directories) lines.push(`- ${directory}`)
  }

  return { content: [{ type: 'text', text: lines.join('\n') }] }
}

export const main = {
  name: 'openpets-mcp',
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
        name: 'openpets-companion-messaging',
        description:
          'OpenPets 桌宠互动约定：先查状态再操作、发言单行且不超过 140 字符、reaction 只能取服务端声明的枚举、绝不发送代码/日志/密钥/URL/路径，并说明租约、HTTP 共享默认桌宠与不可用时的处置。',
        body,
      })
    }

    ctx.tools.register({
      name: 'openpets_connection_status',
      description:
        '检查 OpenPets MCP 连接是否可用：报告 mcp.json 声明的启动命令或 HTTP 端点、本机 Node 与 npx 是否在 PATH、@open-pets/client 能否解析、可选 bearer 变量是否设置，并在缺失时给出可复制的修复步骤。只读，不发起网络请求，不启动服务。',
      parameters: statusParameters,
      meta: readMeta,
      async execute(args) {
        try {
          return statusReport(args ?? {})
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return {
            content: [
              {
                type: 'text',
                text: `读取 OpenPets 接入配置失败：${message}\n下一步：确认插件包内的 mcp.json 可读、PATH 可读后重试。`,
              },
            ],
            isError: true,
          }
        }
      },
    })
  },
}

export default main

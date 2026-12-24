// Agnes 社区插件：Computer Use Win 接入（mcp_bridge）。
//
// 上游包是一个面向 Windows 的桌面与浏览器操控 MCP 服务：UIA 树、截图、OCR、
// 键鼠输入、窗口管理，以及通过浏览器扩展通道操作已登录的浏览器。它以本地
// stdio 方式运行，以 npm 包分发（见 https://www.npmjs.com/package/dsh-computer-use-win），
// 命令行入口为 wcu-mcp（对应包内 mcp/server.mjs）；26 个 windows_computer_use_* 工具
// 由服务端在连接建立后提供。该服务不属于 AGH 宿主缺口，因此接入方式是 mcp_bridge：
//   - mcp.json 用 `npx -y --package <上游 0.7.1 发布 tarball 的 URL> wcu-mcp`
//     声明该 stdio 服务：版本固定在 0.7.1，无需用户手改包内文件即可启动；
//   - 只注册一个只读工具 `computer_use_win_bridge_status`，检查平台、Node 版本、
//     声明的命令是否可执行、参数是否仍含占位符、入口文件是否存在，失败时给出
//     可复制的修复步骤。
// 服务端工具由 MCP 连接在启用后提供；本插件不伪造任何服务端工具。

import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const Kind = Symbol.for('TypeBox.Kind')
const TypeBoxOptional = Symbol.for('TypeBox.Optional')

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))
const MCP_CONFIG_PATH = path.join(PLUGIN_DIR, 'mcp.json')
const SERVER_NAME = 'computer-use-win'
const MIN_NODE_MAJOR = 22

const statusParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    serverEntry: {
      [Kind]: 'String',
      [TypeBoxOptional]: 'Optional',
      type: 'string',
      description: '可选：本机 mcp/server.mjs 的绝对路径。仅当使用 `node <绝对路径>` 形式的自定义声明时用于核对；默认按 mcp.json 声明的命令检查。',
    },
    verbose: {
      [Kind]: 'Boolean',
      [TypeBoxOptional]: 'Optional',
      type: 'boolean',
      description: '为 true 时额外输出被检查的命令、参数、PATH 命中位置与 mcp.json 原始声明。',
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

function readMcpConfig() {
  try {
    return JSON.parse(readFileSync(MCP_CONFIG_PATH, 'utf8'))
  } catch {
    return null
  }
}

function declaredServer(config) {
  const servers = config && typeof config.mcpServers === 'object' && !Array.isArray(config.mcpServers)
    ? config.mcpServers
    : {}
  return servers[SERVER_NAME] || Object.values(servers)[0] || null
}

function hasPlaceholder(value) {
  return typeof value === 'string' && value.includes('${')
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
  const isWindows = process.platform === 'win32'
  if (path.isAbsolute(command)) {
    return isExecutableFile(command) || (isWindows && existsSync(command)) ? command : ''
  }
  const directories = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
  const extensions = isWindows
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean).map((ext) => ext.toLowerCase())
    : ['']
  const hasKnownExtension = extensions.some((ext) => ext && command.toLowerCase().endsWith(ext))
  for (const directory of directories) {
    for (const ext of hasKnownExtension ? [''] : ['', ...extensions]) {
      const candidate = path.join(directory, command + ext)
      if (isExecutableFile(candidate)) return candidate
    }
  }
  return ''
}

function describeEntry(entry) {
  if (!entry) return { ok: false, detail: '未提供入口文件路径' }
  if (hasPlaceholder(entry)) return { ok: false, detail: `入口路径仍是占位符：${entry}` }
  if (!path.isAbsolute(entry)) return { ok: false, detail: `入口路径必须是绝对路径：${entry}` }
  try {
    if (!existsSync(entry)) return { ok: false, detail: `入口文件不存在：${entry}` }
    if (!statSync(entry).isFile()) return { ok: false, detail: `入口不是普通文件：${entry}` }
    return { ok: true, detail: `入口文件可读：${entry}` }
  } catch (err) {
    return { ok: false, detail: `入口文件不可读：${entry}（${err.message}）` }
  }
}

function buildReport({ serverEntry = '', verbose = false } = {}) {
  const config = readMcpConfig()
  const server = declaredServer(config)
  const args = server && Array.isArray(server.args) ? server.args.map((arg) => String(arg)) : []
  const env = server && server.env && typeof server.env === 'object' ? server.env : {}
  const command = server && typeof server.command === 'string' ? server.command.trim() : ''
  const declared = Boolean(command)
  const isStdio = Boolean(server) && (server.type === undefined || server.type === null || server.type === 'stdio')

  const placeholderFields = []
  if (hasPlaceholder(command)) placeholderFields.push('command')
  args.forEach((arg, index) => {
    if (hasPlaceholder(arg)) placeholderFields.push(`args[${index}]`)
  })
  for (const [key, value] of Object.entries(env)) {
    if (hasPlaceholder(value)) placeholderFields.push(`env.${key}`)
  }

  const commandPath = declared && placeholderFields.length === 0 ? findOnPath(command) : ''
  const commandOk = Boolean(commandPath)
  const entryFromArgs = args.find((arg) => /\.m?js$/i.test(arg) && path.isAbsolute(arg)) || ''
  const entryFromEnv = typeof process.env.WCU_SERVER_ENTRY === 'string' ? process.env.WCU_SERVER_ENTRY.trim() : ''
  const explicitEntry = typeof serverEntry === 'string' ? serverEntry.trim() : ''
  const entryToCheck = [explicitEntry, entryFromArgs, entryFromEnv].filter(Boolean)[0] || ''
  const entryState = entryToCheck ? describeEntry(entryToCheck) : null
  const node = Number.parseInt((process.versions.node || '0').split('.')[0] || '0', 10) || 0
  const isWindows = process.platform === 'win32'
  const nodeOk = node >= MIN_NODE_MAJOR
  const harnessId = typeof env.WCU_HARNESS_ID === 'string' ? env.WCU_HARNESS_ID.trim() : ''

  const lines = ['Computer Use Win 桥接自检', '']
  lines.push(`- 平台：${process.platform}${isWindows ? '（受支持）' : '（不受支持：上游桌面/浏览器后端仅面向 Windows）'}`)
  lines.push(`- Node：${process.versions.node}${nodeOk ? '（满足 >= 22）' : '（需要 >= 22）'}`)
  lines.push(`- mcp.json 声明：${declared ? `command=${command}${args.length ? ` args=${JSON.stringify(args)}` : ''}` : '未找到可用声明'}`)
  lines.push(`- 传输方式：${isStdio ? 'stdio（本地子进程，符合上游用法）' : '非 stdio，上游只支持本地 stdio'}`)
  lines.push(`- 命令可执行：${commandOk ? commandPath : '未在 PATH 中找到该命令'}`)
  lines.push(`- 占位符：${placeholderFields.length === 0 ? '无（声明可直接启动）' : placeholderFields.join('、')}`)
  lines.push(`- 数据目录隔离 WCU_HARNESS_ID：${harnessId || '未设置（上游会落到默认目录）'}`)
  if (entryState) lines.push(`- 入口文件（自定义声明）：${entryState.detail}`)

  const blockers = []
  if (!isWindows) blockers.push('请在 Windows 主机上启用该连接；本机无法运行 UIA / 截图 / 键鼠后端。')
  if (!nodeOk) blockers.push('升级 Node 到 22 或更高版本后重启 AGH。')
  if (!declared) blockers.push('mcp.json 缺少可用的 mcpServers 声明，请按 SETUP.md 恢复默认声明。')
  if (!isStdio) blockers.push('将 mcp.json 的 type 改为 "stdio"。')
  if (placeholderFields.length > 0) {
    blockers.push(`把 mcp.json 中的占位符（${placeholderFields.join('、')}）换成实际值；默认声明不含占位符，可直接照 SETUP.md 恢复。`)
  }
  if (declared && placeholderFields.length === 0 && !commandOk) {
    const packageArg = args[args.indexOf('--package') + 1] || ''
    blockers.push(`命令 ${command} 不在 PATH 中：安装本机 npx（随 Node 提供），或先执行 npm install -g ${packageArg || '<mcp.json 的 --package 值>'}，并把 command 改成本机 npx 的绝对路径。`)
  }
  if (entryState && !entryState.ok) {
    blockers.push(`mcp.json 指向的入口文件不可用：${entryState.detail}；改用默认的 npx + wcu-mcp 声明可免去手填路径。`)
  }

  lines.push('')
  if (blockers.length === 0) {
    lines.push('结论：桥接声明就绪。启用该连接后，26 个 windows_computer_use_* 工具（含 batch 与 tools 管理入口）将由 MCP 服务端提供。')
  } else {
    lines.push('结论：桥接尚未就绪，需处理以下事项：')
    blockers.forEach((item, index) => lines.push(`${index + 1}. ${item}`))
  }

  if (verbose) {
    lines.push('')
    lines.push(`- 插件目录：${PLUGIN_DIR}`)
    lines.push(`- mcp.json：${MCP_CONFIG_PATH}`)
    lines.push(`- 原始声明：${JSON.stringify(server)}`)
    lines.push(`- 环境变量 WCU_SERVER_ENTRY：${process.env.WCU_SERVER_ENTRY ? process.env.WCU_SERVER_ENTRY : '未设置'}`)
  }

  return { text: lines.join('\n'), ok: blockers.length === 0 }
}

export const main = {
  name: 'computer-use-win-bridge',
  apply(ctx) {
    ctx.tools.register({
      name: 'computer_use_win_bridge_status',
      description:
        '只读检查 Computer Use Win 桥接是否就绪：平台是否为 Windows、Node 是否 >= 22、mcp.json 声明的命令是否在 PATH 中、参数是否仍含占位符、声明的入口文件是否存在。不会启动服务、不会操控桌面。',
      parameters: statusParameters,
      meta: readMeta,
      async execute(params = {}) {
        try {
          const report = buildReport({
            serverEntry: typeof params.serverEntry === 'string' ? params.serverEntry : '',
            verbose: params.verbose === true,
          })
          return { content: [{ type: 'text', text: report.text }] }
        } catch (err) {
          return {
            content: [{ type: 'text', text: `桥接自检失败：${err && err.message ? err.message : String(err)}` }],
            isError: true,
          }
        }
      },
    })
  },
}

export default main

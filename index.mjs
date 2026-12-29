// Agnes 社区插件：Next AI Draw.io 绘图接入。
//
// 上游 npm 包 `@next-ai-drawio/mcp-server` 是一个独立的 stdio MCP 服务：
// `dist/index.js` 用 stdio 与客户端说话，另在本机 127.0.0.1 上起一个 HTTP
// 预览页（默认端口 6002，被占用时顺延到 6020），把 draw.io 画布给用户实时看。
// 因此这里的接入方式是 mcp_bridge：
//   - mcp.json 原样声明上游 README 与 server.json 记录的 stdio 启动命令
//     `npx -y @next-ai-drawio/mcp-server@0.4.17`，工具面（start_session、
//     create_new_diagram、edit_diagram、get_diagram、export_diagram、
//     restore_version 等 16 个）由服务端在连接启用后按 tools/list 自己注册；
//   - 只注册一个只读工具 `drawio_connection_status`，报告声明的启动命令、
//     Node/npx 是否就位、上游包能否从当前工作目录解析、DRAWIO_* 环境变量
//     档位、无图形界面时的预览链接用法，并在缺失时给出可复制的修复步骤；
//   - 附带 `drawio-diagram-workflow` 技能，把上游 README 的“先开 session、
//     按 id 改图、导出什么格式、怎么撤销”的约定交给模型。
//
// 本插件不复制、不伪造服务端工具，也不主动发起任何网络请求。

import { accessSync, constants, existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const Kind = Symbol.for('TypeBox.Kind')
const TypeBoxOptional = Symbol.for('TypeBox.Optional')

const here = path.dirname(fileURLToPath(import.meta.url))

const MCP_SERVER_NAME = 'drawio'
const UPSTREAM_PACKAGE = '@next-ai-drawio/mcp-server'
const FALLBACK_COMMAND = 'npx -y @next-ai-drawio/mcp-server@0.4.17'
const DEFAULT_PORT = 6002
const MAX_PORT = 6020

/** 上游 INDEX 里注册的服务端工具名（来自 src/index.ts 的 registerTool 调用）。 */
const UPSTREAM_TOOLS = [
  'start_session',
  'create_new_diagram',
  'edit_diagram',
  'get_diagram',
  'get_selection',
  'screenshot_diagram',
  'load_diagram',
  'export_diagram',
  'restore_version',
  'list_saved_diagrams',
  'get_drawing_guide',
  'get_shape_library',
  'list_pages',
  'add_page',
  'rename_page',
  'delete_page',
]

const statusParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    include_paths: {
      [Kind]: 'Boolean',
      [TypeBoxOptional]: 'Optional',
      type: 'boolean',
      description: '为 true 时列出被检查的 PATH 目录，便于排查自定义安装位置。',
    },
    include_saved: {
      [Kind]: 'Boolean',
      [TypeBoxOptional]: 'Optional',
      type: 'boolean',
      description: '为 true 时列出已保存图档目录（DRAWIO_DATA_DIR）里的 .drawio 文件，最多 20 个。',
    },
  },
  additionalProperties: false,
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

/** 读出 mcp.json 里声明的 stdio 启动命令，作为诊断默认值。 */
function declaredServer() {
  try {
    const parsed = JSON.parse(readFileSync(path.join(here, 'mcp.json'), 'utf8'))
    const entry = parsed?.mcpServers?.[MCP_SERVER_NAME]
    if (!entry || typeof entry !== 'object') return null
    const command = typeof entry.command === 'string' ? entry.command : ''
    const args = Array.isArray(entry.args) ? entry.args.filter((a) => typeof a === 'string') : []
    return { command, args }
  } catch {
    return null
  }
}

/** 从给定目录尝试解析上游包入口；只读，不执行任何代码。 */
function resolveUpstream(baseDir) {
  try {
    const req = createRequire(path.join(baseDir, '__agh_probe__.cjs'))
    const manifestPath = req.resolve(`${UPSTREAM_PACKAGE}/package.json`)
    let version = ''
    try {
      version = JSON.parse(readFileSync(manifestPath, 'utf8')).version || ''
    } catch {
      version = ''
    }
    return { manifestPath, version }
  } catch {
    return null
  }
}

function dataDirInfo() {
  const raw = (process.env.DRAWIO_DATA_DIR || '').trim()
  if (raw.toLowerCase() === 'off') {
    return { path: null, note: 'DRAWIO_DATA_DIR=off：自动保存已关闭，list_saved_diagrams 为空。' }
  }
  const dir = raw === '' ? path.join(os.homedir(), '.next-ai-drawio') : path.resolve(raw)
  const exists = existsSync(dir)
  return {
    path: dir,
    exists,
    note:
      raw === ''
        ? `未设置 DRAWIO_DATA_DIR，按上游默认值使用 ${dir}（每个会话一个 <session-id>.drawio，保留最近 20 个版本）。`
        : `DRAWIO_DATA_DIR=${raw}，解析为 ${dir}${exists ? '（已存在）' : '（尚未创建，首次保存时才建立）'}。`,
  }
}

function listSaved(dir) {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.drawio'))
      .sort()
      .slice(0, 20)
  } catch {
    return []
  }
}

function envLine(label, rawValue, fallbackNote) {
  const value = typeof rawValue === 'string' ? rawValue.trim() : ''
  return value === '' ? `${label}: 未设置（${fallbackNote}）` : `${label}: ${value}`
}

function describeEnvironment() {
  const port = (process.env.PORT || '').trim()
  const lines = []
  lines.push(
    port === ''
      ? `PORT: 未设置（默认 ${DEFAULT_PORT}；被占用时顺延到 ${MAX_PORT}）`
      : `PORT: ${port}（上游只接受纯数字端口；被占用时仍会顺延到 ${MAX_PORT}）`,
  )
  lines.push(
    envLine('DRAWIO_BASE_URL', process.env.DRAWIO_BASE_URL, '内置离线 draw.io 编辑器'),
  )
  lines.push(
    envLine('BROWSER', process.env.BROWSER, '由服务按平台自行打开浏览器；设为 none 时只返回预览 URL'),
  )
  lines.push(
    envLine('DRAWIO_AUTO_SCREENSHOT', process.env.DRAWIO_AUTO_SCREENSHOT, '不自动截图；每个 create/edit 结果不带 PNG'),
  )
  lines.push(
    envLine('DRAWIO_ALLOW_EMBED', process.env.DRAWIO_ALLOW_EMBED, '只有 localhost / 127.0.0.1 页面可以内嵌预览'),
  )
  lines.push(
    envLine('DRAWIO_PREVIEW_URL', process.env.DRAWIO_PREVIEW_URL, '预览 URL 用 127.0.0.1 直连地址'),
  )
  lines.push(
    envLine('DRAWIO_PREVIEW_UI', process.env.DRAWIO_PREVIEW_UI, 'shell 预览页（带变更描边、Ctrl+Z 与 get_selection）'),
  )
  lines.push(envLine('DRAWIO_LANG', process.env.DRAWIO_LANG, '编辑器跟随 draw.io 自己的语言设置'))
  lines.push(envLine('DRAWIO_UI', process.env.DRAWIO_UI, '编辑器跟随 draw.io 自己的主题设置'))
  lines.push(envLine('DRAWIO_DARK', process.env.DRAWIO_DARK, 'auto：跟随系统明暗'))
  lines.push(envLine('DEBUG', process.env.DEBUG, '不输出调试日志'))
  return lines
}

function describeHeadless() {
  const browser = (process.env.BROWSER || '').trim().toLowerCase()
  if (browser === 'none') {
    return '浏览器: BROWSER=none，服务不会自己开标签页；start_session 仍返回预览 URL，请把它交给用户打开。'
  }
  const hasDisplay =
    Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY) || Boolean(process.env.WSL_DISTRO_NAME)
  if (process.platform === 'linux' && !hasDisplay) {
    return '浏览器: 当前是 linux 且没有 DISPLAY / WAYLAND_DISPLAY / WSL_DISTRO_NAME，服务判定无图形界面，不会声明打开了标签页；把 start_session 返回的 URL 交给用户。'
  }
  return '浏览器: 有图形界面，start_session 会按平台打开默认浏览器。'
}

function statusReport(args) {
  const declared = declaredServer()
  const declaredCommand = declared
    ? [declared.command, ...declared.args].filter(Boolean).join(' ')
    : FALLBACK_COMMAND

  const node = findOnPath('node')
  const npx = findOnPath('npx')
  const fromCwd = resolveUpstream(process.cwd())
  const fromPlugin = resolveUpstream(here)
  const resolved = fromCwd || fromPlugin

  const lines = [`Next AI Draw.io 连接（MCP 服务: ${MCP_SERVER_NAME}，stdio）`]
  lines.push(`mcp.json 声明的启动命令: ${declaredCommand || FALLBACK_COMMAND}`)
  lines.push(`Node 运行时: ${process.version}（进程内可见）`)
  lines.push(`PATH 中的 node: ${node || '未找到'}`)
  lines.push(`PATH 中的 npx: ${npx || '未找到'}`)
  lines.push(
    resolved
      ? `本机 ${UPSTREAM_PACKAGE} 解析结果: ${resolved.manifestPath}${resolved.version ? `（版本 ${resolved.version}）` : ''}`
      : `本机 ${UPSTREAM_PACKAGE} 解析结果: 当前工作目录与插件目录下都未解析到（npx -y 会在首次连接时联网下载并安装该版本）`,
  )
  if (resolved && resolved.version && resolved.version !== '0.4.17') {
    lines.push(`版本提示: mcp.json 固定 0.4.17，但本机解析到 ${resolved.version}；如要跟随本机版本，在 AGH 的 Connections（MCP）里改 drawio 连接的 args。`)
  }

  lines.push('')
  lines.push('环境变量档位:')
  for (const line of describeEnvironment()) lines.push(`- ${line}`)

  const dataDir = dataDirInfo()
  lines.push(`- 已保存图档目录: ${dataDir.note}`)

  lines.push('')
  lines.push(describeHeadless())
  lines.push(
    `端口: 预览服务只监听 127.0.0.1，起始 ${DEFAULT_PORT}，最多到 ${MAX_PORT}；起服务前先确认该端口空闲。`,
  )

  lines.push('')
  lines.push(`服务端工具面（连接启用后由 tools/list 决定，共 ${UPSTREAM_TOOLS.length} 个）:`)
  lines.push(`- ${UPSTREAM_TOOLS.join(', ')}`)

  if (npx && node) {
    lines.push('')
    lines.push('结论: 启动命令所需的 node / npx 已就位；连接启用后由服务端通过 tools/list 注册工具。')
  } else {
    lines.push('')
    lines.push('结论: 当前无法按声明的命令启动该 MCP 服务，因为 PATH 中没有 node 或 npx。修复步骤：')
    lines.push('  1. 安装 Node.js 18 或更高版本（自带 npx），并确认 `node --version` 与 `npx --version` 可执行。')
    lines.push(
      '  2. 或在本机全局安装：`npm i -g @next-ai-drawio/mcp-server@0.4.17`，然后在 AGH 的 Connections（MCP）里把 drawio 连接的 command/args 改成该包自己的入口（`next-ai-drawio-mcp`）。',
    )
    lines.push('  3. 保存后重新做连接测试，再手动启用；启用后先调用 start_session。')
  }

  lines.push('')
  lines.push(
    `说明: 上游包的 bin 是 next-ai-drawio-mcp（dist/index.js），transport 为 stdio，不需要 URL 与 API Key；本插件不复制、不伪造任何绘图工具。`,
  )

  if (args?.include_paths) {
    const directories = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
    lines.push('')
    lines.push(`PATH 目录（${directories.length} 个）:`)
    for (const directory of directories) lines.push(`- ${directory}`)
  }

  if (args?.include_saved) {
    lines.push('')
    if (!dataDir.path) {
      lines.push('已保存图档: 自动保存已关闭，没有可列出的文件。')
    } else {
      const saved = listSaved(dataDir.path)
      if (saved.length === 0) {
        lines.push(`已保存图档: ${dataDir.path} 下没有 .drawio 文件（或目录尚未创建）。`)
      } else {
        lines.push(`已保存图档（${dataDir.path}，最多 20 个）:`)
        for (const name of saved) lines.push(`- ${name}`)
      }
    }
  }

  return { content: [{ type: 'text', text: lines.join('\n') }] }
}

export const main = {
  name: 'next-ai-drawio-mcp',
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
        name: 'drawio-diagram-workflow',
        description:
          'Next AI Draw.io 绘图工作流：先 start_session 拿到预览链接与绘图指南，按 mxCell XML 与 id 改图，导出前选对格式，撤销用 restore_version，无图形界面时把预览链接交给用户。',
        body,
      })
    }

    ctx.tools.register({
      name: 'drawio_connection_status',
      description:
        '检查本机是否能按 mcp.json 启动 Next AI Draw.io 的 stdio MCP 服务：报告声明的启动命令、PATH 中的 node/npx、上游包可否从当前工作目录解析、DRAWIO_* 环境变量档位、预览端口与已保存图档目录，并在缺失时给出可复制的修复步骤。只读，不发起网络请求，不启动服务。',
      parameters: statusParameters,
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      async execute(args) {
        try {
          return statusReport(args || {})
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return {
            content: [
              {
                type: 'text',
                text: `读取 Next AI Draw.io 接入配置失败：${message}\n下一步：确认插件包内的 mcp.json 可读、PATH 可读后重试。`,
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

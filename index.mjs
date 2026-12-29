// Agnes 社区插件：Next AI Draw.io 画布接入。
//
// 上游包是一个宿主插件，它做三件事：
//   1. 用宿主补丁把 @next-ai-drawio/mcp-server 以 stdio 方式挂成 drawio MCP 服务，
//      于是模型拿到 mcp__drawio__start_session / edit_diagram / screenshot_diagram 等工具；
//   2. 用会话投影（session projection）从 start_session 的返回文本里解析本地预览地址，
//      记进会话状态；
//   3. 用客户端槽位在右侧边栏开一个 iframe 标签页，把该预览地址嵌进来。
//
// 本插件走 mcp_bridge 接入方式：
//   - mcp.json 把同一个 stdio MCP 服务声明为 AGH 的 drawio 连接；该服务无凭据、由 npx
//     在首次使用时下载，由使用者在 AGH 的 MCP 管理里确认、信任并启用；
//   - 注册一个只读工具 `drawio_canvas_status`，报告连接声明、预览地址形态、启用步骤与
//     常见故障修复，同时说明边栏画布标签页属于宿主客户端界面、AGH 侧改为在浏览器里打开
//     同一预览地址；
//   - 附带 `drawio-live-canvas` 技能，把上游 README 里的绘图顺序（先 start_session、
//     再 get_diagram、最后 edit_diagram）与预览/截图前提交给模型。
//
// MCP 服务自己提供的那批画布工具由连接启用后由宿主注册，本插件不复制、不伪造。

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const Kind = Symbol.for('TypeBox.Kind')
const TypeBoxOptional = Symbol.for('TypeBox.Optional')

// 会话画布投影：从 start_session 的返回文本里解析本地预览地址，按会话折叠成画布状态。
// 逐条逻辑移植自上游 index.js 的 session projection（fold over tool/call、tool/result、
// tool/ptc-dispatch、turn/end），保持同样的校验强度：只有回环地址、且查询参数 mcp=
// 上的会话名与 Session ID 一致时才算有效预览。

const START_TOOL = 'mcp__drawio__start_session'
const SESSION_ID = 'mcp-[a-z0-9-]{1,64}'
const LOCAL_PREVIEW = new RegExp(
  `^http://(?:localhost|127\\.0\\.0\\.1|\\[::1\\]):[1-9]\\d{0,4}(?:/shell/|/)?\\?mcp=(${SESSION_ID})$`,
)
const ACTIVE_HEADER = new RegExp(
  `^Session (${SESSION_ID}) is already active:[^\\r\\n]*\\r?\\n\\r?\\nBrowser URL: (\\S+)`,
)
const NEW_HEADER = new RegExp(
  `^(?:Session started successfully!|No saved diagram for ${SESSION_ID}; starting blank\\.)\\r?\\n\\r?\\nSession ID: (${SESSION_ID})\\r?\\nBrowser URL: (\\S+)`,
)
const RESUMED_HEADER = new RegExp(`^Resumed session (${SESSION_ID})\\.`)
const RESUMED_DETAILS = new RegExp(
  `\\r?\\nCall get_diagram before edit_diagram\\.\\r?\\n\\r?\\nSession ID: (${SESSION_ID})\\r?\\nBrowser URL: (\\S+)`,
)

function isSequence(value) {
  return Number.isSafeInteger(value) && value >= 0
}

function isLocalPreview(value) {
  if (typeof value !== 'string' || !LOCAL_PREVIEW.test(value)) return false
  try {
    new URL(value)
    return true
  } catch {
    return false
  }
}

/** 画布视图：seq 用于让前端在每次 start_session 后重新加载 iframe。 */
function previewUrl(content) {
  if (!Array.isArray(content)) return null
  for (const block of content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    const header = block.text.slice(0, 16_384)
    const match = ACTIVE_HEADER.exec(header) ?? NEW_HEADER.exec(header)
    if (match) {
      const [, id, url] = match
      if (isLocalPreview(url) && LOCAL_PREVIEW.exec(url)?.[1] === id) return url
      continue
    }
    const resumedId = RESUMED_HEADER.exec(header)?.[1]
    if (!resumedId) continue
    // 老版本恢复响应会在真正地址之前列出图名，图名里可能藏着假响应头，
    // 因此出现多个 Browser URL 行时判为歧义并拒绝。
    const urls = /^Browser URL: /gm
    if (!urls.test(block.text) || urls.test(block.text)) continue
    const resumed = RESUMED_DETAILS.exec(block.text)
    if (resumed?.[1] !== resumedId) continue
    const url = resumed[2]
    if (isLocalPreview(url) && LOCAL_PREVIEW.exec(url)?.[1] === resumedId) return url
  }
  return null
}

function acceptPreview(state, event, content) {
  const url = previewUrl(content)
  return url === null
    ? state
    : { ...state, canvas: { url, seq: event.seq, reveal: true } }
}

/** 状态只含 JSON 数据，直接作为 projection 的 stateSchema 校验对象。 */
const stateSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['firstOwnSeq', 'pending', 'canvas'],
  properties: {
    firstOwnSeq: { type: 'integer', minimum: 0 },
    pending: { type: 'array', maxItems: 256, items: { type: 'string', maxLength: 200 } },
    canvas: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          required: ['url', 'seq', 'reveal'],
          properties: {
            url: { type: 'string', maxLength: 2048 },
            seq: { type: 'integer', minimum: 0 },
            reveal: { type: 'boolean' },
          },
        },
      ],
    },
  },
}

function initCanvas(header) {
  const inherited = Number.isSafeInteger(header?.inheritedEventCount) ? header.inheritedEventCount : 0
  return { firstOwnSeq: inherited, pending: [], canvas: null }
}

function foldCanvas(state, event) {
  // 分叉会话继承的转写可能指向原会话的画布，只处理本会话自己的事件。
  if (!isSequence(event?.seq) || event.seq < state.firstOwnSeq) return state
  const data = event.data ?? {}
  switch (event.type) {
    case 'tool/call':
      return data.name === START_TOOL
        ? { ...state, pending: [...state.pending, String(data.callId)].slice(-256) }
        : state
    case 'tool/result': {
      const message = data.message ?? {}
      if (!state.pending.includes(String(message.toolCallId))) return state
      const next = {
        ...state,
        pending: state.pending.filter((id) => id !== String(message.toolCallId)),
      }
      return message.isError || data.error ? next : acceptPreview(next, event, message.content)
    }
    case 'tool/ptc-dispatch':
      return data.name === START_TOOL && !data.isError && !data.error
        ? acceptPreview(state, event, data.content)
        : state
    case 'turn/end':
      if (!state.pending.length && !state.canvas?.reveal) return state
      return {
        ...state,
        pending: [],
        canvas: state.canvas && { ...state.canvas, reveal: false },
      }
    default:
      return state
  }
}

/** 前端拿到的就是这块：null 表示本会话还没有画布。 */
function viewCanvas(state) {
  return state?.canvas ?? null
}

const here = path.dirname(fileURLToPath(import.meta.url))

/** 上游补丁里固定的服务名，决定工具前缀 mcp__<serverName>__<tool>。 */
const SERVER_NAME = 'drawio'
const SERVER_PACKAGE = '@next-ai-drawio/mcp-server@latest'
const UPSTREAM_TOOLS = [
  'start_session',
  'create_new_diagram',
  'edit_diagram',
  'get_diagram',
  'screenshot_diagram',
  'export_diagram',
  'restore_version',
]

const statusParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    includeCommands: {
      [Kind]: 'Boolean',
      [TypeBoxOptional]: 'Optional',
      type: 'boolean',
      description: '为 true 时在结果中给出可复制的连接注册与启用命令。',
    },
  },
  additionalProperties: false,
}

const projectionStatus = { ok: false, reason: 'not registered' }

const statusMeta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
}

function readDeclaration() {
  try {
    const raw = readFileSync(path.join(here, 'mcp.json'), 'utf8')
    const parsed = JSON.parse(raw)
    const servers = parsed?.mcpServers
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
      return { ok: false, reason: 'mcp.json 缺少 mcpServers 对象', entry: null, name: '' }
    }
    const names = Object.keys(servers)
    const name = names.includes(SERVER_NAME) ? SERVER_NAME : names[0] || ''
    if (name === '') return { ok: false, reason: 'mcp.json 里没有任何 MCP 服务条目', entry: null, name: '' }
    const entry = servers[name]
    if (!entry || typeof entry !== 'object') {
      return { ok: false, reason: `mcp.json 里 ${name} 条目不是对象`, entry: null, name }
    }
    return { ok: true, reason: '', entry, name }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: `读取 mcp.json 失败：${message}`, entry: null, name: '' }
  }
}

/** 只描述声明本身，不启动进程、不发网络请求。 */
function describeEntry(entry) {
  if (!entry) return { transport: '未声明', command: '' }
  const transport = typeof entry.type === 'string' ? entry.type : typeof entry.url === 'string' ? 'http' : 'stdio'
  const command = typeof entry.command === 'string' ? entry.command : ''
  const args = Array.isArray(entry.args) ? entry.args.filter((a) => typeof a === 'string') : []
  const env = entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env) ? entry.env : {}
  return {
    transport,
    command: [command, ...args].filter((part) => part !== '').join(' '),
    env: Object.keys(env).sort(),
  }
}

function statusReport(args) {
  const decl = readDeclaration()
  const info = describeEntry(decl.entry)
  const lines = []

  lines.push(`drawio MCP 连接（服务名 ${decl.name || SERVER_NAME}）`)
  if (decl.ok) {
    lines.push(`声明来源: 插件包内 mcp.json`)
    lines.push(`传输方式: ${info.transport}`)
    if (info.command) lines.push(`启动命令: ${info.command}`)
    if (Array.isArray(info.env) && info.env.length > 0) lines.push(`服务环境变量: ${info.env.join(', ')}`)
    lines.push('凭据: 无需凭据。该服务是本地 stdio 进程，首次运行由 npx 下载上游包。')
    lines.push(`预期工具前缀: mcp__${decl.name || SERVER_NAME}__*，例如 ${UPSTREAM_TOOLS.map((t) => `mcp__${decl.name || SERVER_NAME}__${t}`).slice(0, 3).join('、')}`)
  } else {
    lines.push(`声明异常: ${decl.reason}`)
  }

  lines.push('')
  lines.push('预览地址: 成功的 start_session 返回文本里带 Session ID 与 Browser URL，形如')
  lines.push('  http://localhost:<端口>/shell/?mcp=mcp-<会话>  或  http://localhost:<端口>/?mcp=mcp-<会话>')
  lines.push('只有回环主机（localhost、127.0.0.1、[::1]）且查询参数里的会话名与 Session ID 一致时才是有效预览；')
  lines.push('画布显示走两条路：工具结果卡片（tool.card.inline）与侧栏面板（sidebar.action）都会解析这段返回文本，命中回环地址时用 iframe 打开；服务端 canvas 投影是附加来源，被宿主拒绝时回落到上述解析路径。')

  lines.push('')
  lines.push(`画布投影: ${projectionStatus.ok ? '已注册（canvas），成功的 start_session 结果会折叠成每会话画布状态' : `未注册（${projectionStatus.reason}）`}`)

  lines.push('')
  lines.push('启用步骤:')
  lines.push('  1. 在 AGH 的 MCP 管理（设置 → MCP，或 mcp_manage 工具）里确认 drawio 连接：本地 stdio 进程，无需密钥。')
  lines.push('  2. 信任并启用该定义；提交发生在回合边界，之后的会话才会出现工具。')
  lines.push('  3. 新建会话后先调用 start_session，再按技能里写的顺序绘图。')
  lines.push('  4. 若链接失效（重启过 MCP 服务），再次调用 start_session 恢复已保存的图。')

  if (args?.includeCommands) {
    lines.push('')
    lines.push('可复制命令（在已安装本插件的工作目录执行）:')
    lines.push(`  agh mcp add ${SERVER_NAME} --name "Next AI Draw.io" --stdio npx --arg -y --arg ${SERVER_PACKAGE}`)
    lines.push(`  agh mcp get ${SERVER_NAME}`)
    lines.push('  然后用 mcp trust 与 mcp enable 处理 mcp get 返回的最新 revision。')
  }

  lines.push('')
  lines.push('前置条件与已知限制:')
  lines.push('  - 需要本机有 Node.js 18 或更高版本；首次运行需要能访问 npm 源以获取上游 MCP 服务。')
  lines.push('  - screenshot_diagram 需要接受图片的模型，且预览页已经打开；纯文本模型只会收到一句说明。')
  lines.push('  - 画布工具由 MCP 服务提供；本插件只声明连接、给出自检与工作流说明，不伪造任何画布工具。')
  return { content: [{ type: 'text', text: lines.join('\n') }] }
}

export const main = {
  name: 'agh-next-ai-drawio',
  inject: ['tools', 'skills', 'projections'],
  apply(ctx) {
    // 画布投影：把成功的 start_session 结果折叠成每会话一份画布视图，供侧栏画布使用。
    // 宿主若未给该行授予 canvas 投影（声明未被读取或租约拒绝），注册会抛错；
    // 这里不吞掉功能：把失败原因记入 diag/状态工具，插件其余部分照常加载。
    try {
      ctx.projections.register({
        name: 'canvas',
        stateVersion: 1,
        stateSchema,
        init: (_header, inheritedEventCount) => initCanvas({ inheritedEventCount }),
        apply: foldCanvas,
        view: viewCanvas,
      })
      projectionStatus.ok = true
    } catch (error) {
      projectionStatus.ok = false
      projectionStatus.reason = error instanceof Error ? error.message : String(error)
    }

    let body = ''
    try {
      body = readFileSync(path.join(here, 'SKILL.md'), 'utf8')
    } catch {
      body = ''
    }
    if (body.trim() !== '') {
      ctx.skills.register({
        name: 'drawio-live-canvas',
        description:
          '用 drawio MCP 服务画架构图与流程图：先 start_session，再 get_diagram，最后 edit_diagram，并按需截图核对与导出。',
        body,
      })
    }

    ctx.tools.register({
      name: 'drawio_canvas_status',
      description:
        '报告 drawio MCP 连接的接入状态：mcp.json 里的服务声明、启动命令、预期工具前缀、预览地址形态、启用步骤与故障修复。只读，不启动进程也不发网络请求。',
      parameters: statusParameters,
      meta: statusMeta,
      async execute(args) {
        try {
          return statusReport(args)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return {
            content: [
              {
                type: 'text',
                text: `读取 drawio 连接声明失败：${message}\n下一步：确认插件包内的 mcp.json 可读后重试；连接本身可在 AGH 的 MCP 管理里查看。`,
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

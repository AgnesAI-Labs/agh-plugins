// AGH 社区插件 main —— 远程连接（局域网二维码 / Cloudflare 隧道 / IM 机器人）。
//
// 本包对上游远程连接插件的移植是「真的能连上」，不是配置建议：
//   tools    bridge_proxy_start/stop 起停前置反代（鉴权、SSE 保活、移动端注入、WS 直通）
//            bridge_tunnel_start/stop 拉起并监督 cloudflared（临时隧道 / token 隧道）
//            bridge_gateway_start/stop 起停 IM 回调网关（Telegram 长轮询、飞书/微信/QQ 回调）
//            bridge_status / bridge_proxy_plan / bridge_cloudflared_args /
//            bridge_lan_addresses / bridge_url_normalize 为只读检查与规划
//   skills   远程连接排障技能（何时起哪一层、凭据放哪、如何验证真连上）
//   services 暴露网关/代理状态查询，供其它插件或面板复用
//   slots    status.line 一行状态，无宿主客户端 bundle 时的持久提示
//
// 与上游的边界：上游跑在宿主进程内，能拿到宿主 webServer 端口并对 loopback
// 凭据 cookie 重签；社区插件拿不到宿主私有账本，因此 upstream 由使用者/工具显式
// 指定，cookie 只透传不伪造。

import { readFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createProxy, injectMobile, newSessionToken, normalizeProxyOptions } from './lib/proxy.mjs'
import { buildNetworkArgs, createTunnelSupervisor, locateCloudflared, normalizeTunnelUrl } from './lib/tunnel.mjs'
import { createGateway } from './lib/gateway.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const here = dirname(fileURLToPath(import.meta.url))

const str = (options = {}) => ({ [Kind]: 'String', type: 'string', ...options })
const num = (options = {}) => ({ [Kind]: 'Number', type: 'number', ...options })
const bool = (options = {}) => ({ [Kind]: 'Boolean', type: 'boolean', ...options })
const arr = (items, options = {}) => ({ [Kind]: 'Array', type: 'array', items, ...options })
const obj = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] })
const fail = (message) => ({ content: [{ type: 'text', text: String(message) }], isError: true })

export const BRIDGE_SCHEMAS = {
  proxyStart: obj({
    upstream: str({ description: '源站地址，例如 http://127.0.0.1:3081（宿主工作区 HTTP 端口）。' }),
    port: num({ description: '代理监听端口，默认 3082。' }),
    bindAll: bool({ description: 'true 绑定 0.0.0.0 供局域网手机访问；默认只绑 127.0.0.1。' }),
    token: str({ description: '访问令牌（≥8 字符）；用 bridge_token 也可，二选一。' }),
    password: str({ description: '访问密码（≥8 字符），与 token 二选一。' }),
    mobile: bool({ description: '是否注入移动端 viewport/样式/横幅，默认 true。' }),
    sseKeepaliveMs: num({ description: 'SSE 空闲保活间隔毫秒，默认 15000。' }),
  }),
  tunnelStart: obj({
    origin: str({ description: '本地已可访问的源，例如 http://127.0.0.1:3082；缺省用当前代理地址。' }),
    mode: str({ enum: ['quick', 'token'], description: 'quick 为临时 trycloudflare 隧道；token 为固定域名隧道。' }),
    token: str({ description: 'token 模式下的 Cloudflare 隧道 token。' }),
    protocol: str({ enum: ['auto', 'http2', 'quic'], description: '仅在 supported 声明协议已探测时下发。' }),
    edgeIpVersion: str({ enum: ['4', '6'], description: '仅在 supported 声明该能力时下发。' }),
    region: str({ description: '仅在 supported 声明该能力时下发。' }),
    supported: arr(str({ enum: ['protocol', 'edge-ip-version', 'region'] }), { description: '已对已安装 cloudflared 探测通过的可选参数名。' }),
  }),
  gatewayStart: obj({
    port: num({ description: '回调监听端口，默认 3083。' }),
    bindAll: bool({ description: 'true 绑定 0.0.0.0 供公网/隧道回调；默认只绑 127.0.0.1。' }),
    forwardUrl: str({ description: '收到聊天消息后 POST 的工作区回调地址。' }),
    forwardToken: str({ description: '回调 Bearer 令牌。' }),
    botToken: str({ description: 'Telegram Bot token；给出即启用长轮询。' }),
    wechatToken: str({ description: '微信/企业微信回调签名 token（签名校验 + echostr 回显）。' }),
    feishuVerificationToken: str({ description: '飞书事件订阅 Verification Token；未配置时 /webhook/feishu 拒绝所有事件。' }),
    feishuEncryptKey: str({ description: '飞书 Encrypt Key；配置后校验 X-Lark-Signature。' }),
    qqSecretHex: str({ description: 'QQ 机器人 Secret（32 字节种子或 PKCS8 DER 的十六进制），用于握手签名与事件验签。' }),
  }),
}

const state = {
  proxy: null,
  tunnel: null,
  gateway: null,
  lastTunnel: null,
}

function proxyStatus() {
  return state.proxy ? state.proxy.status() : { running: false }
}

function tunnelStatus() {
  return state.tunnel ? state.tunnel.status() : { state: 'stopped' }
}

function gatewayStatus() {
  return state.gateway ? state.gateway.status() : { running: false }
}

function lanAddresses() {
  const out = []
  for (const [name, infos] of Object.entries(networkInterfaces())) {
    for (const info of infos || []) {
      if (info.family !== 'IPv4' || info.internal) continue
      out.push({ iface: name, address: info.address })
    }
  }
  // 私有网段优先，其次链路本地，最后其余；同段内按地址排序保证输出稳定。
  const rank = (ip) => {
    if (/^192\.168\./.test(ip)) return 0
    if (/^10\./.test(ip)) return 1
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2
    if (/^169\.254\./.test(ip)) return 4
    return 3
  }
  return out.sort((a, b) => rank(a.address) - rank(b.address) || a.address.localeCompare(b.address))
}

function safePathCheck(raw, root = '/') {
  const value = String(raw ?? '')
  if (!value) return { ok: false, error: '空路径' }
  if (value.includes('\u0000')) return { ok: false, error: '路径含 NUL 字节' }
  let decoded = value
  try {
    decoded = decodeURIComponent(value)
  } catch {
    return { ok: false, error: '路径不是合法百分号编码' }
  }
  if (decoded.includes('..')) return { ok: false, error: '路径含 .. 上跳' }
  if (/^[a-zA-Z]:[\\/]/.test(decoded) && root === '/') return { ok: false, error: 'Windows 绝对路径不适用于该根目录' }
  const normalized = new URL(decoded, 'http://bridge.local')
  return { ok: true, pathname: normalized.pathname, within: normalized.pathname.startsWith(root) }
}

const READ_ONLY_TOOLS = [
  {
    name: 'bridge_status',
    description: '查看本插件当前状态：代理、隧道与 IM 网关是否在跑，各自的端口、公网地址和最近错误。',
    parameters: obj({}),
    async execute() {
      const lines = [
        `代理：${proxyStatus().running ? `运行中 ${proxyStatus().listening}` : '未启动'}`,
        `隧道：${tunnelStatus().state}${tunnelStatus().publicUrl ? ` ${tunnelStatus().publicUrl}` : ''}`,
        `网关：${gatewayStatus().running ? `运行中，已收 ${gatewayStatus().received} 条` : '未启动'}`,
      ]
      if (tunnelStatus().lastError) lines.push(`隧道最近错误：${tunnelStatus().lastError}`)
      if (gatewayStatus().lastError) lines.push(`网关最近错误：${gatewayStatus().lastError}`)
      return text(lines.join('\n'))
    },
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
  },
  {
    name: 'bridge_proxy_plan',
    description: '校验一组代理参数（源站、端口、绑卡、凭据）并给出将要监听的地址与手机访问链接，不启动任何服务。',
    parameters: obj({ upstream: str({ default: 'http://127.0.0.1:3081' }), port: num({ default: 3082 }), bindAll: bool({ default: true }), token: str(), password: str() }),
    async execute(input = {}) {
      const normalized = normalizeProxyOptions(input)
      if (!normalized.ok) return fail(`参数不合法：${normalized.error}`)
      const { options } = normalized
      const addresses = lanAddresses()
      const hosts = options.host === '0.0.0.0' ? addresses.map((a) => a.address) : ['127.0.0.1']
      return text(
        [
          `源站：${options.upstream}`,
          `监听：${options.host}:${options.port}`,
          `鉴权：${options.auth ? '已启用' : '未启用（公网暴露前务必设置 token 或 password）'}`,
          '手机可打开：',
          ...hosts.map((ip) => `  http://${ip}:${options.port}/`),
        ].join('\n'),
      )
    },
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
  },
  {
    name: 'bridge_cloudflared_args',
    description: '只读：根据显式声明的 supported 能力生成 cloudflared 网络参数；未声明的参数一律不下发（未知参数会导致 cloudflared 启动失败）。',
    parameters: obj({
      supported: arr(str()),
      protocol: str({ enum: ['auto', 'http2', 'quic'] }),
      edgeIpVersion: str({ enum: ['4', '6'] }),
      region: str(),
    }),
    async execute(input = {}) {
      const supported = {}
      for (const name of Array.isArray(input.supported) ? input.supported : []) supported[name] = true
      const result = buildNetworkArgs(supported, input)
      return text(
        [
          `参数：${result.args.length ? result.args.join(' ') : '（无）'}`,
          result.notes.length ? `跳过：${result.notes.join('；')}` : '所有请求的参数均已探测通过。',
        ].join('\n'),
      )
    },
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
  },
  {
    name: 'bridge_lan_addresses',
    description: '列出本机可用于手机访问的局域网 IPv4，按私有网段优先级排序，并给出二维码跳转提示。',
    parameters: obj({ port: num({ default: 3082 }) }),
    async execute(input = {}) {
      const port = Number(input.port) || 3082
      const rows = lanAddresses()
      if (!rows.length) {
        return text('未发现任何非回环 IPv4 地址：请确认已连接 Wi-Fi/网线，或改用 Cloudflare 隧道。')
      }
      return text(rows.map((row) => `${row.iface}  ${row.address}  ->  http://${row.address}:${port}/`).join('\n'))
    },
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
  },
  {
    name: 'bridge_url_normalize',
    description: '标准化隧道或自定义域名地址，判断是否临时 trycloudflare 隧道，并给出手机打开提示。',
    parameters: obj({ url: str() }),
    async execute(input = {}) {
      const result = normalizeTunnelUrl(input.url)
      if (!result.ok) return fail(result.error)
      return text(`${result.origin}\n临时隧道：${result.isQuickTunnel ? '是（重启会换域名）' : '否'}\n${result.mobileHint}`)
    },
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
  },
  {
    name: 'bridge_path_check',
    description: '只读：校验一个请求路径是否会越出给定根前缀，用于排查代理转发与静态资源 404。',
    parameters: obj({ path: str(), root: str({ default: '/' }) }),
    async execute(input = {}) {
      const result = safePathCheck(input.path, input.root || '/')
      if (!result.ok) return fail(result.error)
      return text(`规范化路径：${result.pathname}\n在根前缀内：${result.within ? '是' : '否'}`)
    },
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
  },
]

const MUTATING_TOOLS = [
  {
    name: 'bridge_proxy_start',
    description: '启动前置反向代理：把宿主工作区源站暴露到本机端口（可选局域网），带 token/密码鉴权、SSE 保活、移动端页面注入与 WebSocket 直通。',
    parameters: BRIDGE_SCHEMAS.proxyStart,
    async execute(input = {}) {
      try {
        if (state.proxy) return text(`代理已在运行：${proxyStatus().listening || '启动中'}`)
        const normalized = normalizeProxyOptions(input)
        if (!normalized.ok) return fail(`参数不合法：${normalized.error}`)
        const proxy = createProxy(normalized.options)
        const started = await proxy.start()
        state.proxy = proxy
        const addresses = lanAddresses()
        const hosts = normalized.options.host === '0.0.0.0' ? addresses.map((a) => a.address) : ['127.0.0.1']
        const lines = [
          `代理已启动：${started.url}`,
          `源站：${normalized.options.upstream}`,
          `鉴权：${normalized.options.auth ? '已启用' : '未启用（仅建议在回环地址上无鉴权运行）'}`,
          '手机访问：',
          ...hosts.map((ip) => `  http://${ip}:${started.port}/`),
          '下一步：需要公网地址时调用 bridge_tunnel_start。',
        ]
        if (!normalized.options.auth && normalized.options.host === '0.0.0.0') {
          lines.push('警告：未设置 token/password 却绑定了 0.0.0.0，局域网内任何人都能进入工作区。')
        }
        return text(lines.join('\n'))
      } catch (err) {
        return fail(`启动代理失败：${String(err.message || err)}`)
      }
    },
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
  },
  {
    name: 'bridge_proxy_stop',
    description: '停止前置反向代理并释放端口；不会影响宿主工作区本身。',
    parameters: obj({}),
    async execute() {
      if (!state.proxy) return text('代理未在运行。')
      try {
        await state.proxy.stop()
        state.proxy = null
        return text('代理已停止，公网隧道若仍开着将返回 502。')
      } catch (err) {
        return fail(`停止代理失败：${String(err.message || err)}`)
      }
    },
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
  },
  {
    name: 'bridge_tunnel_start',
    description: '启动并监督 Cloudflare 隧道：quick 模式解析 trycloudflare 公网地址，token 模式跑固定域名隧道；异常退出按退避自动重启。',
    parameters: BRIDGE_SCHEMAS.tunnelStart,
    async execute(input = {}) {
      try {
        if (state.tunnel && tunnelStatus().state !== 'stopped' && tunnelStatus().state !== 'failed') {
          return text(`隧道已在运行：${tunnelStatus().publicUrl || tunnelStatus().state}`)
        }
        const origin = String(input.origin || proxyStatus().listening || '').trim()
        if (!origin) return fail('缺少 origin：先调用 bridge_proxy_start，或显式传入 origin。')
        const found = locateCloudflared()
        if (!found.bin) {
          return fail(
            '未找到 cloudflared。请安装 cloudflared 并确保它在 PATH 中，或设置环境变量 AGH_BRIDGE_CLOUDFLARED 指向二进制文件；本插件不会自动下载并执行远程二进制。',
          )
        }
        const supported = {}
        for (const name of Array.isArray(input.supported) ? input.supported : []) supported[name] = true
        const supervisor = createTunnelSupervisor({
          bin: found.bin,
          origin,
          mode: input.mode === 'token' ? 'token' : 'quick',
          token: String(input.token || ''),
          protocol: input.protocol || '',
          edgeIpVersion: input.edgeIpVersion || '',
          region: input.region || '',
          supported,
        })
        state.tunnel = supervisor
        const started = supervisor.start()
        if (!started.ok) {
          state.tunnel = null
          return fail(started.error)
        }
        if (started.networkNotes?.length) {
          return text(`隧道进程已启动（${found.source}：${found.bin}）。\n未下发的参数：${started.networkNotes.join('；')}\n用 bridge_status 查看解析到的公网地址。`)
        }
        return text(`隧道进程已启动（${found.source}：${found.bin}），公网地址解析中，稍后用 bridge_status 查看。`)
      } catch (err) {
        return fail(`启动隧道失败：${String(err.message || err)}`)
      }
    },
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
  },
  {
    name: 'bridge_tunnel_stop',
    description: '停止 Cloudflare 隧道进程组并清理公网入口。',
    parameters: obj({}),
    async execute() {
      if (!state.tunnel) return text('隧道未在运行。')
      try {
        const result = state.tunnel.stop()
        state.tunnel = null
        return text(result.stopped ? '隧道已停止。' : '隧道未在运行。')
      } catch (err) {
        return fail(`停止隧道失败：${String(err.message || err)}`)
      }
    },
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
  },
  {
    name: 'bridge_gateway_start',
    description: '启动 IM 回调网关：Telegram 长轮询，或飞书/微信/QQ 的 webhook 回调（含签名校验与 url_verification 回应），消息转发到配置的工作区回调地址。',
    parameters: BRIDGE_SCHEMAS.gatewayStart,
    async execute(input = {}) {
      try {
        if (state.gateway) return text('网关已在运行。')
        const providers = []
        if (input.botToken) providers.push('telegram')
        if (input.wechatToken) providers.push('wechat')
        if (input.qqSecretHex) providers.push('qq')
        providers.push('feishu')
        const gateway = createGateway({
          port: Number(input.port) || 3083,
          bindAll: input.bindAll === true,
          config: {
            name: 'agh-bridge',
            forwardUrl: String(input.forwardUrl || ''),
            forwardToken: String(input.forwardToken || ''),
            botToken: String(input.botToken || ''),
            wechatToken: String(input.wechatToken || ''),
            feishuVerificationToken: String(input.feishuVerificationToken || ''),
            feishuEncryptKey: String(input.feishuEncryptKey || ''),
            qqSecretHex: String(input.qqSecretHex || ''),
            providers,
          },
        })
        const started = await gateway.start()
        state.gateway = gateway
        const lines = [
          `网关已启动：http://${started.host}:${started.port}/`,
          `启用平台：${providers.join(', ')}`,
          '回调路径：/webhook/feishu、/webhook/wechat、/webhook/qq；健康检查：/__bridge/health',
        ]
        if (!input.feishuVerificationToken) {
          lines.push('飞书：未设 feishuVerificationToken，/webhook/feishu 会拒绝所有事件（默认拒绝而非放行）。')
        }
        if (!input.forwardUrl) lines.push('注意：未设置 forwardUrl，消息会被接收但无法投递给工作区，bridge_status 会记录该错误。')
        if (input.bindAll === true && !input.wechatToken && !input.feishuVerificationToken && !input.qqSecretHex) {
          lines.push('警告：绑定了 0.0.0.0 但没有任何回调验签凭据，公开暴露前务必配置平台 token。')
        }
        return text(lines.join('\n'))
      } catch (err) {
        return fail(`启动网关失败：${String(err.message || err)}`)
      }
    },
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
  },
  {
    name: 'bridge_gateway_stop',
    description: '停止 IM 回调网关（Telegram 长轮询与 webhook 监听一并停止）。',
    parameters: obj({}),
    async execute() {
      if (!state.gateway) return text('网关未在运行。')
      try {
        await state.gateway.stop()
        state.gateway = null
        return text('网关已停止。')
      } catch (err) {
        return fail(`停止网关失败：${String(err.message || err)}`)
      }
    },
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
  },
]

export function apply(ctx) {
  for (const tool of [...READ_ONLY_TOOLS, ...MUTATING_TOOLS]) {
    ctx.tools.register(tool)
  }

  try {
    const body = readFileSync(join(here, 'skills', 'remote-access-bridge', 'SKILL.md'), 'utf8')
    ctx.skills.register({
      name: 'remote-access-bridge',
      description: '把 AGH 工作区安全地开放给手机或公网：前置代理、Cloudflare 隧道、IM 网关的启动顺序、鉴权与验证。',
      body,
    })
  } catch (err) {
    ctx.logger?.warn?.(`[agh-bridge] 技能加载失败：${String(err.message || err)}`)
  }

  // 状态查询服务：面板或其它插件可直接读取，不必再起一个工具调用。
  if (ctx.services && typeof ctx.services.register === 'function') {
    try {
      ctx.services.register({
        name: 'agh.bridge.status',
        kind: 'query',
        scope: 'profile',
        timeoutMs: 5000,
        maxResultBytes: 32768,
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: {
          type: 'object',
          properties: {
            proxy: { type: 'object' },
            tunnel: { type: 'object' },
            gateway: { type: 'object' },
          },
          required: ['proxy', 'tunnel', 'gateway'],
          additionalProperties: false,
        },
        async handler() {
          return { proxy: proxyStatus(), tunnel: tunnelStatus(), gateway: gatewayStatus() }
        },
      })
    } catch {
      /* 老宿主没有服务面时，工具仍然可用。 */
    }
  }

  try {
    if (ctx.slots && typeof ctx.slots.register === 'function') {
      ctx.slots.register('status.line', () => {
        const proxy = proxyStatus()
        const tunnel = tunnelStatus()
        if (!proxy.running) return { text: '远程连接：未开启', level: 'info' }
        return {
          text: `远程连接：${proxy.listening}${tunnel.publicUrl ? ` · ${tunnel.publicUrl}` : ''}`,
          level: tunnel.state === 'failed' ? 'warn' : 'info',
        }
      })
    }
  } catch {
    /* 宿主没有 status.line 槽位时保持无 UI。 */
  }
}

export const name = 'agh-bridge'
export const inject = ['tools', 'skills', 'services', 'slots']
export const main = { name, inject, apply }


// Agnes community plugin: Remote P2P.
//
// Faithful wrapper of the upstream WebRTC peer SDK. vendor/ holds the compiled
// upstream modules unchanged in behaviour: the ordered DataChannel transport,
// bounded 4 MiB chunking, pair-key derivation and mutual authentication, the
// server signaling loop with retry/backoff, Node LAN discovery, and the ICE
// path diagnostics. This entry point only adds AGH tool and skill surfaces and
// a per-process session registry.
//
// The SDK never ships a WebRTC implementation for Node.js. Upstream expects the
// caller to pass `factory`, to run in a browser, or to install a native backend.
// Tools therefore refuse to guess: they use globalThis.RTCPeerConnection when
// the host has one and otherwise accept a module path from AGH_P2P_RTC_FACTORY
// that exports createRtcFactory(). Without either, connect returns readable
// guidance instead of pretending a channel exists.

import {
  generatePairKey,
  summarizeIceCandidate,
  RTC_CHUNK_MAX_MESSAGE_BYTES,
} from './vendor/index.js'
import { pairingKey } from './vendor/shared-key.js'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const RTC_FACTORY_ENV = 'AGH_P2P_RTC_FACTORY'
const DEFAULT_SIGNAL_HOST = 'wss://share.r2049.cn/ws/v1/p2p'
const MAX_BUFFERED_MESSAGES = 64
const MAX_BUFFERED_BYTES = 1024 * 1024

function text(body) {
  return { content: [{ type: 'text', text: body }] }
}

function fail(body) {
  return { content: [{ type: 'text', text: body }], isError: true }
}

function json(value) {
  return JSON.stringify(value, null, 2)
}

const RTC_UNAVAILABLE_HINT = [
  '当前进程没有可用的 WebRTC 后端，无法建立数据通道。上游 SDK 同样要求调用方提供实现：',
  '',
  '1. 让宿主提供全局 RTCPeerConnection（浏览器、Electron 渲染进程）；或',
  `2. 导出环境变量 ${RTC_FACTORY_ENV}=<模块路径>，该模块导出 createRtcFactory()，返回 { create({ iceServers }) { ... } }，其返回值需实现 RtcPeerConnection 接口（createDataChannel、createOffer、createAnswer、setLocalDescription、setRemoteDescription、addIceCandidate、getStats、close 及对应的 on* 回调字段）。`,
  '3. Node.js 也可在独立进程中安装 @roamhq/wrtc 后以 ELECTRON_RUN_AS_NODE=1 启动，SDK 会自行加载它。',
  '',
  '本插件不会下载原生二进制，也不会伪造已连接状态。',
].join('\n')

const ERROR_HINTS = {
  P2P_TIMEOUT: '两端要使用同一把配对密钥和同一信令服务，并确认网络允许 WebRTC 直连。',
  RTC_UNAVAILABLE: '参考返回值里的后端配置步骤。',
  P2P_SIGNAL_FAILED: '检查地址、TLS 证书、浏览器 Origin 和反向代理的 WebSocket 配置。',
  P2P_SIGNAL_CLOSED: '检查服务端等待期限、连接限制，以及同一密钥是否已被两端占用。',
  P2P_INVALID_SIGNAL: '检查自托管信令服务的协议实现，以及它是否下发了不受支持的 TURN 配置。',
  RTC_ABORTED: '调用方取消了连接请求。',
  RTC_CLOSED: '对端在配对完成前关闭了通道，重新调用连接工具即可重试。',
}

function errorText(error) {
  const code = typeof error?.code === 'string' && error.code ? error.code : null
  const message = error?.message || String(error)
  const hint = (code && ERROR_HINTS[code]) || '确认两端参数一致后重试；持续失败时查看宿主日志。'
  const head = code ? `连接失败（${code}）：${message}` : `连接失败：${message}`
  const backend = code === 'RTC_UNAVAILABLE' || /RTC_UNAVAILABLE|WebRTC|RTCPeerConnection/i.test(message)
  return [head, '', backend ? RTC_UNAVAILABLE_HINT : `下一步：${hint}`].join('\n')
}

const sessions = new Map()
let sessionSeq = 0

function bufferMessage(session, bytes) {
  const copy = Uint8Array.from(bytes)
  session.pending.push({ at: Date.now(), bytes: copy })
  session.pendingBytes += copy.byteLength
  while (
    session.pending.length > MAX_BUFFERED_MESSAGES ||
    session.pendingBytes > MAX_BUFFERED_BYTES
  ) {
    const dropped = session.pending.shift()
    session.pendingBytes -= dropped.bytes.byteLength
    session.dropped += 1
  }
}

function sessionSummary(session) {
  let stats = null
  try {
    stats = typeof session.peer.getStats === 'function' ? session.peer.getStats() : null
  } catch {
    stats = null
  }
  return {
    sessionId: session.id,
    mode: session.mode,
    host: session.host,
    label: session.label,
    createdAt: new Date(session.createdAt).toISOString(),
    closed: session.closed,
    stats,
    pendingMessages: session.pending.length,
    pendingBytes: session.pendingBytes,
    droppedMessages: session.dropped,
    lastError: session.lastError,
  }
}

function descriptor(schema, description) {
  return description === undefined ? schema : { ...schema, description }
}

const stringSchema = description => descriptor({ [Kind]: 'String', type: 'string' }, description)

function listSchema(description, maxItems) {
  return descriptor({ [Kind]: 'Array', type: 'array', items: { [Kind]: 'String', type: 'string' }, maxItems }, description)
}

function decodeText(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

function toBase64Url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}

// Same acceptance rules as upstream signalingUrl(), reported as data.
function inspectSignalingHost(host) {
  const value = typeof host === 'string' ? host.trim() : ''
  if (!value) return { host: value, protocol: '', target: '', accepted: false, reason: 'empty' }
  let url
  try {
    url = new URL(value)
  } catch {
    return { host: value, protocol: '', target: '', accepted: false, reason: 'malformed' }
  }
  const base = { host: value, protocol: url.protocol }
  if (url.username || url.password) return { ...base, target: '', accepted: false, reason: 'credentials_in_url' }
  if (url.search || url.hash) return { ...base, target: '', accepted: false, reason: 'query_or_fragment' }
  if (url.pathname !== '/' && url.pathname !== '/ws/v1/p2p') {
    return { ...base, target: '', accepted: false, reason: 'unexpected_path' }
  }
  if (url.protocol === 'https:') url.protocol = 'wss:'
  if (url.protocol === 'http:') url.protocol = 'ws:'
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  if (url.protocol === 'wss:') {
    return { ...base, protocol: 'wss:', target: url.origin + '/ws/v1/p2p', accepted: true, reason: 'ok' }
  }
  if (url.protocol === 'ws:' && local) {
    return { ...base, protocol: 'ws:', target: url.origin + '/ws/v1/p2p', accepted: true, reason: 'plaintext_loopback' }
  }
  return { ...base, target: '', accepted: false, reason: url.protocol === 'ws:' ? 'plaintext_remote' : 'unsupported_scheme' }
}

async function resolveFactory() {
  const specifier = typeof process !== 'undefined' && process.env ? String(process.env[RTC_FACTORY_ENV] || '').trim() : ''
  if (specifier) {
    const mod = await import(specifier)
    const create = typeof mod.createRtcFactory === 'function'
      ? mod.createRtcFactory
      : typeof mod.default === 'function' ? mod.default : undefined
    const factory = create ? await create() : mod.default
    if (!factory || typeof factory.create !== 'function') {
      throw Object.assign(new Error(`${RTC_FACTORY_ENV} 指向的模块必须导出 createRtcFactory() 或默认工厂对象，且其 create(configuration) 返回 RtcPeerConnection。`), { code: 'RTC_INVALID_FACTORY' })
    }
    return factory
  }
  if (typeof globalThis.RTCPeerConnection === 'function') return undefined
  return null
}

async function loadConnect() {
  const vendor = await import('./vendor/node.js')
  return vendor.connect
}

// ---------------------------------------------------------------------------
// Tool schemas

const inspectParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    hosts: listSchema('信令服务地址候选，例如 wss://signal.example.com、ws://127.0.0.1:8787。最多 8 个。', 8),
  },
  required: ['hosts'],
  additionalProperties: false,
}

const candidateParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    candidates: listSchema('ICE candidate 字符串，可带或不带 candidate: 前缀。最多 16 个。', 16),
  },
  required: ['candidates'],
  additionalProperties: false,
}

const pairKeyCheckParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    pairKey: stringSchema('32 字节配对密钥，无填充 Base64URL（43 个字符）。仅在本地校验，不联网。'),
  },
  required: ['pairKey'],
  additionalProperties: false,
}

const pairKeyGenerateParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    count: { [Kind]: 'Integer', type: 'integer', minimum: 1, maximum: 4, [Optional]: true, description: '生成几把密钥，默认 1。' },
  },
  required: [],
  additionalProperties: false,
}

const connectParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    pairKey: stringSchema('两端共用的 32 字节配对密钥，无填充 Base64URL。每对设备只生成一把；不要写进源码或日志。'),
    mode: { [Kind]: 'String', type: 'string', enum: ['server', 'lan'], [Optional]: true, description: '默认 server；Node.js 双端同网段可用 lan（无需信令服务器、STUN 或 TURN）。' },
    host: { [Kind]: 'String', type: 'string', [Optional]: true, description: `信令服务地址，省略时用 ${DEFAULT_SIGNAL_HOST}。仅回环地址允许明文 ws://。` },
    timeoutMs: { [Kind]: 'Integer', type: 'integer', minimum: 0, maximum: 7200000, [Optional]: true, description: '整体超时毫秒，默认 60000；0 表示持续等待对端上线。' },
    label: { [Kind]: 'String', type: 'string', [Optional]: true, description: '会话备注，仅用于本地识别。' },
  },
  required: ['pairKey'],
  additionalProperties: false,
}

const sendParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    sessionId: stringSchema('连接工具返回的会话标识。'),
    body: stringSchema('要发送的文本，按 UTF-8 编码，单条编码后最多 4 MiB。'),
  },
  required: ['sessionId', 'body'],
  additionalProperties: false,
}

const readParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    sessionId: { [Kind]: 'String', type: 'string', [Optional]: true, description: '省略时读取全部会话。' },
    limit: { [Kind]: 'Integer', type: 'integer', minimum: 1, maximum: 64, [Optional]: true, description: '单次最多取几条消息，默认 16。' },
  },
  required: [],
  additionalProperties: false,
}

const statusParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    sessionId: { [Kind]: 'String', type: 'string', [Optional]: true, description: '省略时列出全部会话。' },
    details: { [Kind]: 'Boolean', type: 'boolean', [Optional]: true, description: '同时返回 ICE 与路径诊断，可能包含网络地址。' },
  },
  required: [],
  additionalProperties: false,
}

const closeParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    sessionId: { [Kind]: 'String', type: 'string', [Optional]: true, description: '省略时关闭全部会话。' },
  },
  required: [],
  additionalProperties: false,
}

// ---------------------------------------------------------------------------
// Plugin

async function apply(ctx) {
  const fsMod = await import('node:fs').catch(() => undefined)
  const skillBody = fsMod
    ? fsMod.readFileSync(new URL('./SKILL.md', import.meta.url), 'utf8')
    : '# Remote P2P\n\n完整配对流程与排错表见插件包内 SKILL.md。\n'
  ctx.skills.register({
    name: 'remote-p2p-pairing',
    description: '用一把共享配对密钥在两台设备间建立经过认证的 WebRTC 数据通道，并排查超时与信令错误。',
    body: skillBody,
  })

  ctx.tools.register({
    name: 'p2p_pair_key_generate',
    description:
      'Generate fresh 32-byte Base64URL pair keys for one device pair. Local and offline: reads only the host random source. Share one key with the other device over an existing trusted channel; never put it in source, URLs or logs.',
    parameters: pairKeyGenerateParameters,
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute({ count = 1 } = {}) {
      try {
        const total = Number.isInteger(count) && count >= 1 && count <= 4 ? count : 1
        const keys = Array.from({ length: total }, () => generatePairKey())
        return text([
          '已生成配对密钥（无填充 Base64URL，43 个字符）。每对设备只生成一把，通过已有的可信渠道交给另一端，不要写进源码、URL 或日志。',
          '',
          ...keys.map((key, index) => `${total > 1 ? `${index + 1}. ` : ''}${key}`),
          '',
          '下一步：两端各调用一次 p2p_connect，传入同一把密钥和同一信令服务。',
        ].join('\n'))
      } catch (error) {
        return fail(`生成失败：${error?.message || String(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'p2p_pair_key_check',
    description:
      'Validate a pair key offline with the upstream rules (unpadded Base64URL of 32 bytes, weak-pattern rejection) and report the derived signaling room id. The key itself is never echoed back.',
    parameters: pairKeyCheckParameters,
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute({ pairKey } = {}) {
      const key = typeof pairKey === 'string' ? pairKey.trim() : ''
      if (!key) return fail('校验失败：pairKey 不能为空。')
      try {
        const { roomId } = await pairingKey(key)
        return text(json({
          accepted: true,
          length: key.length,
          roomId,
          note: '两端用同一把密钥派生同一个房间标识，信令服务只用它配对，收不到原始密钥。',
        }))
      } catch (error) {
        const message = error?.message || String(error)
        const weak = /Weak pairKey/i.test(message)
        return text(json({
          accepted: false,
          length: key.length,
          reason: weak ? 'weaker_than_32_random_bytes' : 'not_32_bytes_base64url',
          detail: weak
            ? '密钥格式正确，但可被明显模式（重复、等差）预测，请在密钥管理侧重新生成。'
            : '需要 32 字节安全随机数的无填充 Base64URL 表示，共 43 个字符。',
        }))
      }
    },
  })

  ctx.tools.register({
    name: 'p2p_signal_host_check',
    description:
      'Check signaling host candidates offline against the upstream rules: wss:// anywhere, plaintext ws:// only for 127.0.0.1, [::1] or localhost, path empty or /ws/v1/p2p, and no credentials, query or fragment. Returns one row per host.',
    parameters: inspectParameters,
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute({ hosts } = {}) {
      const list = Array.isArray(hosts) ? hosts.filter(host => typeof host === 'string').slice(0, 8) : []
      if (!list.length) {
        return text(json({ rows: [], note: 'hosts 为空：传入至少一个地址，例如 wss://signal.example.com 或 ws://127.0.0.1:8787。' }))
      }
      return text(json(list.map(inspectSignalingHost)))
    },
  })

  ctx.tools.register({
    name: 'p2p_ice_candidate_inspect',
    description:
      'Summarize ICE candidates offline: candidate type, transport, address family and scope (host/srflx/prflx/relay, private/public/loopback/link-local/cgnat/reserved) plus whether the SDK would accept it. Relay candidates and TURN hops are rejected by the transport.',
    parameters: candidateParameters,
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute({ candidates } = {}) {
      const list = Array.isArray(candidates) ? candidates.filter(item => typeof item === 'string').slice(0, 16) : []
      if (!list.length) {
        return text(json({ rows: [], note: 'candidates 为空：传入至少一条，例如 candidate:1 1 udp 2122260223 192.168.1.7 54321 typ host。' }))
      }
      const rows = list.map(raw => {
        const value = raw.trim()
        const summary = summarizeIceCandidate({ candidate: value })
        const relay = /\btyp\s+relay\b/i.test(value)
        return {
          candidate: value.length > 60 ? `${value.slice(0, 57)}...` : value,
          type: summary.candidateType,
          transport: summary.protocol || 'unknown',
          family: summary.addressFamily,
          scope: summary.addressScope,
          verdict: relay ? 'relay_not_used' : summary.candidateType === 'unknown' ? 'unparsed' : 'direct_allowed',
        }
      })
      return text(json(rows))
    },
  })

  ctx.tools.register({
    name: 'p2p_connect',
    description:
      'Pair with the device holding the same pair key, negotiate the WebRTC data channel, authenticate both sides, then keep the session open for p2p_send and p2p_session_read. Needs a WebRTC backend: a global RTCPeerConnection or AGH_P2P_RTC_FACTORY. Without one it returns setup guidance and no session.',
    parameters: connectParameters,
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
    async execute({ pairKey, mode = 'server', host, timeoutMs = 60000, label } = {}) {
      const key = typeof pairKey === 'string' ? pairKey.trim() : ''
      if (!key) return fail('连接失败：pairKey 不能为空。先运行 p2p_pair_key_generate 生成一把，再交给另一端。')
      let factory
      try {
        factory = await resolveFactory()
      } catch (error) {
        return fail(errorText(error))
      }
      if (factory === null) return fail(errorText(Object.assign(new Error('未检测到 RTCPeerConnection。'), { code: 'RTC_UNAVAILABLE' })))
      if (mode === 'lan' && host) return fail('连接失败：局域网模式不能指定信令地址，去掉 host 再试。')

      let connect
      try {
        connect = await loadConnect()
      } catch (error) {
        return fail(`连接失败：无法加载 Node 入口（${error?.message || String(error)}）。局域网模式只在 Node.js 宿主可用。`)
      }

      // The peer can deliver the first message before connect() resolves.
      let sessionRef = null
      const options = {
        pairKey: key,
        mode,
        timeoutMs: Number.isSafeInteger(timeoutMs) && timeoutMs >= 0 ? Math.min(timeoutMs, 7200000) : 60000,
        onMessage: bytes => {
          if (sessionRef !== null) bufferMessage(sessionRef, bytes)
        },
      }
      if (host) options.host = host
      if (factory) options.factory = factory

      let peer
      try {
        peer = await connect(options)
      } catch (error) {
        return fail(errorText(error))
      }

      const id = `p2p-${Date.now().toString(36)}-${++sessionSeq}`
      const session = {
        id,
        peer,
        mode,
        host: mode === 'lan' ? 'multicast 239.255.42.99:45872' : host || DEFAULT_SIGNAL_HOST,
        label: typeof label === 'string' ? label.slice(0, 80) : '',
        createdAt: Date.now(),
        closed: false,
        pending: [],
        pendingBytes: 0,
        dropped: 0,
        lastError: null,
      }
      sessions.set(id, session)
      sessionRef = session
      try {
        peer.onClose(() => { session.closed = true })
        peer.onError(error => { session.lastError = error?.message || String(error) })
      } catch {
        session.lastError = '订阅关闭事件失败'
      }
      return text([
        `已配对并完成双向认证，会话 ${id} 可用。`,
        json(sessionSummary(session)),
        '',
        '下一步：用 p2p_send 发消息，用 p2p_session_read 取对端发来的消息，结束时用 p2p_close 释放资源。',
      ].join('\n'))
    },
  })

  ctx.tools.register({
    name: 'p2p_send',
    description:
      'Send one UTF-8 text message over an open peer session. Success means the bytes were handed to the local transport queue, not that the peer received them; ask the peer for an application-level receipt when delivery matters.',
    parameters: sendParameters,
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
    async execute({ sessionId, body } = {}) {
      const session = sessions.get(String(sessionId || ''))
      if (!session) return fail(`发送失败：找不到会话 ${sessionId || '（空）'}。先调用 p2p_connect，或运行 p2p_session_status 查看现有会话。`)
      if (session.closed) return fail(`发送失败：会话 ${session.id} 已关闭。重新调用 p2p_connect 建立新会话。`)
      if (typeof body !== 'string' || !body.length) return fail('发送失败：body 不能为空字符串。')
      const bytes = new TextEncoder().encode(body)
      if (bytes.byteLength > RTC_CHUNK_MAX_MESSAGE_BYTES) {
        return fail(`发送失败：单条消息编码后 ${bytes.byteLength} 字节，超过 4 MiB 上限，请拆分后再发。`)
      }
      try {
        await session.peer.send(body)
      } catch (error) {
        return fail(`发送失败（${error?.code || 'RTC_SEND'}）：${error?.message || String(error)}`)
      }
      return text(json({
        sessionId: session.id,
        queuedBytes: bytes.byteLength,
        stats: session.peer.getStats?.() ?? null,
        note: '成功表示已在本地排队，不代表对端已收到。需要确认送达时请让对端回一条业务回执。',
      }))
    },
  })

  ctx.tools.register({
    name: 'p2p_session_read',
    description:
      'Drain buffered messages that the peer already delivered to this host, up to the requested limit. Buffers are bounded per session; older messages are reported as dropped instead of growing without limit.',
    parameters: readParameters,
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
    async execute({ sessionId, limit = 16 } = {}) {
      const target = sessionId === undefined || sessionId === null || sessionId === ''
        ? [...sessions.values()]
        : [sessions.get(String(sessionId))]
      if (target.some(session => session === undefined)) {
        return fail(`读取失败：找不到会话 ${sessionId}。运行 p2p_session_status 查看现有会话。`)
      }
      if (!target.length) return text('当前没有会话，也没有缓冲消息。')
      const take = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 64) : 16
      const result = target.map(session => {
        const messages = []
        while (messages.length < take && session.pending.length) {
          const item = session.pending.shift()
          session.pendingBytes -= item.bytes.byteLength
          const decoded = decodeText(item.bytes)
          messages.push(decoded === undefined
            ? { at: new Date(item.at).toISOString(), bytes: item.bytes.byteLength, encoding: 'base64', text: toBase64Url(item.bytes) }
            : { at: new Date(item.at).toISOString(), bytes: item.bytes.byteLength, encoding: 'utf8', text: decoded })
        }
        return {
          sessionId: session.id,
          messages,
          remaining: session.pending.length,
          droppedMessages: session.dropped,
        }
      })
      return text(json(result))
    },
  })

  ctx.tools.register({
    name: 'p2p_session_status',
    description:
      'Report connection mode, byte counters and buffered message counts for one or all peer sessions, optionally with ICE and path diagnostics. Local read only; it contacts no signaling server.',
    parameters: statusParameters,
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute({ sessionId, details = false } = {}) {
      const target = sessionId === undefined || sessionId === null || sessionId === ''
        ? [...sessions.values()]
        : [sessions.get(String(sessionId))]
      if (target.some(session => session === undefined)) {
        return fail(`查询失败：找不到会话 ${sessionId}。省略 sessionId 可列出全部会话。`)
      }
      if (!target.length) {
        return text(json({
          sessions: [],
          note: '当前进程没有会话。p2p_connect 成功一次后这里会出现记录；进程重启后会话不会保留。',
        }))
      }
      const rows = []
      for (const session of target) {
        const row = sessionSummary(session)
        if (details) {
          try {
            row.diagnostics = await session.peer.connectionDetails()
          } catch (error) {
            row.diagnostics = { unavailable: error?.message || String(error) }
          }
        }
        rows.push(row)
      }
      return text(json({ sessions: rows }))
    },
  })

  ctx.tools.register({
    name: 'p2p_close',
    description:
      'Close one or all peer sessions and release their DataChannel and peer connection resources. Safe to repeat; closing an already closed session reports it instead of failing.',
    parameters: closeParameters,
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
    async execute({ sessionId } = {}) {
      const target = sessionId === undefined || sessionId === null || sessionId === ''
        ? [...sessions.values()]
        : [sessions.get(String(sessionId))]
      if (target.some(session => session === undefined)) {
        return fail(`关闭失败：找不到会话 ${sessionId}。`)
      }
      if (!target.length) return text('当前没有会话需要关闭。')
      const closed = []
      for (const session of target) {
        try {
          await session.peer.close()
          session.closed = true
          sessions.delete(session.id)
          closed.push({ sessionId: session.id, closed: true })
        } catch (error) {
          closed.push({ sessionId: session.id, closed: false, reason: error?.message || String(error) })
        }
      }
      return text(json({ closed }))
    },
  })
}

export const main = { apply }

export default main

// 反向代理核心：把宿主工作区 HTTP/WS 服务经一个可绑定局域网的端口暴露出去。
//
// 上游（lib/index.js 的 ProxyServer）的对外行为在这里重新实现：
//   - 端口前置代理，转发到配置的 upstream 源站（默认 127.0.0.1:3081）
//   - 鉴权门：token / 密码，成功后在 HttpOnly Cookie 上发会话票据
//   - SSE 空闲保活：text/event-stream 期间定时写注释帧，避免手机端长连接被判死
//   - 移动端 HTML 注入：补 viewport、移动样式与一条离线横幅
//   - WebSocket 升级直通（宿主工作区依赖 WS）
//   - 逐跳头剥离、X-Forwarded-* 补写、禁止代理自身健康端点被缓存
//
// 与上游的差异：上游能对宿主 loopback cookie 重签，那是因为它跑在宿主进程内、
// 持有宿主凭据账本。社区插件拿不到该账本，因此这里只做 cookie 透传并丢弃显式
// 配置的 loopback-only cookie 名，绝不伪造宿主凭据。

import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { createHash, timingSafeEqual, randomBytes } from 'node:crypto'

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
])

const VIEWPORT = '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">'
const MOBILE_CSS = `<style id="agh-bridge-mobile">
@media (max-width: 900px) {
  html, body { max-width: 100%; overflow-x: hidden; }
  textarea, input, pre, code { font-size: 16px !important; }
  button, [role="button"] { min-height: 40px; }
}
#agh-bridge-banner { position: fixed; left: 0; right: 0; bottom: 0; z-index: 2147483000;
  font: 12px/1.5 system-ui, sans-serif; padding: 6px 10px; text-align: center;
  background: rgba(16, 22, 32, .82); color: #e8eef8; backdrop-filter: blur(6px); }
#agh-bridge-banner a { color: #8ecbff; }
@media (min-width: 901px) { #agh-bridge-banner { display: none; } }
</style>`

function safeEqual(a, b) {
  const ha = createHash('sha256').update(String(a)).digest()
  const hb = createHash('sha256').update(String(b)).digest()
  return timingSafeEqual(ha, hb)
}

function stripHopByHop(headers) {
  const out = {}
  for (const [key, value] of Object.entries(headers)) {
    if (HOP_BY_HOP.has(key.toLowerCase())) continue
    out[key] = value
  }
  return out
}

export function injectMobile(html) {
  if (typeof html !== 'string' || html.length === 0) return html
  let out = html
  if (!/name=["']viewport["']/i.test(out)) {
    out = /<head[^>]*>/i.test(out)
      ? out.replace(/<head([^>]*)>/i, (m) => `${m}${VIEWPORT}`)
      : `${VIEWPORT}${out}`
  }
  const banner = '<div id="agh-bridge-banner">远程连接已开启 · <a href="/__bridge/health" target="_blank" rel="noreferrer">连接状态</a></div>'
  const tail = `${MOBILE_CSS}${banner}`
  return /<\/body>/i.test(out) ? out.replace(/<\/body>/i, `${tail}</body>`) : `${out}${tail}`
}

export function createProxy({
  upstream = 'http://127.0.0.1:3081',
  port = 3082,
  host = '0.0.0.0',
  auth = null,
  mobile = true,
  sseKeepaliveMs = 15000,
  sessionCookie = 'agh_bridge_session',
  dropCookies = [],
  logger = console,
} = {}) {
  const target = new URL(upstream)
  const isTls = target.protocol === 'https:'
  const transport = isTls ? https : http
  const token = auth?.token ? String(auth.token) : ''
  const password = auth?.password ? String(auth.password) : ''
  const enabled = Boolean(token || password)
  const idle = new Map()
  let server = null
  let listening = null

  function sessionValue() {
    return createHash('sha256').update(`agh-bridge:${token || password}`).digest('hex').slice(0, 32)
  }

  function readCookie(req, name) {
    const raw = req.headers.cookie || ''
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=')
      if (idx === -1) continue
      if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim())
    }
    return ''
  }

  function authorized(req, url) {
    if (!enabled) return true
    const supplied = req.headers['x-bridge-token'] || url.searchParams.get('token') || readCookie(req, sessionCookie)
    if (supplied && safeEqual(supplied, sessionValue())) return true
    if (token && supplied && safeEqual(supplied, token)) return true
    if (password && supplied && safeEqual(supplied, password)) return true
    const header = req.headers.authorization || ''
    if (/^basic /i.test(header)) {
      let decoded = ''
      try {
        decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8')
      } catch {
        decoded = ''
      }
      const colon = decoded.indexOf(':')
      const pass = colon === -1 ? decoded : decoded.slice(colon + 1)
      if (password && pass && safeEqual(pass, password)) return true
      if (token && pass && safeEqual(pass, token)) return true
    }
    return false
  }

  function loginPage(message) {
    const fields = password ? 'password' : 'token'
    return `<!doctype html><html lang="zh"><head><meta charset="utf-8">${VIEWPORT}<title>远程连接 · 鉴权</title>
${MOBILE_CSS.replace('</style>', '#agh-bridge-banner{display:none}</style>')}
<style>body{margin:0;font:15px/1.6 system-ui,sans-serif;background:#0d1117;color:#e6edf3;display:grid;place-items:center;min-height:100vh}
form{background:#161b22;border:1px solid #30363d;border-radius:12px;padding:28px;width:min(88vw,340px)}
h1{font-size:17px;margin:0 0 6px}p{color:#9da7b3;font-size:13px;margin:0 0 18px}
input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #30363d;background:#0d1117;color:inherit;font-size:16px}
button{margin-top:12px;width:100%;padding:11px;border:0;border-radius:8px;background:#2f81f7;color:#fff;font-size:15px}
.err{color:#ff7b72;font-size:13px;min-height:18px;margin-top:8px}</style></head>
<body><form method="post" action="/__bridge/login"><h1>AGH 远程连接</h1>
<p>输入${fields === 'password' ? '访问密码' : '连接令牌'}后即可在手机或公网继续使用本工作区。</p>
<input type="${fields}" name="${fields}" autocomplete="current-password" autofocus>
<button type="submit">进入工作区</button><div class="err">${message ? '凭据不正确，请重试。' : ''}</div>
</form></body></html>`
  }

  function readBody(req, limit = 8192) {
    return new Promise((resolve) => {
      let size = 0
      const chunks = []
      req.on('data', (chunk) => {
        size += chunk.length
        if (size <= limit) chunks.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', () => resolve(''))
    })
  }

  function forwardHeaders(req, url) {
    const headers = stripHopByHop(req.headers)
    headers.host = target.host
    headers['x-forwarded-host'] = req.headers.host || ''
    headers['x-forwarded-proto'] = 'http'
    headers['x-forwarded-for'] = req.socket.remoteAddress || ''
    if (dropCookies.length && headers.cookie) {
      headers.cookie = headers.cookie
        .split(';')
        .filter((part) => !dropCookies.includes(part.split('=')[0].trim()))
        .join(';')
    }
    // 会话票据只在代理侧有效，源站不应看到它。
    if (enabled && headers.cookie) {
      headers.cookie = headers.cookie
        .split(';')
        .filter((part) => part.split('=')[0].trim() !== sessionCookie)
        .join(';')
    }
    return { headers, path: `${url.pathname}${url.search}` }
  }

  function keepAlive(res) {
    const timer = setInterval(() => {
      try {
        res.write(': keepalive\n\n')
      } catch {
        clearInterval(timer)
      }
    }, sseKeepaliveMs)
    timer.unref?.()
    return () => clearInterval(timer)
  }

  function bufferBody(req, res, proxyRes) {
    const chunks = []
    let size = 0
    proxyRes.on('data', (chunk) => {
      size += chunk.length
      if (size <= 2 * 1024 * 1024) chunks.push(chunk)
    })
    proxyRes.on('end', () => {
      const body = Buffer.concat(chunks)
      const headers = stripHopByHop(proxyRes.headers)
      headers['content-type'] = proxyRes.headers['content-type'] || 'text/html; charset=utf-8'
      // mobile=false 时原样透传，不注入 viewport/样式/横幅。
      const injected = mobile ? Buffer.from(injectMobile(body.toString('utf8')), 'utf8') : body
      headers['content-length'] = String(injected.length)
      res.writeHead(proxyRes.statusCode || 200, headers)
      res.end(injected)
    })
  }

  function handle(req, res) {
    let url
    try {
      url = new URL(req.url || '/', 'http://bridge.local')
    } catch {
      res.writeHead(400).end('bad request')
      return
    }

    if (url.pathname === '/__bridge/health') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok: true, upstream, listening, auth: enabled, mobile }))
      return
    }

    if (url.pathname === '/__bridge/login' && req.method === 'POST') {
      readBody(req).then((body) => {
        const form = new URLSearchParams(body)
        const supplied = form.get('token') || form.get('password') || ''
        if (!enabled || (supplied && (safeEqual(supplied, token || '\u0000') || safeEqual(supplied, password || '\u0000')))) {
          res.writeHead(303, {
            'set-cookie': `${sessionCookie}=${sessionValue()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`,
            location: '/',
          })
          res.end()
          return
        }
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' }).end(loginPage(true))
      })
      return
    }

    if (!authorized(req, url)) {
      res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(loginPage(false))
      return
    }

    const { headers, path } = forwardHeaders(req, url)
    const proxyReq = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (isTls ? 443 : 80),
        method: req.method,
        path,
        headers,
        rejectUnauthorized: false,
      },
      (proxyRes) => {
        const status = proxyRes.statusCode || 502
        if (status >= 300 && status < 400 && proxyRes.headers.location) {
          const location = String(proxyRes.headers.location)
          if (location.startsWith(target.origin)) {
            const rewritten = location.slice(target.origin.length) || '/'
            res.writeHead(status, { ...stripHopByHop(proxyRes.headers), location: rewritten })
            res.end()
            return
          }
        }
        const type = String(proxyRes.headers['content-type'] || '')
        if (mobile && type.includes('text/html') && proxyRes.headers['content-encoding'] === undefined) {
          bufferBody(req, res, proxyRes)
          return
        }
        const outHeaders = stripHopByHop(proxyRes.headers)
        res.writeHead(status, outHeaders)
        proxyRes.pipe(res)
        if (type.includes('text/event-stream')) {
          res.write(': connected\n\n')
          const stop = keepAlive(res)
          const clear = () => {
            stop()
            idle.delete(res)
          }
          idle.set(res, clear)
          res.on('close', clear)
          proxyRes.on('end', clear)
        }
      },
    )

    proxyReq.on('error', (err) => {
      if (res.headersSent) {
        res.end()
        return
      }
      res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' })
      res.end(
        `<!doctype html><meta charset="utf-8">${VIEWPORT}<title>上游不可达</title>` +
          `<body style="font:15px/1.6 system-ui;padding:24px"><h1 style="font-size:17px">无法连接工作区</h1>` +
          `<p>代理已就绪，但源站 ${upstream} 当前不可达：${String(err.code || err.message)}</p>` +
          `<p>确认 AGH 工作区服务已启动，或用 bridge_proxy_start 的 upstream 参数指向实际地址。</p></body>`,
      )
    })

    req.pipe(proxyReq)
  }

  function handleUpgrade(req, socket, head) {
    let url
    try {
      url = new URL(req.url || '/', 'http://bridge.local')
    } catch {
      socket.destroy()
      return
    }
    if (enabled && !authorized(req, url)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }
    const upstreamSocket = net.connect(Number(target.port || (isTls ? 443 : 80)), target.hostname, () => {
      const headers = stripHopByHop(req.headers)
      headers.host = target.host
      const lines = [`${req.method} ${req.url} HTTP/1.1`]
      for (const [key, value] of Object.entries(headers)) lines.push(`${key}: ${value}`)
      upstreamSocket.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head && head.length) upstreamSocket.write(head)
      upstreamSocket.pipe(socket)
      socket.pipe(upstreamSocket)
    })
    upstreamSocket.on('error', () => socket.destroy())
    socket.on('error', () => upstreamSocket.destroy())
  }

  return {
    config: { upstream, port, host, auth: enabled, mobile, sseKeepaliveMs },
    async start() {
      if (server) return { ok: true, url: listening, alreadyRunning: true }
      server = http.createServer(handle)
      server.on('upgrade', handleUpgrade)
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.off('error', reject)
          resolve()
        })
      })
      const address = server.address()
      const actualPort = typeof address === 'object' && address ? address.port : port
      listening = `http://127.0.0.1:${actualPort}`
      logger?.info?.(`[agh-bridge] 代理已监听 ${host}:${actualPort} -> ${upstream}`)
      return { ok: true, url: listening, port: actualPort }
    },
    async stop() {
      for (const clear of idle.values()) clear()
      idle.clear()
      if (!server) return { ok: true, stopped: false }
      const closing = server
      server = null
      listening = null
      // 先强断所有连接（包括刻意为 SSE 保活的 text/event-stream），
      // 否则 server.close() 会一直等在活跃连接上，bridge_proxy_stop 永远不返回。
      closing.closeAllConnections?.()
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          closing.closeAllConnections?.()
          closing.closeIdleConnections?.()
          resolve()
        }, 3000)
        timer.unref?.()
        closing.close(() => {
          clearTimeout(timer)
          resolve()
        })
      })
      return { ok: true, stopped: true }
    },
    status() {
      return { running: Boolean(server), listening, config: this.config }
    },
  }
}

export function normalizeProxyOptions(input = {}) {
  const raw = String(input.upstream || 'http://127.0.0.1:3081').trim()
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return { ok: false, error: `upstream 不是合法 URL：${raw}` }
  }
  if (!/^https?:$/.test(parsed.protocol)) return { ok: false, error: 'upstream 只支持 http/https' }
  const port = Number(input.port ?? 3082)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: `端口不合法：${input.port}` }
  const token = typeof input.token === 'string' ? input.token.trim() : ''
  const password = typeof input.password === 'string' ? input.password.trim() : ''
  if (token && password) return { ok: false, error: 'token 与 password 只能选一个' }
  if ((token || password) && (token || password).length < 8) return { ok: false, error: '鉴权凭据至少 8 个字符' }
  return {
    ok: true,
    options: {
      upstream: parsed.origin + (parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/$/, '')),
      port,
      host: input.bindAll ? '0.0.0.0' : '127.0.0.1',
      auth: token || password ? { token, password } : null,
      mobile: input.mobile !== false,
      sseKeepaliveMs: Math.max(5000, Number(input.sseKeepaliveMs ?? 15000) || 15000),
    },
  }
}

export function newSessionToken() {
  return randomBytes(18).toString('base64url')
}

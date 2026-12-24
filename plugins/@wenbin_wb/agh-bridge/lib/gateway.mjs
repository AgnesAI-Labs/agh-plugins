// IM 网关：把聊天平台的消息转发到工作区回调地址，并把回复送回聊天。
//
// 覆盖上游四个平台里可由社区插件独立实现的部分：
//   - Telegram：Bot API 长轮询（getUpdates / sendMessage），无需公网入口
//   - 飞书：事件订阅回调，含 url_verification challenge 回应
//   - 企业微信/微信：回调签名校验（sha1(sort(token,timestamp,nonce))）+ 被动文本回复
//   - QQ：回调 op=13 的签名校验（Ed25519）+ op=0 事件转发
// 平台鉴权/加密模式差异（如飞书 encrypt key、QQ 频道私域）以可读错误文本返回，
// 不静默丢消息。

import http from 'node:http'
import { createHash, createPrivateKey, createPublicKey, sign, timingSafeEqual, verify } from 'node:crypto'

const MAX_BODY = 256 * 1024

function safeEqual(a, b) {
  const ha = createHash('sha256').update(String(a)).digest()
  const hb = createHash('sha256').update(String(b)).digest()
  return timingSafeEqual(ha, hb)
}

// QQ 机器人回调：Secret 既可能是 32 字节种子，也可能是完整 PKCS8 DER 十六进制。
function ed25519PrivateKey(secretHex) {
  const raw = Buffer.from(String(secretHex || '').replace(/^0x/i, '').trim(), 'hex')
  if (!raw.length) throw new Error('qqSecretHex 为空或不是十六进制')
  if (raw.length === 32) {
    return createPrivateKey({
      key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), raw]),
      format: 'der',
      type: 'pkcs8',
    })
  }
  return createPrivateKey({ key: raw, format: 'der', type: 'pkcs8' })
}

function readJson(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size <= MAX_BODY) chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      try {
        resolve({ raw, json: JSON.parse(raw) })
      } catch {
        resolve({ raw, json: null })
      }
    })
    req.on('error', () => resolve({ raw: '', json: null }))
  })
}

function xmlField(xml, name) {
  const match = String(xml).match(new RegExp(`<${name}>\\s*(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?\\s*</${name}>`))
  return match ? match[1] : ''
}

async function forwardMessage(config, payload) {
  if (!config.forwardUrl) {
    return { ok: false, error: '未配置 forwardUrl：聊天消息无法投递给工作区' }
  }
  const headers = { 'content-type': 'application/json' }
  if (config.forwardToken) headers.authorization = `Bearer ${config.forwardToken}`
  try {
    const res = await fetch(config.forwardUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    })
    const text = await res.text()
    if (!res.ok) return { ok: false, error: `工作区回调返回 ${res.status}：${text.slice(0, 500)}` }
    try {
      return { ok: true, reply: JSON.parse(text)?.reply ?? '' }
    } catch {
      return { ok: true, reply: text }
    }
  } catch (err) {
    return { ok: false, error: `回调不可达：${String(err.message || err)}` }
  }
}

async function telegramLoop(state) {
  const { config } = state
  const base = `https://api.telegram.org/bot${config.botToken}`
  let offset = 0
  while (state.state === 'running') {
    try {
      const res = await fetch(`${base}/getUpdates`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ offset, timeout: 25, allowed_updates: ['message'] }),
        signal: AbortSignal.timeout(40000),
      })
      const data = await res.json()
      if (!data.ok) {
        state.lastError = `Telegram ${data.error_code || ''}: ${data.description || '未知错误'}`
        await new Promise((r) => setTimeout(r, 5000))
        continue
      }
      for (const update of data.result || []) {
        offset = Math.max(offset, Number(update.update_id) + 1)
        const message = update.message
        const text = message?.text
        const chatId = String(message?.chat?.id ?? '')
        if (!text || !chatId) continue
        const result = await forwardMessage(config, {
          provider: 'telegram',
          account: config.name,
          chatId,
          text,
          raw: { message_id: message.message_id, from: message.from?.id ?? null },
        })
        if (result.ok && result.reply) {
          await fetch(`${base}/sendMessage`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ chat_id: chatId, text: String(result.reply).slice(0, 4000) }),
          }).catch(() => {})
        }
        if (!result.ok) state.lastError = result.error
      }
    } catch (err) {
      state.lastError = `长轮询中断：${String(err.message || err)}`
      await new Promise((r) => setTimeout(r, 3000))
    }
  }
}

export function createGateway({ port = 3083, host = '127.0.0.1', bindAll = false, config = {}, logger = console } = {}) {
  const bindHost = bindAll ? '0.0.0.0' : host
  const state = { state: 'stopped', lastError: null, received: 0, forwarded: 0 }
  let server = null

  function wechatSignature(token, timestamp, nonce) {
    return createHash('sha1').update([String(token), String(timestamp), String(nonce)].sort().join('')).digest('hex')
  }

  async function handle(req, res, url) {
    state.received += 1
    const send = (status, body, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
      res.end(typeof body === 'string' ? body : JSON.stringify(body))
    }

    if (url.pathname === '/__bridge/health') {
      send(200, { ok: true, state: state.state, providers: Object.keys(config.providers || {}), received: state.received, forwarded: state.forwarded })
      return
    }

    if (url.pathname === '/webhook/feishu') {
      const { raw, json } = await readJson(req)
      if (json?.encrypt) {
        send(200, { ok: false, error: 'encrypt 模式未启用：请在飞书后台关闭加密或改用明文订阅' })
        return
      }
      // 飞书事件订阅必须带 Verification Token：未配置则一律拒绝，绝不放行匿名事件。
      const expected = String(config.feishuVerificationToken || '')
      const supplied = String(json?.header?.token ?? json?.token ?? '')
      if (!expected) {
        state.lastError = '未配置 feishuVerificationToken：/webhook/feishu 拒绝所有事件'
        send(401, { ok: false, error: '未配置 feishuVerificationToken：请在 bridge_gateway_start 传入飞书事件的 Verification Token' })
        return
      }
      if (!supplied || !safeEqual(supplied, expected)) {
        state.lastError = '飞书 Verification Token 不匹配，已拒绝该事件'
        send(401, { ok: false, error: 'token 校验失败' })
        return
      }
      const encryptKey = String(config.feishuEncryptKey || '')
      const larkSignature = req.headers['x-lark-signature']
      if (larkSignature) {
        if (!encryptKey) {
          state.lastError = '收到 X-Lark-Signature 但未配置 feishuEncryptKey，已拒绝'
          send(401, { ok: false, error: '请求带 X-Lark-Signature，但未配置 feishuEncryptKey，无法校验来源' })
          return
        }
        const timestamp = String(req.headers['x-lark-request-timestamp'] || '')
        const nonce = String(req.headers['x-lark-request-nonce'] || '')
        const body = Buffer.from(`${timestamp}${nonce}${encryptKey}${raw}`, 'utf8')
        const expectedSig = createHash('sha256').update(body).digest('hex')
        if (!safeEqual(String(larkSignature), expectedSig)) {
          state.lastError = 'X-Lark-Signature 校验失败，已拒绝该事件'
          send(401, { ok: false, error: '签名校验失败' })
          return
        }
      }
      if (json?.type === 'url_verification') {
        if (!json.challenge) {
          send(400, { ok: false, error: 'url_verification 缺少 challenge' })
          return
        }
        send(200, { challenge: json.challenge })
        return
      }
      let text = ''
      try {
        const content = json?.event?.message?.content
        text = content ? JSON.parse(content)?.text ?? '' : ''
      } catch {
        text = ''
      }
      const chatId = json?.event?.message?.chat_id || ''
      if (!text) {
        send(200, { ok: true, ignored: true })
        return
      }
      const result = await forwardMessage(config, { provider: 'feishu', chatId, text, raw: json.event })
      state.forwarded += result.ok ? 1 : 0
      if (!result.ok) state.lastError = result.error
      send(200, { ok: result.ok, reply: result.reply || '', error: result.error })
      return
    }

    if (url.pathname === '/webhook/wechat') {
      const token = config.wechatToken || ''
      const encrypted = url.searchParams.get('encrypt_type') === 'aes' || Boolean(url.searchParams.get('msg_signature'))
      const signature = url.searchParams.get('signature') || url.searchParams.get('msg_signature') || ''
      const timestamp = url.searchParams.get('timestamp') || ''
      const nonce = url.searchParams.get('nonce') || ''
      if (!token) {
        send(200, 'config error: 未设置 wechatToken', 'text/plain; charset=utf-8')
        return
      }
      const expectedSignature = wechatSignature(token, timestamp, nonce)
      if (!signature || !safeEqual(signature, expectedSignature)) {
        send(403, 'invalid signature', 'text/plain; charset=utf-8')
        return
      }
      if (encrypted) {
        send(200, 'unsupported: 安全模式（AES）未启用，请在后台改用明文模式', 'text/plain; charset=utf-8')
        return
      }
      // 公众号/企业微信后台「服务器配置」校验：签名通过后原样回显 echostr。
      const echostr = url.searchParams.get('echostr')
      if (req.method === 'GET' && echostr !== null) {
        send(200, echostr, 'text/plain; charset=utf-8')
        return
      }
      const { raw } = await readJson(req)
      const text = xmlField(raw, 'Content')
      const chatId = xmlField(raw, 'FromUserName')
      if (!text) {
        send(200, 'success', 'text/plain; charset=utf-8')
        return
      }
      const result = await forwardMessage(config, { provider: 'wechat', chatId, text, raw })
      state.forwarded += result.ok ? 1 : 0
      if (!result.ok) state.lastError = result.error
      const reply = String(result.reply || result.error || '已收到').slice(0, 600)
      send(
        200,
        `<xml><ToUserName><![CDATA[${chatId}]]></ToUserName><FromUserName><![CDATA[${xmlField(raw, 'ToUserName')}]]></FromUserName><CreateTime>${Math.floor(Date.now() / 1000)}</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[${reply}]]></Content></xml>`,
        'application/xml; charset=utf-8',
      )
      return
    }

    if (url.pathname === '/webhook/qq') {
      const { raw, json } = await readJson(req)
      if (json?.op === 13 && json?.d?.plain_token) {
        const secret = config.qqSecretHex || ''
        if (!secret) {
          send(200, { plain_token: json.d.plain_token, signature: '', error: '缺少 qqSecretHex，无法完成 Ed25519 校验' })
          return
        }
        try {
          const key = ed25519PrivateKey(secret)
          const message = Buffer.from(`${json.d.event_ts}${json.d.plain_token}`, 'utf8')
          send(200, { plain_token: json.d.plain_token, signature: sign(null, message, key).toString('hex') })
        } catch (err) {
          send(200, { plain_token: json.d.plain_token, signature: '', error: `qqSecretHex 无效：${String(err.message || err)}` })
        }
        return
      }
      // op=0 事件：先用 Ed25519 公钥（由同一 Secret 派生）校验 X-Signature-Ed25519，
      // 未校验签名的请求一律拒绝，避免伪造事件被转发进工作区。
      const secret = config.qqSecretHex || ''
      if (!secret) {
        state.lastError = '未配置 qqSecretHex：/webhook/qq 拒绝所有事件'
        send(401, { ok: false, error: '未配置 qqSecretHex，无法校验 QQ 事件签名' })
        return
      }
      const signature = String(req.headers['x-signature-ed25519'] || '')
      const timestamp = String(req.headers['x-signature-timestamp'] || '')
      if (!signature || !timestamp) {
        state.lastError = 'QQ 事件缺少 X-Signature-Ed25519 / X-Signature-Timestamp，已拒绝'
        send(401, { ok: false, error: '缺少签名头' })
        return
      }
      let verified = false
      try {
        const publicKey = createPublicKey(ed25519PrivateKey(secret))
        const message = Buffer.from(`${timestamp}${raw}`, 'utf8')
        verified = verify(null, message, publicKey, Buffer.from(signature, 'hex'))
      } catch (err) {
        state.lastError = `QQ 签名校验异常：${String(err.message || err)}`
      }
      if (!verified) {
        state.lastError = 'QQ 事件签名校验失败，已拒绝'
        send(401, { ok: false, error: '签名校验失败' })
        return
      }
      const content = json?.d?.content || ''
      if (!content) {
        send(200, { op: 12 }) // ACK，平台要求 HTTP 回调返回成功
        return
      }
      const result = await forwardMessage(config, { provider: 'qq', chatId: json?.d?.channel_id || json?.d?.guild_id || '', text: content, raw: json })
      state.forwarded += result.ok ? 1 : 0
      if (!result.ok) state.lastError = result.error
      send(200, { op: 12 })
      return
    }

    send(404, { ok: false, error: `未知回调路径 ${url.pathname}` })
  }

  return {
    config: { port, host: bindHost, providers: Object.keys(config.providers || {}) },
    async start() {
      if (server) return { ok: true, alreadyRunning: true }
      server = http.createServer((req, res) => {
        let url
        try {
          url = new URL(req.url || '/', 'http://bridge.local')
        } catch {
          res.writeHead(400).end()
          return
        }
        handle(req, res, url).catch((err) => {
          try {
            res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end(`gateway error: ${String(err.message || err)}`)
          } catch {}
        })
      })
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, bindHost, () => {
          server.off('error', reject)
          resolve()
        })
      })
      state.state = 'running'
      for (const provider of config.providers || []) {
        if (provider === 'telegram' && config.botToken) telegramLoop(state)
      }
      const address = server.address()
      const actualPort = typeof address === 'object' && address ? address.port : port
      logger?.info?.(`[agh-bridge] IM 网关已监听 ${bindHost}:${actualPort}`)
      return { ok: true, port: actualPort, host: bindHost, providers: Object.keys(config.providers || {}) }
    },
    async stop() {
      state.state = 'stopped'
      if (!server) return { ok: true, stopped: false }
      const closing = server
      server = null
      // 先强断保活连接（长轮询/SSE），否则 server.close() 会等在活跃连接上。
      closing.closeAllConnections?.()
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          closing.closeAllConnections?.()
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
      return { running: Boolean(server), state: state.state, lastError: state.lastError, received: state.received, forwarded: state.forwarded, config: this.config }
    },
  }
}

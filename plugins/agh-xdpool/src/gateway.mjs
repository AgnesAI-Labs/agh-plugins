// Local OpenAI-compatible gateway, the port of the source's LAN relay
// (source/src/relay.ts): one listener on 127.0.0.1 answers /v1/models and
// /v1/chat/completions. Pool models go through the same failover adapter the
// host uses; `<vendor>/<model>` goes to an aggregate vendor with the stored key.
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { adapterSpec } from './adapter.mjs'
import { readAggregate, redactKey } from './aggregate.mjs'
import { aggregateVendor } from './catalogs.mjs'
import { recordServed } from './ledger.mjs'
import { readPackageFile } from './assets.mjs'

export const DEFAULT_GATEWAY_PORT = 8791

const runtime = { server: null, port: 0, startedAt: 0 }

function poolRoutes() {
  const example = JSON.parse(readPackageFile('provider.example.json'))
  return example.provider?.routes ?? []
}

function modelList() {
  const rows = []
  for (const route of poolRoutes()) {
    for (const model of route.models ?? []) {
      rows.push({ id: model.id, object: 'model', owned_by: 'xdpool', route: route.route })
    }
  }
  const store = readAggregate().store
  for (const [vendorId, entry] of Object.entries(store.providers)) {
    const vendor = aggregateVendor(vendorId)
    if (!vendor || !Array.isArray(vendor.models)) continue
    for (const model of vendor.models) {
      rows.push({ id: `${vendorId}/${model.id}`, object: 'model', owned_by: vendorId, keys: entry.keys.length })
    }
  }
  return rows
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 8 * 1024 * 1024) {
        reject(new Error('请求体超过 8 MiB，网关拒绝'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch (error) {
        reject(new Error(`请求体不是合法 JSON：${error.message}`))
      }
    })
    req.on('error', reject)
  })
}

async function aggregateStream(res, vendorId, modelId, body) {
  const vendor = aggregateVendor(vendorId)
  if (!vendor) return sendJson(res, 404, { error: { message: `未知聚合厂商 ${vendorId}` } })
  const entry = readAggregate().store.providers[vendorId]
  if (!entry || entry.keys.length === 0) {
    return sendJson(res, 400, { error: { message: `厂商 ${vendorId} 还没有存 key，先用 xdpool_aggregate_add 添加` } })
  }
  const base = String(vendor.baseUrl || '').replace(/\/+$/, '')
  const url = vendor.format === 'anthropic-messages' ? `${base}/messages` : `${base}/chat/completions`
  const attempt = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${entry.keys[0]}` },
    body: JSON.stringify({ ...body, model: modelId, stream: body.stream === true }),
  })
  if (!attempt.ok) {
    const text = await attempt.text().catch(() => '')
    return sendJson(res, 502, {
      error: { message: `${vendorId} 返回 http ${attempt.status}：${redactKey(entry.keys[0])} 无效或已限流 ${text.slice(0, 160)}` },
    })
  }
  res.writeHead(200, {
    'content-type': body.stream === true ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  const reader = attempt.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      res.write(value)
    }
  } finally {
    reader.releaseLock?.()
    res.end()
  }
  recordServed(modelId, vendorId, 'gateway')
}

async function poolStream(res, route, model, body) {
  const instance = adapterSpec.create({ routes: poolRoutes() })
  const controller = new AbortController()
  res.on('close', () => controller.abort())
  const stream = body.stream !== false
  if (stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  }
  let text = ''
  try {
    for await (const event of instance.stream(route, { ...body, model }, { signal: controller.signal })) {
      if (event.type === 'text_delta') {
        text += event.delta
        if (stream) {
          res.write(
            `data: ${JSON.stringify({ id: `chatcmpl-${randomUUID()}`, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { content: event.delta }, finish_reason: null }] })}\n\n`,
          )
        }
      } else if (event.type === 'done' && stream) {
        res.write(`data: ${JSON.stringify({ id: `chatcmpl-${randomUUID()}`, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: {}, finish_reason: event.reason ?? 'stop' }] })}\n\n`)
      }
    }
    if (stream) {
      res.write('data: [DONE]\n\n')
      res.end()
    } else {
      sendJson(res, 200, {
        id: `chatcmpl-${randomUUID()}`,
        object: 'chat.completion',
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      })
    }
  } catch (error) {
    if (!res.headersSent) sendJson(res, 502, { error: { message: error?.message ?? String(error) } })
    else res.end()
  } finally {
    instance.dispose?.()
  }
}

async function handle(req, res) {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
    return sendJson(res, 200, { object: 'list', data: modelList() })
  }
  if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')) {
    const body = await readBody(req)
    const model = typeof body.model === 'string' ? body.model : ''
    if (model === '') return sendJson(res, 400, { error: { message: '缺少 model' } })
    const slash = model.indexOf('/')
    if (slash > 0) return aggregateStream(res, model.slice(0, slash), model.slice(slash + 1), body)
    const route = poolRoutes()[0]?.route ?? 'xdpool'
    return poolStream(res, route, model, body)
  }
  if (req.method === 'GET' && url.pathname === '/v1/pool/status') {
    return sendJson(res, 200, { object: 'xdpool.pool', accounts: modelList().length })
  }
  return sendJson(res, 404, { error: { message: `未知路径 ${url.pathname}` } })
}

export function gatewayStatus() {
  return runtime.server
    ? { running: true, port: runtime.port, startedAt: runtime.startedAt, baseUrl: `http://127.0.0.1:${runtime.port}/v1` }
    : { running: false }
}

export async function startGateway(port = DEFAULT_GATEWAY_PORT) {
  if (runtime.server) return { ...gatewayStatus(), already: true }
  const listener = createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (!res.headersSent) sendJson(res, 500, { error: { message: error?.message ?? String(error) } })
      else res.end()
    })
  })
  await new Promise((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(port, '127.0.0.1', resolve)
  })
  runtime.server = listener
  runtime.port = listener.address().port
  runtime.startedAt = Date.now()
  return gatewayStatus()
}

export async function stopGateway() {
  if (!runtime.server) return { running: false, stopped: false }
  const listener = runtime.server
  runtime.server = null
  await new Promise((resolve) => listener.close(() => resolve()))
  return { running: false, stopped: true }
}

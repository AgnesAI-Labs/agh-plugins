// 余额模型：内置厂商模板、旧字段推导、请求构建与响应解析。
// 与上游同口径：内置模型不入 api.json；旧式 balance/quota 条目按需推导；
// 凭据只来自 AGH 凭据存储；不读环境变量，配置文件里也不存明文密钥。

export const BUILTIN_ID = 'deepseek'

export const TEMPLATES = {
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    provider: 'deepseek',
    currency: 'CNY',
    keyRef: 'DEEPSEEK_API_KEY',
    kind: 'balance',
    balance: { url: 'https://api.deepseek.com/user/balance', auth: 'Bearer {key}', json: { remaining: 'balance_infos[0].total_balance' } },
    response: { balance: 'balance_infos[0].total_balance', currency: 'balance_infos[0].currency' },
    matchIds: ['deepseek'],
  },
  modelgo: {
    id: 'modelgo',
    name: 'ModelGo',
    provider: 'modelgo',
    currency: 'CNY',
    keyRef: 'MODELGO_ACCESS_TOKEN',
    kind: 'balance',
    balance: { url: 'https://modelgo-web-api.modelgo.com/api/openapi/v1/user/balance', auth: 'Bearer {key}', json: { remaining: 'balance' } },
    response: { balance: 'balance', currency: 'currency', items: 'items', itemBalance: 'balance', itemCurrency: 'currency' },
    matchIds: ['modelgo'],
  },
  modelgo_intl: {
    id: 'modelgo_intl',
    name: 'ModelGo（国际）',
    provider: 'modelgo_intl',
    currency: 'USD',
    keyRef: 'MODELGO_INTL_ACCESS_TOKEN',
    kind: 'balance',
    balance: { url: 'https://modelgo-web-api.modelgo.ai/api/openapi/v1/user/balance', auth: 'Bearer {key}', json: { remaining: 'balance' } },
    response: { balance: 'balance', currency: 'currency', items: 'items', itemBalance: 'balance', itemCurrency: 'currency' },
    matchIds: ['modelgo'],
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    provider: 'openrouter',
    currency: 'USD',
    keyRef: 'OPENROUTER_API_KEY',
    kind: 'balance',
    balance: { url: 'https://openrouter.ai/api/v1/credits', auth: 'Bearer {key}', json: { total: 'data.total_credits', used: 'data.total_usage' } },
    response: { total: 'data.total_credits', used: 'data.total_usage', currency: 'USD' },
    matchIds: ['openrouter'],
  },
}

const HEADER_DENY = new Set([
  'host', 'content-length', 'connection', 'transfer-encoding', 'te', 'upgrade',
  'proxy-authorization', 'proxy-connection', 'cookie', 'set-cookie', 'expect',
])

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/* ------------------------------ JSON path ------------------------------ */

export function getPath(obj, pathStr) {
  if (obj === null || obj === undefined) return undefined
  const p = String(pathStr == null ? '' : pathStr).trim()
  if (!p) return undefined
  const tokens = []
  const re = /[^.[\]]+|\[(\d+)\]/g
  let m
  while ((m = re.exec(p))) {
    if (m[1] !== undefined) tokens.push(Number(m[1]))
    else tokens.push(m[0])
  }
  let cur = obj
  for (const t of tokens) {
    if (cur === null || cur === undefined) return undefined
    if (typeof t === 'number') {
      if (!Array.isArray(cur)) return undefined
      cur = cur[t]
    } else {
      if (typeof cur !== 'object') return undefined
      if (!Object.prototype.hasOwnProperty.call(cur, t)) return undefined
      cur = cur[t]
    }
  }
  return cur
}

function numOf(value, scale) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  const s = Number(scale)
  return Number.isFinite(s) && s > 0 ? n * s : n
}

/* ------------------------------ 模板 ------------------------------ */

const SECRET_RE = /\{\{\s*(?:key|secret)\s*\}\}|\{key\}/i

export function usesSecretTemplate(input) {
  if (input === null || input === undefined) return false
  if (typeof input === 'string') return SECRET_RE.test(input)
  if (Array.isArray(input)) return input.some((x) => usesSecretTemplate(x))
  if (typeof input === 'object') return Object.keys(input).some((k) => usesSecretTemplate(input[k]))
  return false
}

export function applyTemplates(input, vars = {}) {
  const key = vars.key == null ? '' : String(vars.key)
  const base = vars.baseUrl == null ? '' : String(vars.baseUrl)
  const model = vars.model == null ? '' : String(vars.model)
  const currency = vars.currency == null ? '' : String(vars.currency)
  let s = input === undefined || input === null ? '' : String(input)
  s = s.replace(/\{\{\s*(key|secret)\s*\}\}/gi, () => key)
  s = s.replace(/\{\{\s*baseUrl\s*\}\}/gi, () => base)
  s = s.replace(/\{\{\s*model\s*\}\}/gi, () => model)
  s = s.replace(/\{\{\s*currency\s*\}\}/gi, () => currency)
  // 不再展开 {{env:NAME}}：模型声明的地址/消息头/请求体不能读宿主环境变量。
  s = s.replace(/\{(key|secret)\}/gi, () => key)
  s = s.replace(/\{(baseUrl|base)\}/gi, () => base)
  s = s.replace(/\{model\}/gi, () => model)
  s = s.replace(/\{currency\}/gi, () => currency)
  return s
}

function originOfUrl(u) {
  try {
    return new URL(u).origin
  } catch {
    return ''
  }
}

function templateOrigins(tpl) {
  const out = new Set()
  const cands = [tpl?.balance?.url, tpl?.request?.url].filter((x) => typeof x === 'string' && x)
  for (const c of cands) {
    const o = originOfUrl(c.replace(/\{[^}]*\}/g, 'x'))
    if (o) out.add(o)
  }
  return out
}

export function assertSafeUrl(u) {
  let parsed
  try {
    parsed = new URL(u)
  } catch {
    throw new Error('无效的请求地址')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('不支持的协议: ' + parsed.protocol)
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'metadata.google.internal' || host === 'metadata.goog' || host === '100.100.100.200') {
    throw new Error('禁止访问云元数据地址')
  }
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])]
    if (a === 169 && b === 254) throw new Error('禁止访问 link-local 地址')
    if (a === 0) throw new Error('禁止访问该地址')
  }
  if (/^fe[89ab][0-9a-f]:/i.test(host)) throw new Error('禁止访问 link-local 地址')
  if (parsed.username || parsed.password) throw new Error('请求地址不允许携带用户名/密码')
  return parsed
}

/* ------------------------------ 模型注册表 ------------------------------ */

function normHeaderList(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    if (item.enabled === false || item.on === false) continue
    const name = String(item.name ?? item.key ?? '').replace(/[\r\n]/g, '').trim()
    if (!name || HEADER_DENY.has(name.toLowerCase())) continue
    out.push({ name: name.slice(0, 128), value: String(item.value ?? '').replace(/[\r\n]/g, '').slice(0, 4000) })
    if (out.length >= 40) break
  }
  return out
}

function normQueryList(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    if (item.enabled === false || item.on === false) continue
    const name = String(item.name ?? item.key ?? '').trim()
    if (!name) continue
    out.push({ name, value: item.value == null ? '' : String(item.value) })
  }
  return out
}

// 旧模型（balance/quota 字段）→ 请求。与 upstream deriveLegacyRequest 同口径。
export function deriveLegacyRequest(model) {
  const m = isObj(model) ? model : {}
  const b = isObj(m.balance) ? m.balance : {}
  const q = isObj(m.quota) ? m.quota : {}
  const src = typeof b.url === 'string' && b.url.trim() ? b : q
  const url = String(src.url || '').trim()
  const auth = typeof src.auth === 'string' ? src.auth : src === b && m.keyRef ? 'Bearer {key}' : ''
  const headers = auth === '' ? [] : [{ name: 'Authorization', value: auth }]
  const bodyRaw = src.body !== undefined && src.body !== null && String(src.body) !== '' ? String(src.body) : ''
  return {
    method: String(src.method || 'GET').toUpperCase(),
    url,
    headers,
    query: [],
    bodyType: bodyRaw ? 'json' : 'none',
    body: bodyRaw,
    timeoutMs: 15000,
    redirect: 'error',
    derivedFromLegacy: true,
  }
}

export function deriveLegacyResponse(model) {
  const m = isObj(model) ? model : {}
  const b = isObj(m.balance) ? m.balance : {}
  const j = isObj(b.json) ? b.json : {}
  const out = {}
  if (j.remaining) out.balance = String(j.remaining).slice(0, 300)
  if (j.total) out.total = String(j.total).slice(0, 300)
  if (j.used) out.used = String(j.used).slice(0, 300)
  if (j.scale !== undefined && Number(j.scale) > 0) out.scale = Number(j.scale)
  if (m.currency) out.currency = String(m.currency)
  return out
}

export function normalizeModel(raw, registry) {
  const m = isObj(raw) ? { ...raw } : {}
  const tpl = TEMPLATES[m.template] || TEMPLATES[m.provider] || null
  if (tpl && !isObj(m.request)) {
    m.request = {
      method: 'GET',
      url: tpl.balance.url,
      headers: tpl.balance.auth ? [{ name: 'Authorization', value: tpl.balance.auth }] : [],
      query: [],
      bodyType: 'none',
      body: '',
      timeoutMs: 15000,
      derivedFromLegacy: true,
    }
  }
  if (!isObj(m.request) && (isObj(m.balance) || isObj(m.quota))) {
    m.request = deriveLegacyRequest({ ...m, keyRef: m.keyRef || tpl?.keyRef })
    m.response = isObj(m.response) ? m.response : deriveLegacyResponse(m)
  }
  if (!isObj(m.request)) return null
  m.response = isObj(m.response) ? m.response : isObj(tpl?.response) ? tpl.response : {}
  m.currency = String(m.currency || tpl?.currency || 'CNY').toUpperCase()
  m.kind = m.kind === 'quota' ? 'quota' : 'balance'
  m.keyRef = String(m.keyRef || tpl?.keyRef || '')
  m.label = String(m.label || m.name || tpl?.name || m.id || '(未命名)')
  m.template = tpl ? (tpl.id || '') : ''
  return m
}

export function allModels(registry) {
  const custom = Array.isArray(registry?.models) ? registry.models : []
  const out = [normalizeModel({ ...TEMPLATES.deepseek, id: BUILTIN_ID, builtin: true }, registry)]
  for (const raw of custom) {
    if (!raw || typeof raw !== 'object') continue
    if (String(raw.id || '') === BUILTIN_ID) continue
    const model = normalizeModel(raw, registry)
    if (model) out.push(model)
  }
  return out.filter(Boolean)
}

/* ------------------------------ 凭据 ------------------------------ */

export const KEY_SOURCES = 'AGH 凭据存储（ctx.credentials.resolve）；插件不读环境变量，配置文件也不保存明文密钥'

export async function resolveKey(model, tpl, ctx) {
  const ref = String(model?.keyRef || tpl?.keyRef || '')
  if (!ref) return { key: '', code: 'NO_KEY_REF', error: '该模型没有声明 keyRef，无法解析凭据' }
  let value = ''
  try {
    if (ctx && typeof ctx.credentials?.resolve === 'function') {
      const cred = await ctx.credentials.resolve(ref)
      value = cred && cred.value ? String(cred.value) : ''
    }
  } catch {
    value = ''
  }
  if (!value) return { key: '', code: 'NO_KEY', error: `未配置凭据 ${ref}（在 AGH 凭据里添加后重试；插件不读环境变量）` }
  return { key: value, code: '', error: '' }
}

// 凭据只发给模板声明的端点；自建网关需显式 allowCustomHost。
export function credentialMayGoTo(model, tpl, url) {
  const origin = originOfUrl(url)
  if (!origin) return false
  if (tpl && templateOrigins(tpl).has(origin)) return true
  return Boolean(tpl && templateOrigins(tpl).size === 0) || model?.allowCustomHost === true
}

/* ------------------------------ 请求构建 ------------------------------ */

export function buildRequest(model, { key } = {}) {
  const raw = isObj(model?.request) ? model.request : {}
  const method = String(raw.method || 'GET').toUpperCase()
  const vars = {
    key,
    model: String(model?.id || ''),
    currency: String(model?.currency || 'CNY'),
    baseUrl: String(model?.baseUrl || ''),
  }
  const urlText = applyTemplates(raw.url, vars).trim()
  if (!urlText) throw new Error('该余额模型没有可用的请求地址')
  const target = assertSafeUrl(urlText)
  for (const { name, value } of normQueryList(raw.query)) {
    target.searchParams.set(name, value === '' ? '' : applyTemplates(value, vars))
  }
  const headers = {}
  for (const { name, value } of normHeaderList(raw.headers)) headers[name] = applyTemplates(value, vars)
  let body
  const bodyType = String(raw.bodyType || (raw.body ? 'json' : 'none'))
  if (bodyType !== 'none' && method !== 'GET' && method !== 'HEAD' && raw.body !== undefined && raw.body !== null && raw.body !== '') {
    const rendered = applyTemplates(typeof raw.body === 'string' ? raw.body : JSON.stringify(raw.body), vars)
    if (bodyType === 'form') {
      const params = new URLSearchParams()
      try {
        const parsed = JSON.parse(rendered)
        if (isObj(parsed)) for (const [k, v] of Object.entries(parsed)) params.set(k, String(v))
        else params.set('data', rendered)
      } catch {
        for (const part of rendered.split('&')) {
          if (!part) continue
          const eq = part.indexOf('=')
          if (eq > 0) params.set(decodeURIComponent(part.slice(0, eq)), decodeURIComponent(part.slice(eq + 1)))
        }
      }
      body = params.toString()
      if (!headers['Content-Type'] && !headers['content-type']) headers['Content-Type'] = 'application/x-www-form-urlencoded'
    } else {
      body = rendered
      if (bodyType === 'json' && !headers['Content-Type'] && !headers['content-type']) headers['Content-Type'] = 'application/json'
    }
  }
  // 密钥模板出现在 URL / 查询串 / 消息头 / 请求体任一处，都必须显式授权才发送。
  const secretTouched =
    usesSecretTemplate(raw.url) || usesSecretTemplate(raw.headers) || usesSecretTemplate(raw.query) || usesSecretTemplate(raw.body)
  if (secretTouched && raw.sendCredentials !== true && raw.derivedFromLegacy !== true) {
    throw new Error('该模型在地址/查询串/消息头/请求体里引用了密钥模板，但未开启「随请求发送凭据」，为安全起见不发送请求')
  }
  const tmo = Number(raw.timeoutMs)
  return {
    method,
    url: target.toString(),
    headers,
    body,
    timeoutMs: Number.isFinite(tmo) && tmo > 0 ? Math.min(120000, Math.max(100, Math.round(tmo))) : 15000,
    secretTouched,
  }
}

/* ------------------------------ 响应解析 ------------------------------ */

function parseItems(data, resp) {
  const path = String(resp.items || '').trim()
  if (!path) return null
  const rows = getPath(data, path)
  if (!Array.isArray(rows)) return null
  const balanceField = String(resp.itemBalance || 'balance')
  const currencyField = String(resp.itemCurrency || 'currency')
  const out = []
  for (const row of rows) {
    const amount = numOf(getPath(row, balanceField), resp.scale)
    if (amount === null) continue
    out.push({ amount, currency: String(getPath(row, currencyField) ?? '').toUpperCase(), raw: row })
  }
  return out.length ? out : null
}

export function parseBalance(data, model) {
  const resp = isObj(model?.response) ? model.response : {}
  const fallbackCurrency = String(model?.currency || 'CNY').toUpperCase()
  const get = (p) => (p ? getPath(data, p) : undefined)
  const items = parseItems(data, resp)
  let remaining = resp.balance ? numOf(get(resp.balance), resp.scale) : null
  const total = resp.total ? numOf(get(resp.total), resp.scale) : null
  let used = resp.used ? numOf(get(resp.used), resp.scale) : null
  if (remaining === null && total !== null) remaining = total - (used || 0)
  let currency = resp.currency ? String(get(resp.currency) ?? '').toUpperCase() : ''
  if (!currency && items && items.length) currency = items[0].currency
  if (!currency) currency = fallbackCurrency

  // DeepSeek 原生长相：balance_infos 多币种列表，优先于单值字段。
  const balances = []
  const infos = data && typeof data === 'object' ? data.balance_infos : null
  if (Array.isArray(infos)) {
    for (const it of infos) {
      if (!isObj(it)) continue
      const amount = numOf(it.total_balance ?? it.balance ?? it.remaining, resp.scale)
      if (amount === null) continue
      balances.push({ amount, currency: String(it.currency || fallbackCurrency).toUpperCase() })
    }
  }
  if (remaining === null && balances.length) {
    remaining = balances[0].amount
    currency = balances[0].currency
  }
  if (remaining === null && items && items.length) {
    remaining = items[0].amount
    currency = items[0].currency || currency
  }

  if (model?.kind === 'quota') {
    const windowsPath = String(resp.windows || 'windows').trim()
    const rows = getPath(data, windowsPath)
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new Error('额度模型没有返回 windows 列表（检查 response.windows 的 JSON 路径）')
    }
    return {
      kind: 'quota',
      windows: rows.filter(isObj).map((row) => ({
        name: String(row.name ?? row.label ?? row.window ?? '额度'),
        percent: numOf(row.percent ?? row.usage_percent ?? row.used_percent, 1),
        resetAt: row.reset_at ?? row.resetAt ?? row.reset ?? null,
      })),
    }
  }

  if (remaining === null) {
    throw new Error('响应里没找到配置的余额字段（检查 response 的 JSON 路径）')
  }
  return {
    kind: 'balance',
    remaining,
    currency: currency || fallbackCurrency,
    total,
    used,
    items,
    balances: balances.length ? balances : [{ amount: remaining, currency: currency || fallbackCurrency }],
  }
}

export async function executeBalance(model, ctx) {
  const tpl = model.template ? TEMPLATES[model.template] : null
  const { key, code, error } = await resolveKey(model, tpl, ctx)
  const needsKey = usesSecretTemplate(isObj(model.request) ? model.request : {})
  if (needsKey && !key) throw new Error(`${error || '缺少凭据'}（${code || 'NO_KEY'}）`)
  const req = buildRequest(model, { key })
  if (key && req.secretTouched && !credentialMayGoTo(model, tpl || { balance: { url: model.request.url } }, req.url)) {
    throw new Error(`该地址不是 ${model.label} 的内置端点，已拒绝把凭据发出去；自建网关需在该模型上设置 allowCustomHost: true`)
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), req.timeoutMs)
  try {
    const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, redirect: 'error', signal: controller.signal })
    const textBody = await res.text()
    if (!res.ok) throw new Error(`余额接口返回 HTTP ${res.status} ${res.statusText}`.trim() + (textBody ? `\n响应片段: ${textBody.slice(0, 300)}` : ''))
    let payload
    try {
      payload = JSON.parse(textBody)
    } catch {
      throw new Error('余额接口返回的不是 JSON\n响应片段: ' + textBody.slice(0, 300))
    }
    return parseBalance(payload, model)
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error(`余额请求超时（${req.timeoutMs}ms）`)
    throw err
  } finally {
    clearTimeout(timer)
  }
}

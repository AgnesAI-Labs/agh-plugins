/**
 * Upstream calls and credential loading for the WorkBuddy gateway.
 *
 * Base URLs and wire paths come from the source plugin (`upstream.ts`,
 * `image-gen.ts`, `video-gen.ts`):
 *   catalogue  {billing}/v3/config
 *   chat       {chat}/v2/chat/completions
 *   image      {chat}/v2/images/generations, {chat}/v2/images/edits
 *   video      {chat}/v2/videos/generations, {chat}/v2/videos/tasks
 *
 * cn chat https://copilot.tencent.com · cn billing https://www.codebuddy.cn
 * global   https://www.workbuddy.ai
 *
 * Credentials: WORKBUDDY_CN_TOKEN / WORKBUDDY_GLOBAL_TOKEN (WORKBUDDY_TOKEN fallback) or a
 * plugin-scoped token file under <AGH_HOME>/agh-connect-workbuddy/tokens/. No token is ever
 * printed, and every request failure becomes readable text.
 */

import { readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveHome } from './state.mjs'
import { adoptDesktopCredential } from './desktop-auth.mjs'

const DEFAULT_GATEWAY = {
  cn: { chat: 'https://copilot.tencent.com', billing: 'https://www.codebuddy.cn' },
  global: { chat: 'https://www.workbuddy.ai', billing: 'https://www.workbuddy.ai' },
}

/** Base URLs, overridable per region for a local protocol stub (WORKBUDDY_CN_BASE / WORKBUDDY_GLOBAL_BASE). */
export function gatewayFor(region) {
  const key = region === "global" ? "WORKBUDDY_GLOBAL_BASE" : "WORKBUDDY_CN_BASE"
  const override = (process.env[key] || "").trim()
  if (override !== "") return { chat: override, billing: override }
  return DEFAULT_GATEWAY[region === "global" ? "global" : "cn"]
}

export const GATEWAY = new Proxy(DEFAULT_GATEWAY, {
  get(target, property) {
    if (property === "cn" || property === "global") return gatewayFor(property)
    return target[property]
  },
})

export const MEDIA_PATHS = {
  imageGenerate: '/v2/images/generations',
  imageEdit: '/v2/images/edits',
  videoGenerate: '/v2/videos/generations',
  videoTasks: '/v2/videos/tasks',
}

const DEFAULT_TIMEOUT_MS = 120_000

/** Plugin-scoped token file: <AGH_HOME>/agh-connect-workbuddy/tokens/<region>[.<account>].json */
export function tokenPath(home, region, accountId) {
  const dir = join(home, 'agh-connect-workbuddy', 'tokens')
  return join(dir, accountId ? `${region}.${accountId}.json` : `${region}.json`)
}

/** Account chosen by workbuddy_pool_rotate, if any. */
export function activeAccount(home, region) {
  try {
    const parsed = JSON.parse(readFileSync(join(home, `agh-connect-workbuddy/active.${region === 'global' ? 'global' : 'cn'}.json`), 'utf8'))
    return typeof parsed.accountId === 'string' ? parsed.accountId : null
  } catch {
    return null
  }
}

function tokenFromFile(home, region) {
  const preferred = activeAccount(home, region)
  const paths = preferred ? [tokenPath(home, region, preferred), tokenPath(home, region)] : [tokenPath(home, region)]
  for (const path of paths) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (typeof parsed.accessToken === 'string' && parsed.accessToken !== '') return { token: parsed.accessToken, file: path, accountId: parsed.accountId ?? preferred ?? null }
    } catch {
      // try the next plugin-scoped file
    }
  }
  return { token: null, file: null, accountId: preferred ?? null }
}

/** Credential for one region: environment first, then the plugin-scoped token file. */
export function loadCredential(region, dir) {
  const home = resolveHome()
  const preferred = activeAccount(home, region)
  // An explicitly selected account wins over the environment token, mirroring an
  // explicit session selection in the source; otherwise the env token comes first.
  if (preferred) {
    try {
      const parsed = JSON.parse(readFileSync(tokenPath(home, region, preferred), 'utf8'))
      if (typeof parsed.accessToken === 'string' && parsed.accessToken !== '') {
        return { token: parsed.accessToken, home, file: `agh-connect-workbuddy/tokens/${region}.${preferred}.json`, accountId: preferred }
      }
    } catch {
      // fall through to the env token or the default store
    }
  }
  const key = region === 'global' ? 'WORKBUDDY_GLOBAL_TOKEN' : 'WORKBUDDY_CN_TOKEN'
  const fromEnv = (process.env[key] || process.env.WORKBUDDY_TOKEN || '').trim()
  if (fromEnv !== '') return { token: fromEnv, home, file: `env:${key}`, accountId: preferred }
  const stored = tokenFromFile(home, region)
  if (stored.token) return { token: stored.token, home, file: stored.file ? 'agh-connect-workbuddy/tokens/' + stored.file.split('/').pop() : null, accountId: stored.accountId }
  // Desktop-login adoption is opt-in: the package never reads another application state by default.
  const desktop = process.env.WORKBUDDY_USE_DESKTOP_LOGIN === '1' ? adoptDesktopCredential(region) : null
  if (desktop) return { token: desktop.token, home, file: desktop.file, accountId: preferred, desktop: true }
  return { token: null, home, file: null, accountId: preferred }
}

const LOGIN_HINT =
  '没有可用的 WorkBuddy 凭据：请设置 WORKBUDDY_CN_TOKEN / WORKBUDDY_GLOBAL_TOKEN（或 WORKBUDDY_TOKEN），' +
  '或把 token 写入 <AGH_HOME>/agh-connect-workbuddy/tokens/<region>.json 的 accessToken 字段。'

export async function gatewayFetch(url, { token, method = 'GET', body, region = 'cn', timeoutMs = DEFAULT_TIMEOUT_MS, accept = 'application/json' } = {}) {
  if (!token) return { ok: false, status: 0, text: LOGIN_HINT }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      method,
      headers: {
        accept,
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        origin: region === 'cn' ? 'https://www.codebuddy.cn' : 'https://www.workbuddy.ai',
        referer: region === 'cn' ? 'https://www.codebuddy.cn/' : 'https://www.workbuddy.ai/',
        'user-agent': 'WorkBuddy/5.43.12',
        'x-domain': region === 'cn' ? 'codebuddy.cn' : 'workbuddy.ai',
        'x-product': 'workbuddy',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    })
    const text = await response.text()
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        text:
          `上游返回 ${response.status}。` +
          (response.status === 401 || response.status === 403 ? ' token 可能已过期：请更新 WORKBUDDY_CN_TOKEN / WORKBUDDY_GLOBAL_TOKEN 或插件 token 文件。' : ' 上游目前拒绝该请求，稍后再试。') +
          (text ? ` 响应：${text.slice(0, 300)}` : ''),
      }
    }
    return { ok: true, status: response.status, text }
  } catch (cause) {
    const aborted = cause && cause.name === 'AbortError'
    return {
      ok: false,
      status: 0,
      text: aborted
        ? `请求在 ${Math.round(timeoutMs / 1000)} 秒后超时；上游没有在时限内回应。`
        : `无法连接上游（${cause && cause.message ? cause.message : '网络不可达'}）。请确认本机网络能访问该区域网关。`,
    }
  } finally {
    clearTimeout(timer)
  }
}

export function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

export function regionOf(value) {
  return value === 'global' ? 'global' : 'cn'
}

/**
 * Every credential this package can try for a region, most-preferred first:
 * the active account, the environment token, then any other token files.
 */
export function credentialCandidates(region) {
  const home = resolveHome()
  const out = []
  const seen = new Set()
  const push = (entry) => {
    if (!entry || typeof entry.token !== 'string' || entry.token === '') return
    if (seen.has(entry.token)) return
    seen.add(entry.token)
    out.push(entry)
  }
  push(loadCredential(region))
  const preferred = activeAccount(home, region)
  try {
    const dir = join(home, 'agh-connect-workbuddy', 'tokens')
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(`${region}`) || !name.endsWith('.json')) continue
      const accountId = name === `${region}.json` ? null : name.slice(region.length + 1, -5)
      try {
        const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8'))
        if (typeof parsed.accessToken === 'string') push({ token: parsed.accessToken, accountId: accountId ?? parsed.accountId ?? null, file: `agh-connect-workbuddy/tokens/${name}` })
      } catch {}
    }
  } catch {}
  return out
}

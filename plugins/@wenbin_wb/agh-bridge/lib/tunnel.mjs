// Cloudflare 隧道监督器：定位/安装 cloudflared、启动临时隧道或 token 隧道、
// 解析公网 URL、异常退出后退避重启、停止时清理进程组。
//
// 忠实于上游行为的两点：
//   1) 端口参数（--protocol / --edge-ip-version / --region）只在探测过该能力后
//      才下发。cloudflared 对未知参数是致命错误（Incorrect Usage），因此调用方
//      未显式声明 supported 时一律不下发任何可选参数。
//   2) 临时隧道 URL 只从进程输出里解析，不做拼接猜测；解析不到就报错并给出
//      原始输出片段，便于排查。

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const QUICK_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i
const MAX_OUTPUT = 64 * 1024

export function locateCloudflared({ env = process.env, candidates = [] } = {}) {
  const explicit = typeof env.AGH_BRIDGE_CLOUDFLARED === 'string' ? env.AGH_BRIDGE_CLOUDFLARED.trim() : ''
  const list = [
    ...candidates,
    explicit,
    process.platform === 'win32' ? '' : '/usr/local/bin/cloudflared',
    process.platform === 'win32' ? '' : '/usr/bin/cloudflared',
    process.platform === 'win32' ? '' : '/opt/homebrew/bin/cloudflared',
    join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'),
  ].filter(Boolean)
  for (const path of list) {
    if (existsSync(path)) return { bin: path, source: path === explicit ? 'env' : 'path' }
  }
  return { bin: null, source: 'missing' }
}

export function buildNetworkArgs(supported = {}, requested = {}) {
  const flags = []
  const notes = []
  const support = supported && typeof supported === 'object' ? supported : {}
  const push = (name, value) => {
    if (value === undefined || value === null || value === '') return
    if (support[name] !== true) {
      notes.push(`${name} 未探测通过，已跳过`)
      return
    }
    flags.push(`--${name}`, String(value))
  }
  push('protocol', requested.protocol)
  push('edge-ip-version', requested.edgeIpVersion)
  push('region', requested.region)
  return { args: flags, notes }
}

export function createTunnelSupervisor({
  bin = 'cloudflared',
  origin,
  mode = 'quick',
  token = '',
  protocol = '',
  edgeIpVersion = '',
  region = '',
  supported = {},
  maxRestarts = 5,
  logger = console,
} = {}) {
  let child = null
  let state = 'stopped'
  let publicUrl = null
  let restarts = 0
  let lastError = null
  let output = ''
  let intentionalStop = false
  const listeners = new Set()

  function record(chunk) {
    const text = chunk.toString('utf8')
    output = (output + text).slice(-MAX_OUTPUT)
    if (!publicUrl) {
      const match = text.match(QUICK_URL_RE)
      if (match) {
        publicUrl = match[0]
        state = 'running'
        emit()
      }
    }
  }

  function emit() {
    const snapshot = status()
    for (const listener of listeners) {
      try {
        listener(snapshot)
      } catch {}
    }
  }

  function status() {
    return {
      state,
      mode,
      origin,
      publicUrl,
      restarts,
      pid: child?.pid || null,
      lastError,
      outputTail: output.slice(-2000),
    }
  }

  function start() {
    if (child) return { ok: true, alreadyRunning: true, status: status() }
    if (!origin) return { ok: false, error: '缺少 origin：先启动本地代理再开隧道' }
    if (mode === 'token' && !token) return { ok: false, error: 'token 模式需要 Cloudflare 隧道 token' }

    const network = buildNetworkArgs(supported, { protocol, edgeIpVersion, region })
    const command = mode === 'token' ? 'tunnel' : 'tunnel'
    const args =
      mode === 'token'
        ? [command, 'run', '--token', String(token), ...network.args]
        : [command, '--url', String(origin), '--no-autoupdate', ...network.args]

    intentionalStop = false
    state = 'connecting'
    child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
    child.stdout.on('data', record)
    child.stderr.on('data', record)
    child.on('error', (err) => {
      lastError = String(err.message || err)
      state = 'failed'
      child = null
      emit()
    })
    child.on('exit', (code, signal) => {
      const wasIntentional = intentionalStop
      child = null
      if (wasIntentional) {
        state = 'stopped'
        emit()
        return
      }
      lastError = `cloudflared 退出（code=${code ?? 'null'} signal=${signal || 'none'}）`
      if (restarts >= maxRestarts) {
        state = 'failed'
        emit()
        return
      }
      restarts += 1
      state = 'restarting'
      emit()
      setTimeout(() => {
        if (!intentionalStop) {
          try {
            start()
          } catch (err) {
            lastError = String(err.message || err)
            state = 'failed'
          }
        }
      }, Math.min(30000, 1000 * 2 ** (restarts - 1))).unref?.()
    })
    // 临时隧道 30s 内拿不到 URL 视为失败，避免静默挂起。
    if (mode !== 'token') {
      setTimeout(() => {
        if (child && !publicUrl && state === 'connecting') {
          state = 'failed'
          lastError = lastError || '30 秒内未从 cloudflared 输出解析到 trycloudflare.com 地址'
          emit()
        }
      }, 30000).unref?.()
    } else {
      state = 'running'
    }
    emit()
    return { ok: true, status: status(), networkNotes: network.notes }
  }

  function stop() {
    intentionalStop = true
    for (const key of ['SIGTERM']) {
      if (child?.pid) {
        try {
          if (process.platform === 'win32') child.kill(key)
          else process.kill(-child.pid, key)
        } catch {
          try {
            child.kill(key)
          } catch {}
        }
      }
    }
    child = null
    publicUrl = null
    state = 'stopped'
    restarts = 0
    emit()
    return { ok: true, stopped: true }
  }

  return { start, stop, status, on: (fn) => (listeners.add(fn), () => listeners.delete(fn)) }
}

export function normalizeTunnelUrl(input) {
  const raw = String(input || '').trim()
  if (!raw) return { ok: false, error: '空 URL' }
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return { ok: false, error: `不是合法 URL：${raw}` }
  }
  if (!/^https?:$/.test(parsed.protocol)) return { ok: false, error: '只接受 http/https 隧道地址' }
  const host = parsed.hostname.toLowerCase()
  const isQuick = host.endsWith('.trycloudflare.com')
  return {
    ok: true,
    origin: parsed.origin,
    host,
    isQuickTunnel: isQuick,
    mobileHint: `在手机浏览器打开 ${parsed.origin} ，首次会要求输入访问凭据。`,
  }
}

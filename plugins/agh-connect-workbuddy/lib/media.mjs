/**
 * Result delivery for generated media.
 *
 * The source tools hand back a downloaded file path, not a bare remote URL, so a
 * later request cannot silently expire. This module fetches the upstream URL
 * once, writes it under the plugin directory and returns the path.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'

const MAX_BYTES = 200 * 1024 * 1024

function extensionFor(url, contentType) {
  const fromType = typeof contentType === 'string' ? contentType.split(';')[0].trim().toLowerCase() : ''
  if (fromType === 'image/png') return '.png'
  if (fromType === 'image/jpeg') return '.jpg'
  if (fromType === 'image/webp') return '.webp'
  if (fromType === 'video/mp4') return '.mp4'
  if (fromType === 'video/webm') return '.webm'
  try {
    const guess = extname(new URL(url).pathname)
    if (/^\.[a-z0-9]{2,5}$/iu.test(guess)) return guess.toLowerCase()
  } catch {
    // not a URL we can parse
  }
  return ''
}

export async function downloadResult(home, url, kind, timeoutMs = 180_000) {
  if (typeof url !== 'string' || !/^https?:\/\//iu.test(url)) return { ok: false, text: '上游没有返回可下载的地址。' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (!response.ok) return { ok: false, text: `下载结果失败：HTTP ${response.status}` }
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.byteLength === 0) return { ok: false, text: '下载结果为空。' }
    if (buffer.byteLength > MAX_BYTES) return { ok: false, text: `结果超过 ${MAX_BYTES / 1024 / 1024} MiB 上限，未保存。` }
    const directory = join(home, 'agh-connect-workbuddy', 'media')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const name = `${kind}-${Date.now()}${extensionFor(url, response.headers.get('content-type'))}`
    const path = join(directory, name)
    writeFileSync(path, buffer, { mode: 0o600 })
    return { ok: true, path, bytes: buffer.byteLength }
  } catch (cause) {
    const aborted = cause && cause.name === 'AbortError'
    return {
      ok: false,
      text: aborted
        ? `下载在 ${Math.round(timeoutMs / 1000)} 秒后超时。`
        : `下载结果失败：${cause && cause.message ? cause.message : '网络不可达'}`,
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Pick a media model for a region, mirroring the source fallback: a pinned model
 * wins; otherwise the first catalogue entry whose id, name or tags mention the
 * requested kind. Returns { ok, model } or { ok:false, text }.
 */
export async function pickMediaModel(region, token, kind) {
  const { gatewayFetch, parseJson, GATEWAY } = await import('./upstream.mjs')
  const result = await gatewayFetch(`${GATEWAY[region === 'global' ? 'global' : 'cn'].billing}/v3/config`, { token, region: region === 'global' ? 'global' : 'cn', timeoutMs: 20_000 })
  if (!result.ok) return { ok: false, text: result.text }
  const config = parseJson(result.text)
  const buckets = []
  if (config && typeof config === 'object') {
    for (const key of ['models', 'image', 'video', 'media']) {
      const value = config[key]
      if (Array.isArray(value)) buckets.push(value)
      else if (value && Array.isArray(value.models)) buckets.push(value.models)
    }
    if (config.data && Array.isArray(config.data.models)) buckets.push(config.data.models)
  }
  const rows = buckets.flat().filter((row) => row && typeof row === 'object')
  const wanted = String(kind).toLowerCase()
  const match = rows.find((row) => {
    const blob = [row.id, row.model, row.name, row.displayName, Array.isArray(row.tags) ? row.tags.join(' ') : row.tags]
      .filter((value) => typeof value === 'string')
      .join(' ')
      .toLowerCase()
    return blob.includes(wanted)
  })
  if (!match) return { ok: false, text: `上游目录没有 ${kind} 模型；请显式传入 model。` }
  return { ok: true, model: String(match.id ?? match.model ?? match.name) }
}

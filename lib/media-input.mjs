/**
 * Reference inputs for media generation.
 *
 * The upstream rejects raw links: the source tools turn local paths, `file://`
 * and `http(s)` references into data URLs before submitting. This module does
 * the same, with a size cap and a timeout, and refuses anything it cannot read
 * instead of forwarding a URL the gateway will reject after charging credits.
 */

import { readFileSync } from 'node:fs'

const MAX_BYTES = 20 * 1024 * 1024
const FETCH_TIMEOUT_MS = 30_000

function mimeFor(pathOrType) {
  const lower = String(pathOrType).toLowerCase()
  if (lower.includes('png')) return 'image/png'
  if (lower.includes('webp')) return 'image/webp'
  if (lower.includes('gif')) return 'image/gif'
  if (lower.includes('mp4')) return 'video/mp4'
  if (lower.includes('webm')) return 'video/webm'
  if (lower.includes('wav')) return 'audio/wav'
  if (lower.includes('mp3') || lower.includes('mpeg')) return 'audio/mpeg'
  return 'image/jpeg'
}

/** Convert one reference to a data URL; returns { ok, dataUrl } or { ok:false, text }. */
export async function toDataUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return { ok: false, text: '参考输入为空。' }
  const raw = value.trim()
  if (/^data:/iu.test(raw)) {
    if (raw.length > MAX_BYTES * 1.4) return { ok: false, text: '参考数据超过 20 MiB 上限。' }
    return { ok: true, dataUrl: raw }
  }
  if (/^https?:\/\//iu.test(raw)) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    try {
      const response = await fetch(raw, { signal: controller.signal })
      if (!response.ok) return { ok: false, text: `下载参考输入失败：HTTP ${response.status}` }
      const buffer = Buffer.from(await response.arrayBuffer())
      if (buffer.byteLength === 0) return { ok: false, text: '参考输入为空。' }
      if (buffer.byteLength > MAX_BYTES) return { ok: false, text: '参考输入超过 20 MiB 上限。' }
      const mime = mimeFor(response.headers.get('content-type') || raw)
      return { ok: true, dataUrl: `data:${mime};base64,${buffer.toString('base64')}` }
    } catch (cause) {
      const aborted = cause && cause.name === 'AbortError'
      return { ok: false, text: aborted ? '下载参考输入超时。' : `下载参考输入失败：${cause && cause.message ? cause.message : '网络不可达'}` }
    } finally {
      clearTimeout(timer)
    }
  }
  const path = raw.startsWith('file://') ? raw.slice('file://'.length) : raw
  if (path.startsWith('/')) {
    try {
      const buffer = readFileSync(path)
      if (buffer.byteLength > MAX_BYTES) return { ok: false, text: '参考文件超过 20 MiB 上限。' }
      return { ok: true, dataUrl: `data:${mimeFor(path)};base64,${buffer.toString('base64')}` }
    } catch (cause) {
      return { ok: false, text: `读取参考文件失败：${cause.message}` }
    }
  }
  return { ok: false, text: '参考输入必须是 data URL、http(s) 地址或本地绝对路径。' }
}

/** Convert a list of references, stopping at the first failure. */
export async function toDataUrls(values) {
  const out = []
  for (const value of values) {
    const converted = await toDataUrl(value)
    if (!converted.ok) return converted
    out.push(converted.dataUrl)
  }
  return { ok: true, dataUrls: out }
}

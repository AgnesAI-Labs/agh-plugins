import { mkdir, stat } from 'node:fs/promises'
import path from 'node:path'

export function resolveInside(workspace, value, fallback) {
  const raw = typeof value === 'string' && value.trim() ? value.trim() : fallback
  if (!raw) throw new Error('缺少路径参数')
  const root = path.resolve(workspace)
  const target = path.resolve(root, raw)
  const rel = path.relative(root, target)
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`路径必须位于当前工作目录内：${raw}`)
  }
  return target
}

export async function isFile(file) {
  try {
    return (await stat(file)).isFile()
  } catch {
    return false
  }
}

export async function ensureDir(dir) {
  await mkdir(dir, { recursive: true })
}

export function toPosix(p) {
  return p.split(path.sep).join('/')
}

export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function stringList(value) {
  if (Array.isArray(value)) return value.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
  if (typeof value === 'string' && value.trim()) {
    return value
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean)
  }
  return []
}

export function clampTimeout(value, fallback) {
  const ms = value === undefined ? fallback : Number(value)
  if (!Number.isInteger(ms) || ms < 1 || ms > 900_000) throw new Error('timeoutMs 必须是 1–900000 的整数')
  return ms
}

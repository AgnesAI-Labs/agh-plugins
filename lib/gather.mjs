// Evidence capture: http(s) URLs and workspace files.
//
// No silent network: a URL capture is one bounded GET with a timeout and a byte
// cap; a workspace path is resolved against the workspace root and refuses to
// escape it. Both report honestly whether the bytes came from the origin.
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'

export class CaptureError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'CaptureError'
    this.code = code
  }
}

const BLOCKED_HOSTS = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'metadata.google.internal'])

function isPrivateIpv4(host) {
  const parts = host.split('.').map((part) => Number(part))
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false
  const [a, b] = parts
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  )
}

export function ssrfViolationForUrl(url) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return 'origin is not a parseable absolute URL'
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `origin protocol ${parsed.protocol} is not supported (only http and https are captured)`
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  if (BLOCKED_HOSTS.has(host) || host.endsWith('.local') || host.endsWith('.internal')) {
    return `origin host ${host} is a local/private name and is not fetched`
  }
  if (/^\d+\.\d+\.\d+\.\d+$/u.test(host) && isPrivateIpv4(host)) {
    return `origin host ${host} is a private address and is not fetched`
  }
  if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) {
    return `origin host ${host} is a private address and is not fetched`
  }
  return null
}

export function isUrlOrigin(origin) {
  return /^https?:\/\//iu.test(String(origin ?? ''))
}

function decodeBody(buffer, contentType) {
  const type = String(contentType ?? '').toLowerCase()
  const kind = type.includes('html') || type.includes('xml') ? 'html' : 'text'
  return { content: buffer.toString('utf8'), kind }
}

/** Capture one URL body, capped and truncated explicitly. */
export async function captureFromUrl(url, { timeoutMs = 20_000, maxBytes = 2 * 1024 * 1024 } = {}) {
  const violation = ssrfViolationForUrl(url)
  if (violation !== null) throw new CaptureError('ORIGIN_REFUSED', violation)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response
  try {
    response = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5' },
    })
  } catch (error) {
    throw new CaptureError('FETCH_FAILED', `cannot fetch ${url}: ${error?.message ?? String(error)}`)
  } finally {
    clearTimeout(timer)
  }
  if (!response.ok) {
    throw new CaptureError('FETCH_FAILED', `origin answered HTTP ${response.status} for ${url}`)
  }
  const buffer = Buffer.from(await response.arrayBuffer())
  const truncated = buffer.byteLength > maxBytes
  const body = truncated ? buffer.subarray(0, maxBytes) : buffer
  const decoded = decodeBody(body, response.headers.get('content-type'))
  return {
    content: decoded.content,
    finalUrl: response.url || url,
    status: response.status,
    truncated,
    contentKind: decoded.kind,
  }
}

export function resolveWorkspacePath(workspaceRoot, requested) {
  if (typeof requested !== 'string' || requested.trim() === '') {
    throw new CaptureError('PATH_INVALID', 'workspace path must be a non-empty string')
  }
  const trimmed = requested.trim()
  const root = resolve(workspaceRoot)
  const target = isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed)
  const rel = relative(root, target)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new CaptureError('PATH_ESCAPE', `path ${JSON.stringify(trimmed)} resolves outside the workspace root`)
  }
  return { target, rel: rel.split('\\').join('/') }
}

/** Capture one workspace file as a UTF-8 text projection. */
export async function captureFromFile(workspaceRoot, requested, { maxBytes = 16 * 1024 * 1024 } = {}) {
  const { target, rel } = resolveWorkspacePath(workspaceRoot, requested)
  let info
  try {
    info = await stat(target)
  } catch (error) {
    throw new CaptureError('READ_FAILED', `cannot stat ${rel}: ${error?.message ?? String(error)}`)
  }
  if (!info.isFile()) throw new CaptureError('READ_FAILED', `${rel} is not a regular file`)
  if (info.size > maxBytes) {
    throw new CaptureError('TOO_LARGE', `${rel} is ${info.size} bytes, above the configured cap ${maxBytes}`)
  }
  let bytes
  try {
    bytes = await readFile(target)
  } catch (error) {
    throw new CaptureError('READ_FAILED', `cannot read ${rel}: ${error?.message ?? String(error)}`)
  }
  return { content: bytes.toString('utf8'), rel, bytes, mediaType: mediaTypeOf(rel) }
}

function mediaTypeOf(rel) {
  const ext = rel.toLowerCase().slice(rel.lastIndexOf('.') + 1)
  const table = {
    csv: 'text/csv',
    json: 'application/json',
    jsonl: 'application/x-ndjson',
    md: 'text/markdown',
    txt: 'text/plain',
    html: 'text/html',
    yaml: 'application/yaml',
    yml: 'application/yaml',
  }
  return table[ext] ?? 'text/plain'
}

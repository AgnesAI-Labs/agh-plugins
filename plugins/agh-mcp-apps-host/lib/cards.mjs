// MCP Apps card helpers: `_meta.ui` preservation, CSP-carrying card documents,
// and the `ui://` resource gate.
//
// Upstream rendered the card by injecting the HTML document into a sandboxed
// iframe (`sandbox="allow-scripts allow-forms allow-popups"`) inside the host's
// conversation view and proxying `postMessage` to an HTTP bridge. AGH exposes no
// embeddable web view to community plugins, so the same document (same CSP, same
// sandbox attributes) is produced as text and handed to the caller, and the
// `postMessage` methods are served by the `mcp_apps_bridge` tool. Nothing about
// the card format itself changes.

import { createHash } from 'node:crypto'

/** Card CSP exactly as the upstream iframe builds it. */
export function buildCsp(csp) {
  const record = csp && typeof csp === 'object' ? csp : undefined
  const pick = (key) => (Array.isArray(record?.[key]) ? record[key].filter((v) => typeof v === 'string') : undefined)
  const script = pick('script-src')?.join(' ') ?? "'unsafe-inline'"
  const style = pick('style-src')?.join(' ') ?? ''
  const img = pick('img-src')?.join(' ') ?? ''
  const connect = pick('connect-src')?.join(' ') ?? "'none'"
  return [
    "default-src 'none'",
    `script-src ${script}`,
    `style-src 'unsafe-inline'${style ? ` ${style}` : ''}`,
    `img-src data: blob: https:${img ? ` ${img}` : ''}`,
    'font-src data:',
    `connect-src ${connect}`,
    "base-uri 'none'",
    'form-action *',
  ].join('; ')
}

/** The self-contained document the host would have loaded into the iframe. */
export function buildCardDocument({ html, csp, uri, mimeType }) {
  const policy = buildCsp(csp)
  const head = [
    '<!DOCTYPE html>',
    '<html><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${policy.replace(/"/g, '&quot;')}">`,
    '<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:system-ui,-apple-system,sans-serif;padding:12px}</style>',
    '</head><body>',
  ].join('')
  return {
    document: `${head}${html}</body></html>`,
    csp: policy,
    mimeType: mimeType ?? 'text/html;profile=mcp-app',
    uri,
    sandbox: 'allow-scripts allow-forms allow-popups',
  }
}

/** Cards may only read `ui://` resources — the same gate the HTTP bridge applies. */
export function isUiUri(uri) {
  return typeof uri === 'string' && uri.startsWith('ui://')
}

/** Derive the model-facing name for one server tool: `mcp__<server>__<raw>`. */
export function publicToolName(serverName, rawName) {
  const joined = `mcp__${serverName}__${rawName}`
  const normalized = joined.replace(/[^A-Za-z0-9_-]/g, '_')
  if (normalized === joined && normalized.length <= 64) return normalized
  const hash = createHash('sha256').update(`${serverName}\u0000${rawName}`).digest('hex').slice(0, 12)
  return `${normalized.slice(0, 51)}_${hash}`
}

/** Text projection of MCP content blocks (upstream `extractText`). */
export function extractText(content, toolName) {
  if (!Array.isArray(content)) return `(${toolName} returned no model-visible content)`
  const lines = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') lines.push(block.text)
    else if (block.type === 'resource_link' && typeof block.name === 'string') {
      lines.push(`Resource link: ${block.name} (${typeof block.uri === 'string' ? block.uri : 'unknown'})`)
    } else if (block.type === 'image') lines.push('[image content omitted from text projection]')
    else lines.push(`[unsupported MCP content type: ${String(block.type)}]`)
  }
  return lines.length > 0 ? lines.join('\n') : `(${toolName} returned no model-visible content)`
}

/**
 * Resolve the `_meta.ui` payload for one tool result.
 *
 *  1. the result's own `_meta.ui` (inline form: HTML rides the result);
 *  2. the tool definition's `_meta.ui.resourceUri` (referenced form: the host
 *     fetches the HTML through `resources/read` and inlines it here).
 */
export async function resolveUiPayload({ result, toolMeta, readUiResource }) {
  const resultUi = result?._meta && typeof result._meta === 'object' ? result._meta.ui : undefined
  if (resultUi && typeof resultUi === 'object') {
    return { ui: resultUi, form: resultUi.resource?.text ? 'inline' : resultUi.resourceUri ? 'referenced' : 'declared' }
  }
  const definitionUi = toolMeta && typeof toolMeta === 'object' ? toolMeta.ui : undefined
  if (!definitionUi || typeof definitionUi !== 'object') return undefined
  const resourceUri = typeof definitionUi.resourceUri === 'string' ? definitionUi.resourceUri : undefined
  if (resourceUri === undefined) return { ui: definitionUi, form: 'declared' }
  const resource = await readUiResource(resourceUri)
  if (resource === undefined) return { ui: definitionUi, form: 'referenced-unresolved' }
  return {
    ui: {
      resource: {
        uri: resource.uri,
        ...(resource.mimeType !== undefined ? { mimeType: resource.mimeType } : {}),
        text: resource.text,
      },
      ...(definitionUi.csp !== undefined ? { csp: definitionUi.csp } : {}),
    },
    form: 'referenced',
  }
}

/** Keep card HTML out of ordinary text results: describe it instead. */
export function describeUi(payload) {
  if (!payload) return undefined
  const { ui, form } = payload
  const html = typeof ui?.resource?.text === 'string' ? ui.resource.text : undefined
  const uri = typeof ui?.resource?.uri === 'string' ? ui.resource.uri : typeof ui?.resourceUri === 'string' ? ui.resourceUri : undefined
  const parts = [`form=${form}`]
  if (uri !== undefined) parts.push(`uri=${uri}`)
  if (typeof ui?.resource?.mimeType === 'string') parts.push(`mimeType=${ui.resource.mimeType}`)
  if (html !== undefined) parts.push(`htmlChars=${html.length}`)
  if (ui?.csp && typeof ui.csp === 'object') parts.push(`csp=${Object.keys(ui.csp).join(',')}`)
  return parts.join(' ')
}

/** Structured `lastToolResult` a card expects in the `ui/initialize` handshake. */
export function callToolResultShape(result) {
  const content = Array.isArray(result?.content) ? result.content : []
  return {
    content,
    ...(result?.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
  }
}

/** Cards read `session_id` from `structuredContent`, falling back to content text. */
export function readSessionId(result) {
  const sc = result?.structuredContent
  if (sc && typeof sc === 'object') {
    if (typeof sc.session_id === 'string') return sc.session_id
    if (typeof sc.sessionId === 'string') return sc.sessionId
  }
  for (const block of Array.isArray(result?.content) ? result.content : []) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    try {
      const parsed = JSON.parse(block.text)
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.session_id === 'string') return parsed.session_id
        if (typeof parsed.sessionId === 'string') return parsed.sessionId
      }
    } catch {}
  }
  return undefined
}

/** Parse the `arguments` payload a card posts (JSON string or object). */
export function parseToolArguments(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

// 与上游 index.js 相同的预览地址解析：只认回环地址，且 mcp= 上的会话名必须与 Session ID 一致。
const SESSION_ID = 'mcp-[a-z0-9-]{1,64}'
const LOCAL_PREVIEW = new RegExp(
  `^http://(?:localhost|127\\.0\\.0\\.1|\\[::1\\]):[1-9]\\d{0,4}(?:/shell/|/)?\\?mcp=(${SESSION_ID})$`,
)
const ACTIVE_HEADER = new RegExp(
  `^Session (${SESSION_ID}) is already active:[^\\r\\n]*\\r?\\n\\r?\\nBrowser URL: (\\S+)`,
)
const NEW_HEADER = new RegExp(
  `^(?:Session started successfully!|No saved diagram for ${SESSION_ID}; starting blank\\.)\\r?\\n\\r?\\nSession ID: (${SESSION_ID})\\r?\\nBrowser URL: (\\S+)`,
)
const RESUMED_HEADER = new RegExp(`^Resumed session (${SESSION_ID})\\.`)
const RESUMED_DETAILS = new RegExp(
  `\\r?\\nCall get_diagram before edit_diagram\\.\\r?\\n\\r?\\nSession ID: (${SESSION_ID})\\r?\\nBrowser URL: (\\S+)`,
)

function localPreview(value) {
  if (typeof value !== 'string' || !LOCAL_PREVIEW.test(value)) return false
  try {
    new URL(value)
    return true
  } catch {
    return false
  }
}

/** 从一段 start_session 结果文本里取回环预览地址；不符合规则时返回 null。 */
export function previewUrl(text) {
  if (typeof text !== 'string' || text === '') return null
  const header = text.slice(0, 16384)
  const match = ACTIVE_HEADER.exec(header) ?? NEW_HEADER.exec(header)
  if (match) {
    const [, id, url] = match
    if (localPreview(url) && LOCAL_PREVIEW.exec(url)?.[1] === id) return url
    return null
  }
  const resumedId = RESUMED_HEADER.exec(header)?.[1]
  if (!resumedId) return null
  const urls = /^Browser URL: /gm
  if (!urls.test(text) || urls.test(text)) return null
  const resumed = RESUMED_DETAILS.exec(text)
  if (resumed?.[1] !== resumedId) return null
  const url = resumed[2]
  return localPreview(url) && LOCAL_PREVIEW.exec(url)?.[1] === resumedId ? url : null
}

/** 本地稳定散列：同一段结果文本得到同一个 key，新的 start_session 得到新的 key。 */
function textKey(text) {
  let hash = 0
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) | 0
  }
  return Math.abs(hash)
}

/** 面板拿到的块可能是工具结果预览，也可能是投影视图；两种都归一成 {url, seq}。 */
export function canvasFrom(block, projection) {
  if (projection && typeof projection.url === 'string') {
    return { url: projection.url, seq: Number(projection.seq) || 0 }
  }
  const text = block?.resultPreview ?? block?.summary ?? block?.text ?? ''
  const value = String(text)
  const url = previewUrl(value)
  return url === null ? null : { url, seq: textKey(value) }
}

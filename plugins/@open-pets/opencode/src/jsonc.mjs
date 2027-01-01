// Minimal JSONC reader and top-level writer. Comments and formatting outside
// the three managed top-level keys are preserved; nothing else is rewritten.

export const MAX_CONFIG_BYTES = 1024 * 1024

export function parseJsonc(text) {
  if (typeof text !== 'string') return { ok: false, message: 'OpenCode config text must be a string.' }
  if (new TextEncoder().encode(String(text)).length > MAX_CONFIG_BYTES) return { ok: false, message: 'OpenCode config is too large.' }
  let value
  try {
    value = JSON.parse(withoutComments(String(text || '{}')))
  } catch {
    return { ok: false, message: 'OpenCode config JSONC is invalid.' }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, message: 'OpenCode config must be a JSON object.' }
  }
  return { ok: true, value }
}

// Drops // and /* */ comments and trailing commas while keeping string content intact.
export function withoutComments(text) {
  let out = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '"') {
      const end = skipString(text, i)
      out += text.slice(i, end)
      i = end
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end === -1 ? text.length : end + 2
      continue
    }
    if (ch === ',') {
      // A trailing comma may be followed by whitespace and comments before the closing bracket.
      const next = skipTrivia(text, i + 1)
      if (text[next] === '}' || text[next] === ']') {
        i += 1
        continue
      }
    }
    out += ch
    i += 1
  }
  return out
}

function skipString(text, i) {
  let j = i + 1
  while (j < text.length) {
    if (text[j] === '\\') {
      j += 2
      continue
    }
    if (text[j] === '"') return j + 1
    j += 1
  }
  return text.length
}

function skipTrivia(text, i) {
  let j = i
  while (j < text.length) {
    if (/\s/.test(text[j])) {
      j += 1
      continue
    }
    if (text[j] === '/' && text[j + 1] === '/') {
      while (j < text.length && text[j] !== '\n') j += 1
      continue
    }
    if (text[j] === '/' && text[j + 1] === '*') {
      const end = text.indexOf('*/', j + 2)
      j = end === -1 ? text.length : end + 2
      continue
    }
    break
  }
  return j
}

function skipValue(text, i) {
  const start = skipTrivia(text, i)
  const ch = text[start]
  if (ch === '"') return skipString(text, start)
  if (ch === '{' || ch === '[') {
    const open = ch
    const close = ch === '{' ? '}' : ']'
    let depth = 0
    let j = start
    while (j < text.length) {
      if (text[j] === '"') {
        j = skipString(text, j)
        continue
      }
      if (text[j] === '/' && (text[j + 1] === '/' || text[j + 1] === '*')) {
        j = skipTrivia(text, j)
        continue
      }
      if (text[j] === open) depth += 1
      else if (text[j] === close) {
        depth -= 1
        if (depth === 0) return j + 1
      }
      j += 1
    }
    return text.length
  }
  let j = start
  while (j < text.length && !/[,}\]\s]/.test(text[j])) j += 1
  return j
}

// Locates the root object's members: key text, value span and trailing comma state.
export function topLevelMembers(text) {
  const members = []
  const start = skipTrivia(text, 0)
  if (text[start] !== '{') return null
  let i = start + 1
  let sawComma = false
  while (i < text.length) {
    i = skipTrivia(text, i)
    if (text[i] === '}') return { members, closeIndex: i, sawComma }
    if (text[i] !== '"') return null
    const keyEnd = skipString(text, i)
    let key
    try {
      key = JSON.parse(text.slice(i, keyEnd))
    } catch {
      return null
    }
    let colon = skipTrivia(text, keyEnd)
    if (text[colon] !== ':') return null
    const valueStart = skipTrivia(text, colon + 1)
    const valueEnd = skipValue(text, valueStart)
    i = skipTrivia(text, valueEnd)
    const endsWithComma = text[i] === ','
    members.push({ key, valueStart, valueEnd, endsWithComma, valueText: text.slice(valueStart, valueEnd) })
    if (endsWithComma) {
      i += 1
      sawComma = true
      continue
    }
    const after = skipTrivia(text, i)
    if (text[after] === '}') return { members, closeIndex: after, sawComma }
    return null
  }
  return null
}

// Replaces or appends a top-level key, leaving other text (including comments) alone.
export function setTopLevelValue(text, key, value) {
  const source = String(text || '')
  const scan = topLevelMembers(source)
  if (!scan) return null
  const existing = scan.members.find((member) => member.key === key)
  if (existing) {
    const lineStart = source.lastIndexOf('\n', existing.valueStart) + 1
    const indent = /^[ \t]*/.exec(source.slice(lineStart, existing.valueStart))[0]
    return source.slice(0, existing.valueStart) + formatValue(value, indent) + source.slice(existing.valueEnd)
  }
  const indent = guessIndent(source)
  const close = scan.closeIndex
  const before = source.slice(0, close).replace(/\s+$/, '')
  return `${before}${needsComma(scan) ? ',' : ''}\n${formatMember(key, value, indent)}\n${source.slice(close)}`
}

// Re-indents a serialized value so its closing brace lines up with the key.
function formatValue(value, indent) {
  const pretty = JSON.stringify(value, null, 2)
  if (typeof pretty !== 'string') return JSON.stringify(value)
  const lines = pretty.split('\n')
  if (lines.length === 1) return pretty
  const body = lines.slice(1, -1).map((line) => indent + line)
  return [lines[0], ...body, indent + lines[lines.length - 1]].join('\n')
}

function formatMember(key, value, indent) {
  const pretty = JSON.stringify({ [key]: value }, null, 2)
  const lines = pretty.split('\n')
  return [indent + lines[1].slice(2), ...lines.slice(2, -1).map((line) => indent + line.slice(2))].join('\n')
}

function needsComma(scan) {
  const last = scan.members[scan.members.length - 1]
  return Boolean(last) && !last.endsWithComma
}

function guessIndent(source) {
  const match = /\n([ \t]+)"/.exec(source)
  return match ? match[1] : '  '
}

export function ensureTrailingNewline(text) {
  return text.endsWith('\n') ? text : `${text}\n`
}

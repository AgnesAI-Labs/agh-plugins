/** Flatten a JSON tool result into label/value rows for a compact table. */
export function summarize(text) {
  let value
  try {
    value = JSON.parse(String(text))
  } catch {
    return []
  }
  if (!value || typeof value !== 'object') return []
  const rows = []
  const push = (label, raw) => {
    if (raw === null || raw === undefined) return
    if (typeof raw === 'object') {
      for (const [key, inner] of Object.entries(raw)) push(`${label}${label ? '.' : ''}${key}`, inner)
      return
    }
    rows.push([label, String(raw)])
  }
  for (const [key, raw] of Object.entries(value)) push(key, raw)
  return rows.slice(0, 24)
}

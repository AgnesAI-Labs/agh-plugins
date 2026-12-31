/** Local token-usage totals per region, fed by the adapter usage events. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function usagePath(home, region) {
  return join(home, 'agh-connect-workbuddy', `usage.${region === 'global' ? 'global' : 'cn'}.json`)
}

export function readUsage(home, region) {
  try {
    const parsed = JSON.parse(readFileSync(usagePath(home, region), 'utf8'))
    if (parsed && parsed.version === 1 && typeof parsed.turns === 'number') return parsed
  } catch {}
  return { version: 1, turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, updatedAtMs: 0 }
}

export function recordUsage(home, region, tokens) {
  const current = readUsage(home, region)
  const next = {
    version: 1,
    turns: current.turns + 1,
    input: current.input + (Number(tokens.input) || 0),
    output: current.output + (Number(tokens.output) || 0),
    cacheRead: current.cacheRead + (Number(tokens.cacheRead) || 0),
    cacheWrite: current.cacheWrite + (Number(tokens.cacheWrite) || 0),
    updatedAtMs: Date.now(),
  }
  const path = usagePath(home, region)
  const temporary = `${path}.tmp-${process.pid}`
  try {
    mkdirSync(join(home, 'agh-connect-workbuddy'), { recursive: true, mode: 0o700 })
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporary, path)
    return next
  } catch {
    return current
  }
}

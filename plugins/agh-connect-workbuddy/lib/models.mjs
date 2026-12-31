/**
 * Per-model preferences, mirroring the source card's model management.
 *
 * Store: `<home>/agh-connect-workbuddy/models.<region>.json`
 *   { version: 1,
 *     enabled: { [modelId]: boolean },   // unchecked models disappear from routes
 *     image:   { [modelId]: boolean },   // overrides the catalogue image flag
 *     effort:  'minimal'|'low'|'medium'|'high'|'xhigh'|'max'|null }
 *
 * The file is advisory state owned by this package: unknown model ids are kept
 * (they may return to the catalogue later), and nothing here contacts upstream.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export function modelsPath(home, region) {
  return join(home, 'agh-connect-workbuddy', `models.${region === 'global' ? 'global' : 'cn'}.json`)
}

export function readModelPrefs(home, region) {
  try {
    const parsed = JSON.parse(readFileSync(modelsPath(home, region), 'utf8'))
    if (parsed && parsed.version === 1) {
      return {
        enabled: parsed.enabled && typeof parsed.enabled === 'object' ? parsed.enabled : {},
        image: parsed.image && typeof parsed.image === 'object' ? parsed.image : {},
        effort: EFFORTS.includes(parsed.effort) ? parsed.effort : null,
        tools: parsed.tools && typeof parsed.tools === 'object' ? parsed.tools : {},
      }
    }
  } catch {
    // defaults below
  }
  return { enabled: {}, image: {}, effort: null, tools: {} }
}

function write(home, region, prefs) {
  const path = modelsPath(home, region)
  const temporary = `${path}.tmp-${process.pid}`
  try {
    mkdirSync(join(home, 'agh-connect-workbuddy'), { recursive: true, mode: 0o700 })
    writeFileSync(temporary, `${JSON.stringify({ version: 1, ...prefs }, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporary, path)
    return { ok: true }
  } catch (cause) {
    return { ok: false, text: `写入模型设置失败：${cause.message}` }
  }
}

export function updateModelPrefs(home, region, patch) {
  const prefs = readModelPrefs(home, region)
  const next = {
    enabled: { ...prefs.enabled },
    image: { ...prefs.image },
    effort: prefs.effort,
    tools: { ...(prefs.tools ?? {}) },
  }
  if (patch && typeof patch.enabled === 'object' && patch.enabled !== null) Object.assign(next.enabled, patch.enabled)
  if (patch && typeof patch.image === 'object' && patch.image !== null) Object.assign(next.image, patch.image)
  if (patch && typeof patch.tools === 'object' && patch.tools !== null) Object.assign(next.tools, patch.tools)
  if (patch && patch.effort === null) next.effort = null
  else if (patch && EFFORTS.includes(patch.effort)) next.effort = patch.effort
  const saved = write(home, region, next)
  return saved.ok ? { ok: true, prefs: next } : saved
}

/** Apply the stored preferences to catalogue entries. */
export function applyModelPrefs(entries, prefs) {
  const out = []
  for (const entry of entries) {
    if (!entry || !entry.id) continue
    if (prefs.enabled[entry.id] === false) continue
    const image = prefs.image[entry.id]
    out.push({ ...entry, multimodal: typeof image === 'boolean' ? image : entry.multimodal === true })
  }
  return out
}

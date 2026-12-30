// Registry lookup performed by the plugin itself, one package at a time, with an abort window.
const REGISTRY = 'https://registry.npmjs.org/'
const TIMEOUT_MS = 8_000

function enginesRange(manifest) {
  const engines = manifest?.engines
  const value = engines !== null && typeof engines === 'object' ? engines.agh : undefined
  return typeof value === 'string' ? value.trim() : ''
}

async function readManifest(id, suffix, timeoutMs) {
  const url = `${REGISTRY}${encodeURIComponent(id)}/${suffix}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } })
    if (!response.ok) return { id, error: `registry answered ${String(response.status)}` }
    const manifest = await response.json()
    if (manifest === null || typeof manifest !== 'object' || typeof manifest.version !== 'string') {
      return { id, error: 'registry manifest has no version' }
    }
    return { id, version: manifest.version, requires: enginesRange(manifest) }
  } catch (error) {
    const reason = error instanceof Error && error.name === 'AbortError' ? 'registry lookup timed out' : 'registry lookup failed'
    return { id, error: reason }
  } finally {
    clearTimeout(timer)
  }
}

// A pinned target is gated against the declaration that exact release publishes.
export function fetchVersion(id, version, { timeoutMs = TIMEOUT_MS } = {}) {
  if (typeof id !== 'string' || id.trim() === '' || typeof version !== 'string' || version.trim() === '') {
    return Promise.resolve({ id: String(id ?? ''), error: 'empty package id or version' })
  }
  return readManifest(id, version.trim(), timeoutMs)
}

export async function fetchLatest(id, { timeoutMs = TIMEOUT_MS } = {}) {
  if (typeof id !== 'string' || id.trim() === '') {
    return { id: String(id ?? ''), error: 'empty package id' }
  }
  const url = `${REGISTRY}${encodeURIComponent(id)}/latest`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } })
    if (!response.ok) return { id, error: `registry answered ${String(response.status)}` }
    const manifest = await response.json()
    if (manifest === null || typeof manifest !== 'object' || typeof manifest.version !== 'string') {
      return { id, error: 'registry manifest has no version' }
    }
    return { id, version: manifest.version, requires: enginesRange(manifest) }
  } catch (error) {
    const reason = error instanceof Error && error.name === 'AbortError' ? 'registry lookup timed out' : 'registry lookup failed'
    return { id, error: reason }
  } finally {
    clearTimeout(timer)
  }
}

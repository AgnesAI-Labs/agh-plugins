import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { isLocalPackageName } from './identity.mjs'
import { MarketInstallError, MAX_PACKAGE_BYTES, readPackedManifest } from './market-install.mjs'

/**
 * Snapshot a bounded local archive so validation and installation use identical bytes.
 * @param {unknown} path Absolute archive path on the running Desktop host.
 * @returns {Promise<{spec: string, name: string, version: string, cleanup: () => Promise<void>}>}
 */
export async function prepareLocalInstall(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || !path.endsWith('.tgz') || path.includes('\0')) {
    throw new MarketInstallError('An absolute local .tgz path is required.')
  }
  const file = await open(path, 'r')
  let bytes
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > MAX_PACKAGE_BYTES) throw new MarketInstallError('The local package must be a file of at most 8 MiB.')
    const buffer = Buffer.alloc(MAX_PACKAGE_BYTES + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length > MAX_PACKAGE_BYTES) throw new MarketInstallError('The local package is larger than 8 MiB.')
    bytes = buffer.subarray(0, length)
  } finally { await file.close() }
  const manifest = readPackedManifest(bytes)
  // AGH workbench contract: a named, versioned ESM plugin package with a declared export row.
  const rows = Array.isArray(manifest?.agnes?.plugins) ? manifest.agnes.plugins : []
  if (!isLocalPackageName(manifest?.name) || typeof manifest.version !== 'string' || !manifest.version
    || manifest.type !== 'module'
    || !(typeof manifest.exports === 'string' ? manifest.exports : manifest.exports?.['.'])
    || !rows.length || typeof rows[0]?.export !== 'string' || !rows[0].export
    || typeof manifest.engines?.agh !== 'string' || !manifest.engines.agh) {
    throw new MarketInstallError('The archive must declare a named, versioned AGH plugin package with an exported plugin row and an AGH engine range.')
  }
  const directory = await mkdtemp(join(tmpdir(), 'agh-workbench-local-'))
  try {
    const spec = join(directory, 'workbench.tgz')
    await writeFile(spec, bytes)
    return { spec, name: manifest.name, version: manifest.version, cleanup: () => rm(directory, { recursive: true, force: true }) }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

// Package-data lookup that survives both layouts the host runs a plugin in:
// the source tree (this file is `src/assets.mjs`, data one level up) and the
// published runtime snapshot, where `agh plugins pack` flattens every module
// into a single `.agnes-packed-entry.mjs` at the package root. A fixed `../`
// from `import.meta.url` is correct in the first layout and wrong in the
// second, so the package root is found instead of assumed.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, parse } from 'node:path'
import { fileURLToPath } from 'node:url'

let cachedRoot = null

function isPackageRoot(dir) {
  try {
    return existsSync(join(dir, 'package.json'))
  } catch {
    return false
  }
}

/** Directory that holds package.json for the running copy of this plugin. */
export function packageRoot() {
  if (cachedRoot !== null) return cachedRoot
  const start = dirname(fileURLToPath(import.meta.url))
  const top = parse(start).root
  let dir = start
  for (let depth = 0; depth < 6; depth += 1) {
    if (isPackageRoot(dir)) {
      cachedRoot = dir
      return cachedRoot
    }
    const parent = dirname(dir)
    if (parent === dir || dir === top) break
    dir = parent
  }
  cachedRoot = start
  return cachedRoot
}

/** Read one file shipped with the package, by name relative to its root. */
export function readPackageFile(name) {
  return readFileSync(join(packageRoot(), name), 'utf8')
}

/** Absolute path of one file shipped with the package. */
export function packageFilePath(name) {
  return join(packageRoot(), name)
}

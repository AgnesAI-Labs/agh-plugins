// Locate the package root for bundled data files.
//
// The Host may execute a bundled entry file placed at the package root, so a
// module's own URL can point at the snapshot root instead of its lib/ folder.
// Searching upward for the data directories keeps templates, skills and business
// skill bodies reachable in both layouts.
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export function packageRoot() {
  const start = dirname(fileURLToPath(import.meta.url))
  let dir = start
  for (let depth = 0; depth < 5; depth += 1) {
    if (existsSync(join(dir, 'templates', 'catalog.json'))) return dir
    if (existsSync(join(dir, 'business-skills')) && existsSync(join(dir, 'skills'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return start
}

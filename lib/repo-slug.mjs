// The repository the star count belongs to is read from this package's own
// manifest at runtime, so the owner/name pair has exactly one source of truth
// (the `repository` field) and the code never hard-codes it.
import { readFileSync } from 'node:fs'
import path from 'node:path'

const GITHUB_PATH_RE = /github\.com[/:]([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:[#/?]|$)/

/** `https://github.com/<owner>/<repo>(.git)?` -> `<owner>/<repo>`; otherwise null. */
export function parseRepoSlug(value) {
  if (typeof value !== 'string') return null
  const match = GITHUB_PATH_RE.exec(value.trim())
  if (!match) return null
  return `${match[1]}/${match[2]}`
}

/** Read `repository` (string or `{ url }`) from `<packageRoot>/package.json`. */
export function repoSlugFromPackage(packageRoot) {
  let manifest
  try {
    manifest = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
  } catch {
    return null
  }
  const repository = manifest && manifest.repository
  const raw = typeof repository === 'string' ? repository : repository && typeof repository.url === 'string' ? repository.url : null
  return parseRepoSlug(raw)
}

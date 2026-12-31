/**
 * Pure helpers that turn a catalog target into the exact AGH install command.
 *
 * Nothing here touches the filesystem, the network or the environment, so the
 * same code runs inside the plugin host, in author tests and in the offline
 * market replay. The catalog's own `install` field is written for another
 * package manager, so the market keeps the target and drops the wrapper:
 * everything after the final ` add ` is the thing to install.
 */

/** npm package-name syntax, lowercased per registry rules. */
const NPM_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/
const REPO_PART = /^[A-Za-z0-9_.-]+$/
const MAX_TARGET = 512

/**
 * The target part of an upstream install command, or the input unchanged.
 *
 * `dsh plugin --profile web add foo` → `foo`; `foo` → `foo`. The keyword is the
 * last standalone `add` token, which is how the catalog writes every entry.
 */
export function targetFromInstallCommand(text) {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (!raw) return ''
  const parts = raw.split(/\s+/)
  const index = parts.lastIndexOf('add')
  if (index < 0 || index === parts.length - 1) return raw
  return parts.slice(index + 1).filter((part) => part !== '-w' && part !== '--workspace-root').join(' ')
}

/** Split `name@1.2.3`, `@scope/name@1.2.3` or `@scope/name` into name and tag. */
export function splitVersionedNpm(spec) {
  const text = String(spec || '').trim()
  if (!text) return { name: '', version: '' }
  if (text.startsWith('@')) {
    const slash = text.indexOf('/')
    if (slash < 0) return { name: text, version: '' }
    const at = text.indexOf('@', slash)
    if (at < 0) return { name: text, version: '' }
    return { name: text.slice(0, at), version: text.slice(at + 1) }
  }
  const at = text.indexOf('@')
  if (at <= 0) return { name: text, version: '' }
  return { name: text.slice(0, at), version: text.slice(at + 1) }
}

function plan(rows, extra) {
  return { ok: true, rows, ...extra }
}

/**
 * Map one target to a source kind, an identity, a pinned version and the
 * command that installs it.
 *
 * @param {{ target?: string, version?: string }} input
 * @returns {{ ok: boolean, error?: string, kind?: string, label?: string,
 *   identity?: string, version?: string, command?: string, rows?: string[][],
 *   notes?: string[] }}
 */
export function planTarget(input = {}) {
  const rawTarget = typeof input.target === 'string' ? input.target.trim() : ''
  const requested = typeof input.version === 'string' ? input.version.trim() : ''
  if (!rawTarget) return { ok: false, error: 'A target is required: an npm name, owner/repo, git URL, archive URL or local path.' }
  if (rawTarget.length > MAX_TARGET) return { ok: false, error: `Target is longer than ${MAX_TARGET} characters.` }
  if (requested && !VERSION.test(requested)) {
    return { ok: false, error: `Version "${requested}" is not a plain tag or semantic version.` }
  }

  const notes = []

  // Local folders and archives are what `agh plugins add` already understands.
  if (/^(?:\.{1,2}\/|\/|~\/|[A-Za-z]:[\\/])/.test(rawTarget)) {
    const command = `agh plugins add ${rawTarget} --yes`
    return plan(
      [
        ['Target', rawTarget],
        ['Source', 'local path'],
        ['Command', command],
        ['Review', 'the installer confirms before it writes'],
      ],
      { kind: 'path', label: 'local path', identity: rawTarget, version: '', command, notes },
    )
  }

  // npm specifiers, optionally prefixed.
  let npmSpec = ''
  if (rawTarget.toLowerCase().startsWith('npm:')) npmSpec = rawTarget.slice(4).trim()

  // Git and HTTPS forms are decided before the npm fallback: a URL is never a
  // package name.
  if (!npmSpec && /^(?:git\+)?(?:https?|ssh|git):\/\//.test(rawTarget)) {
    const nested = rawTarget.match(/^https?:\/\/github\.com\/([^/#?]+)\/([^/#?]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.+?))?)?\/?$/)
    if (nested) {
      const owner = nested[1]
      const repo = nested[2]
      const ref = nested[3] || ''
      const subpath = (nested[4] || '').replace(/\/+$/, '')
      const identity = `${owner}/${repo}`
      const command = `agh package add https://github.com/${identity}.git`
      if (subpath) {
        notes.push(`This entry lives in the ${subpath} folder of ${identity}; install that folder from a clone.`)
      }
      if (ref && ref !== 'main' && ref !== 'master') notes.push(`Catalog entry points at branch ${ref}.`)
      if (requested) notes.push('Git sources are pinned by tag or commit after cloning, not by this version field.')
      return plan(
        [
          ['Target', rawTarget],
          ['Source', 'GitHub repository'],
          ['Package', identity],
          ['Ref', ref || 'default branch'],
          ['Command', command],
          ['Review', 'capabilities are reviewed by the installer'],
        ],
        { kind: 'github', label: 'GitHub repository', identity, version: '', command, notes },
      )
    }
    if (/\.(?:tgz|tar\.gz)(?:\?.*)?$/i.test(rawTarget) || /\/releases\/download\//.test(rawTarget)) {
      const command = `agh plugins add ${rawTarget} --yes`
      if (requested) notes.push('Archive sources carry their own version; the version field is ignored.')
      return plan(
        [
          ['Target', rawTarget],
          ['Source', 'release archive'],
          ['Command', command],
          ['Review', 'the installer confirms before it writes'],
        ],
        { kind: 'tarball', label: 'release archive', identity: rawTarget, version: '', command, notes },
      )
    }
    const command = `agh plugins add ${rawTarget} --yes`
    return plan(
      [
        ['Target', rawTarget],
        ['Source', 'git or https URL'],
        ['Command', command],
        ['Review', 'the installer confirms before it writes'],
      ],
      { kind: 'git', label: 'git or https URL', identity: rawTarget, version: '', command, notes },
    )
  }

  if (npmSpec) {
    const { name, version: tagged } = splitVersionedNpm(npmSpec)
    return npmPlan(rawTarget, name, requested || tagged, notes)
  }

  // owner/repo shorthand, without a scheme.
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(rawTarget) && rawTarget.split('/').every((part) => REPO_PART.test(part))) {
    const identity = rawTarget
    const command = `agh package add https://github.com/${identity}.git`
    if (requested) notes.push('Git sources are pinned by tag or commit after cloning, not by this version field.')
    return plan(
      [
        ['Target', rawTarget],
        ['Source', 'GitHub repository'],
        ['Package', identity],
        ['Command', command],
        ['Review', 'capabilities are reviewed by the installer'],
      ],
      { kind: 'github', label: 'GitHub repository', identity, version: '', command, notes },
    )
  }

  const { name, version: tagged } = splitVersionedNpm(rawTarget)
  return npmPlan(rawTarget, name, requested || tagged, notes)
}

function npmPlan(rawTarget, name, version, notes) {
  if (!NPM_NAME.test(name)) {
    return {
      ok: false,
      error: `"${name}" is not a valid npm package name (lowercase letters, digits, and . _ - ~ only, one optional scope).`,
    }
  }
  if (version && !VERSION.test(version)) {
    return { ok: false, error: `Version "${version}" is not a plain tag or semantic version.` }
  }
  const spec = version ? `npm:${name}@${version}` : `npm:${name}`
  const command = `agh package add ${spec}`
  if (!version) notes.push('No version pinned: the registry default tag is installed, so record the version after install.')
  const rows = [
    ['Target', rawTarget],
    ['Source', 'npm package'],
    ['Package', name],
    ['Version', version || 'default tag'],
    ['Command', command],
    ['Review', 'capabilities are reviewed by the installer'],
  ]
  return { ok: true, rows, kind: 'npm', label: 'npm package', identity: name, version: version || '', command, notes }
}

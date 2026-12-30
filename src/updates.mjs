// Update offers: newest served version per id, exact-version ignores, platform-owned scopes, runtime gate.
import { gateVerdict } from './gate.mjs'
import { compareVersions, displayMinimumVersion, parseVersion } from './version.mjs'

const DECISIONS = {
  update: 'update',
  ignored: 'ignored',
  platform: 'platform-managed',
  low: 'blocked-runtime',
  unknown: 'unverifiable-runtime',
}

// The platform owns its own scope: those ids are never bulk-updated, whatever the caller omits.
export const PLATFORM_SCOPES = ['@agnes/']

const listOf = (value) => (Array.isArray(value) ? value : [])

const isRow = (row) =>
  row !== null && typeof row === 'object' && typeof row.id === 'string' && row.id.trim() !== '' &&
  typeof row.version === 'string' && row.version.trim() !== ''

function newestRelease(released) {
  const newest = new Map()
  let skipped = 0
  for (const row of released) {
    if (!isRow(row)) {
      skipped += 1
      continue
    }
    if (parseVersion(row.version) === undefined) {
      skipped += 1
      continue
    }
    const current = newest.get(row.id)
    if (current === undefined) {
      newest.set(row.id, row)
      continue
    }
    const against = compareVersions(row.version, current.version)
    if (against === undefined) {
      skipped += 1
      continue
    }
    if (against > 0) newest.set(row.id, row)
  }
  return { newest, skipped }
}

export function isIgnored(id, latest, ignored) {
  return ignored.some((entry) => entry !== null && typeof entry === 'object' && entry.id === id && entry.version === latest)
}

function inPlatformScope(id, scopes) {
  return scopes.some((scope) => typeof scope === 'string' && scope !== '' && id.startsWith(scope))
}

// A git row has no registry version to compare, so it never appears as an offered update.
function registryManaged(row) {
  return row.source !== 'git'
}

export function updateRows(input) {
  const installed = listOf(input?.installed)
  const released = listOf(input?.released)
  const ignored = listOf(input?.ignored)
  const scopes = [...PLATFORM_SCOPES, ...listOf(input?.platformScopes)]
  const runtime = typeof input?.runtime === 'string' ? input.runtime.trim() : ''
  const { newest, skipped: skippedReleases } = newestRelease(released)
  const rows = []
  let skippedInstalled = 0
  for (const row of installed) {
    if (!isRow(row)) {
      skippedInstalled += 1
      continue
    }
    if (!registryManaged(row)) continue
    const release = newest.get(row.id)
    if (release === undefined) continue
    const order = compareVersions(release.version, row.version)
    if (order === undefined) {
      skippedInstalled += 1
      continue
    }
    if (order <= 0) continue
    const requires = typeof release.requires === 'string' ? release.requires.trim() : ''
    const verdict = requires === '' ? 'satisfied' : gateVerdict(runtime, requires)
    const decision = isIgnored(row.id, release.version, ignored)
      ? DECISIONS.ignored
      : inPlatformScope(row.id, scopes)
        ? DECISIONS.platform
        : verdict === 'satisfied'
          ? DECISIONS.update
          : verdict === 'host-too-low'
            ? DECISIONS.low
            : DECISIONS.unknown
    rows.push({
      plugin: row.id,
      installed: row.version,
      latest: release.version,
      requires: requires === '' ? 'none' : displayMinimumVersion(requires),
      decision,
    })
  }
  rows.sort((left, right) => (left.plugin < right.plugin ? -1 : left.plugin > right.plugin ? 1 : 0))
  const eligible = rows.filter((row) => row.decision === DECISIONS.update).length
  return {
    rows,
    note:
      rows.length === 0
        ? `No offered update among ${String(installed.length)} installed and ${String(released.length)} released entries. Supply the installed rows, the versions the registry serves, and the runtime version.`
        : `${String(eligible)} of ${String(rows.length)} offered updates are eligible at runtime ${runtime === '' ? 'unknown' : runtime}; ignored, platform-managed and gated rows are listed with their own decision.`,
  }
}

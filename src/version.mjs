// Version ordering kept free of any dependency: the host and the tool both parse one value.
const VERSION_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/
const PARTIAL_PATTERN = /^v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?$/

export function parseVersion(value) {
  if (typeof value !== 'string') return undefined
  const match = VERSION_PATTERN.exec(value.trim())
  if (match === null) return undefined
  const prereleaseParts = match[4] === undefined ? [] : match[4].split('.')
  if (prereleaseParts.some((part) => part === '')) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: prereleaseParts.map((part) => (/^\d+$/.test(part) ? Number(part) : part)),
  }
}

export function parsePartialVersion(value) {
  if (typeof value !== 'string') return undefined
  const match = PARTIAL_PATTERN.exec(value.trim())
  if (match === null) return undefined
  const read = (text) => (text === undefined || /^[xX*]$/.test(text) ? undefined : Number(text))
  const major = Number(match[1])
  const minor = read(match[2])
  const patch = read(match[3])
  const prereleaseParts = match[4] === undefined ? [] : match[4].split('.')
  if (prereleaseParts.some((part) => part === '')) return undefined
  return {
    major,
    minor,
    patch,
    prerelease: prereleaseParts.map((part) => (/^\d+$/.test(part) ? Number(part) : part)),
    // A missing or wildcard component is a range, never an exact release.
    exact: minor !== undefined && patch !== undefined,
  }
}

export function compareParsed(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  return comparePrerelease(a.prerelease, b.prerelease)
}

// Numeric prerelease identifiers order before alphanumeric ones.
function comparePrerelease(left, right) {
  if (left.length === 0 && right.length === 0) return 0
  if (left.length === 0) return 1
  if (right.length === 0) return -1
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    if (typeof a === 'number' && typeof b === 'number') {
      if (a !== b) return a < b ? -1 : 1
    } else if (typeof a === 'number') {
      return -1
    } else if (typeof b === 'number') {
      return 1
    } else if (a !== b) {
      return a < b ? -1 : 1
    }
  }
  return 0
}

export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === undefined || b === undefined) return undefined
  return compareParsed(a, b)
}

const MINIMUM_RANGE_PATTERN = /^>=\s*(v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/

// Only a bare >= floor is shortened for display; other range forms stay as written.
export function displayMinimumVersion(minimum) {
  const match = MINIMUM_RANGE_PATTERN.exec(String(minimum ?? '').trim())
  return match === null ? String(minimum ?? '').trim() : match[1].replace(/^v/, '')
}

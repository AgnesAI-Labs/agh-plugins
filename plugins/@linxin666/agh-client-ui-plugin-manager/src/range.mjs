// Range evaluation for the update gate. Ordered comparison only, so a prerelease host is compared
// the same way an incl-prerelease check does. An unparsable declaration is unverifiable, never low.
import { compareParsed, parsePartialVersion, parseVersion } from './version.mjs'

const MAX_RANGE_LENGTH = 512
const MAX_COMPARATORS = 32
const OPERATOR_PATTERN = /^(>=|<=|>|<|=|\^|~)?(.+)$/

const anyVersion = (major, minor, patch) => ({ major, minor, patch, prerelease: [] })

function floorOf(part) {
  return {
    major: part.major,
    minor: part.minor === undefined ? 0 : part.minor,
    patch: part.patch === undefined ? 0 : part.patch,
    prerelease: part.prerelease,
  }
}

function ceilOf(part) {
  if (part.minor === undefined) return anyVersion(part.major + 1, 0, 0)
  if (part.patch === undefined) return anyVersion(part.major, part.minor + 1, 0)
  return anyVersion(part.major, part.minor, part.patch + 1)
}

function caretCeiling(part) {
  if (part.major > 0 || part.minor === undefined) return anyVersion(part.major + 1, 0, 0)
  if (part.minor > 0 || part.patch === undefined) return anyVersion(part.major, part.minor + 1, 0)
  return anyVersion(part.major, part.minor, part.patch + 1)
}

function tildeCeiling(part) {
  if (part.minor === undefined) return anyVersion(part.major + 1, 0, 0)
  return anyVersion(part.major, part.minor + 1, 0)
}

// Returns a comparator array, or null when the token is not a form this evaluator can decide.
function comparatorOf(token) {
  if (token === '' || token === '*' || token === 'x' || token === 'X') return []
  const match = OPERATOR_PATTERN.exec(token)
  if (match === null) return null
  const operator = match[1] === undefined ? '=' : match[1]
  const part = parsePartialVersion(match[2])
  if (part === undefined) return null
  const floor = floorOf(part)
  if (operator === '^') {
    return [{ op: '>=', v: floor }, { op: '<', v: caretCeiling(part) }]
  }
  if (operator === '~') {
    return [{ op: '>=', v: floor }, { op: '<', v: tildeCeiling(part) }]
  }
  if (operator === '=') {
    if (part.exact) return [{ op: '=', v: floor }]
    return [{ op: '>=', v: floor }, { op: '<', v: ceilOf(part) }]
  }
  if (operator === '>=') return [{ op: '>=', v: floor }]
  if (operator === '>') return part.exact ? [{ op: '>', v: floor }] : [{ op: '>=', v: ceilOf(part) }]
  if (operator === '<') return [{ op: '<', v: floor }]
  if (operator === '<=') return part.exact ? [{ op: '<=', v: floor }] : [{ op: '<', v: ceilOf(part) }]
  return null
}

function hyphenSet(lowText, highText) {
  const low = parsePartialVersion(lowText)
  const high = parsePartialVersion(highText)
  if (low === undefined || high === undefined) return null
  const set = [{ op: '>=', v: floorOf(low) }]
  if (high.exact) set.push({ op: '<=', v: floorOf(high) })
  else set.push({ op: '<', v: ceilOf(high) })
  return set
}

function setOf(alternative) {
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(alternative)
  if (hyphen !== null) return hyphenSet(hyphen[1], hyphen[2])
  const tokens = alternative
    .replace(/~>\s*/g, '~')
    .replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1')
    .split(/\s+/)
    .filter((token) => token !== '')
  if (tokens.length > MAX_COMPARATORS) return null
  const set = []
  for (const token of tokens) {
    const comparators = comparatorOf(token)
    if (comparators === null) return null
    set.push(...comparators)
  }
  return set
}

function holds(version, comparator) {
  const order = compareParsed(version, comparator.v)
  if (comparator.op === '>=') return order >= 0
  if (comparator.op === '>') return order > 0
  if (comparator.op === '<=') return order <= 0
  if (comparator.op === '<') return order < 0
  return order === 0
}

export function satisfiesRange(hostVersion, range) {
  const text = typeof range === 'string' ? range.trim() : ''
  if (text === '' || text.length > MAX_RANGE_LENGTH) return 'unverifiable'
  const host = parseVersion(hostVersion)
  if (host === undefined) return 'unverifiable'
  let satisfied = false
  for (const alternative of text.split('||').map((part) => part.trim())) {
    const set = setOf(alternative)
    if (set === null) return 'unverifiable'
    if (set.every((comparator) => holds(host, comparator))) satisfied = true
  }
  return satisfied ? 'satisfied' : 'host-too-low'
}

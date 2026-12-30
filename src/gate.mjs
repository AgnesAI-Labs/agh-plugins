import { satisfiesRange } from './range.mjs'
import { displayMinimumVersion } from './version.mjs'

const VERDICTS = new Set(['satisfied', 'host-too-low', 'unverifiable'])

export function gateVerdict(runtime, requires) {
  const range = typeof requires === 'string' ? requires.trim() : ''
  if (range === '') return 'unverifiable'
  const verdict = satisfiesRange(runtime, range)
  return VERDICTS.has(verdict) ? verdict : 'unverifiable'
}

export function runtimeGateRows(input) {
  const requires = typeof input?.requires === 'string' ? input.requires.trim() : ''
  const runtime = typeof input?.runtime === 'string' ? input.runtime.trim() : ''
  const rows = []
  if (requires !== '') {
    rows.push({
      requires: displayMinimumVersion(requires),
      runtime: runtime === '' ? 'unknown' : runtime,
      verdict: gateVerdict(runtime, requires),
    })
  }
  return {
    rows,
    note:
      requires === ''
        ? 'No runtime range was supplied; a release without a declared range is not gated.'
        : 'A host-too-low verdict blocks the update; an unverifiable declaration is also blocked and is never reported as an old runtime.',
  }
}

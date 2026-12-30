/**
 * The projection registration outcome, so a host that does not serve the
 * projections surface is visible in a tool reply instead of silently skipped.
 */
let state = 'not attempted'

export function setProjectionState(value) {
  state = String(value)
  return state
}

export function projectionState() {
  return state
}

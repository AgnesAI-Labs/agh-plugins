import { ALLOWED_REACTIONS } from './client.mjs'

// Suppression windows mirror the Pi integration so a failing tool cannot make
// the pet celebrate a second later, and error speech stays rate limited.
export const ERROR_SUCCESS_SUPPRESSION_MS = 5_000
export const ERROR_SPEECH_MIN_INTERVAL_MS = 20_000

export const ERROR_SPEECH_POOL = Object.freeze(['Something failed', 'Needs another look', 'Hit a snag', 'Not quite there'])

const BOUNDED_COMMAND_SLICE = 300
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----/i
const TEST_COMMAND = /\b(test|vitest|jest|pytest|npm\s+test|pnpm\s+test|yarn\s+test|cargo\s+test|go\s+test)\b/i

export const REACTION_GUIDE = Object.freeze([
  ['idle', 'Session closed or nothing is happening'],
  ['thinking', 'A reply is being composed'],
  ['working', 'A non-editing tool is running'],
  ['editing', 'A file is being written, edited or patched'],
  ['running', 'A shell command is running'],
  ['testing', 'A shell command looks like a test run'],
  ['waiting', 'Waiting for input or for a long operation'],
  ['waving', 'A session starts'],
  ['success', 'A turn finished without tool failures'],
  ['error', 'A tool call failed'],
  ['celebrating', 'A milestone the user asked about'],
])

export function isReaction(value) {
  return typeof value === 'string' && ALLOWED_REACTIONS.includes(value)
}

export function assertReaction(value) {
  if (!isReaction(value)) throw new Error(`Unknown OpenPets reaction: ${String(value).slice(0, 40)}`)
  return value
}

export function validateSpeech(message) {
  if (typeof message !== 'string') throw new Error('OpenPets speech must be a string.')
  const trimmed = message.trim()
  if (trimmed.length < 1 || trimmed.length > 140) throw new Error('OpenPets speech must be 1 to 140 characters.')
  if (/[\0\r\n]/.test(trimmed)) throw new Error('OpenPets speech must be a single line.')
  if (PRIVATE_KEY_BLOCK.test(trimmed)) throw new Error('OpenPets speech must not contain private keys.')
  return trimmed
}

export function pickErrorSpeech(random = Math.random) {
  const index = Math.max(0, Math.min(ERROR_SPEECH_POOL.length - 1, Math.floor(random() * ERROR_SPEECH_POOL.length)))
  return ERROR_SPEECH_POOL[index] ?? ERROR_SPEECH_POOL[0]
}

export function shouldIgnoreTool(toolName) {
  if (typeof toolName !== 'string') return true
  const normalized = toolName.toLowerCase().replace(/[^a-z0-9_:/.-]+/g, '_')
  return /(?:^|[_:/.-])openpets(?:[_:/.-]|$)/.test(normalized) || /^openpets_(?:status|say|react|help)$/.test(normalized)
}

function isTestLikeArgs(args) {
  const command =
    typeof args === 'object' && args !== null && typeof args.command === 'string'
      ? args.command.slice(0, BOUNDED_COMMAND_SLICE)
      : ''
  return TEST_COMMAND.test(command)
}

export function reactionForToolActivity(toolName, args) {
  const normalized = typeof toolName === 'string' ? toolName.toLowerCase() : ''
  if (!normalized || shouldIgnoreTool(normalized)) return undefined
  if (/edit|write|patch|apply/.test(normalized)) return 'editing'
  if (/bash|shell|terminal|exec|command/.test(normalized)) return isTestLikeArgs(args) ? 'testing' : 'running'
  return 'working'
}

export function reactionForTurnEnd(reason) {
  if (reason === 'completed') return 'success'
  if (reason === 'error' || reason === 'blocked') return 'error'
  // Budget, park, max_steps, interrupted and aborted ends are not achievements.
  if (reason === 'aborted' || reason === 'interrupted') return 'idle'
  return undefined
}

export function reactionTable() {
  const rows = ['| Reaction | When to use |', '| --- | --- |']
  for (const [reaction, when] of REACTION_GUIDE) rows.push(`| ${reaction} | ${when} |`)
  return rows.join('\n')
}

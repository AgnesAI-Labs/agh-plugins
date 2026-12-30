/**
 * Claude Code CLI invocation planner and result reader.
 *
 * The original package only built argv for a host agent-harness service and
 * parsed the JSON result envelope. This module keeps that logic as pure
 * functions so it can run without any host service.
 */

export const ADAPTER_ID = 'claude-code'
export const ADAPTER_LABEL = 'Claude Code'
export const DEFAULT_COMMAND = 'claude'
export const DOCS_URL = 'https://code.claude.com/docs/en/headless'

export const ONESHOT_FLAGS = ['-p', '--output-format', 'json', '--dangerously-skip-permissions']
export const STREAM_FLAGS = [
  '-p',
  '--output-format',
  'stream-json',
  '--verbose',
  '--input-format',
  'stream-json',
  '--include-partial-messages',
]
export const MANUAL_FLAGS = ['--permission-prompt-tool=stdio', '--permission-mode', 'default']

const MANUAL_ONESHOT_REFUSAL =
  'A manual permission profile cannot use the one-shot command: it has no channel to ask for approval. Use stream-json mode or set permission mode to auto.'

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function trimmed(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text === '' ? undefined : text
}

export function commandOf(command) {
  return trimmed(command) ?? DEFAULT_COMMAND
}

export function permissionModeOf(mode) {
  return mode === 'manual' ? 'manual' : 'auto'
}

/** Inline settings win over a settings file path, exactly like the original adapter. */
export function settingsArgs(settingsJson, settingsPath) {
  const inline = trimmed(settingsJson)
  if (inline !== undefined) {
    let parsed
    try {
      parsed = JSON.parse(inline)
    } catch {
      throw new Error('settingsJson is not valid JSON: ' + inline.slice(0, 80))
    }
    if (!isRecord(parsed)) throw new Error('settingsJson must be a JSON object')
    return ['--settings', JSON.stringify(parsed)]
  }
  const path = trimmed(settingsPath)
  return path === undefined ? [] : ['--settings', path]
}

function optionalFlagArgs(profile) {
  const argv = []
  const model = trimmed(profile.model)
  if (model !== undefined) argv.push('--model', model)
  const effort = trimmed(profile.reasoningEffort)
  if (effort !== undefined) argv.push('--effort', effort)
  const agent = trimmed(profile.agent)
  if (agent !== undefined) argv.push('--agent', agent)
  return argv
}

function trailingArgs(profile) {
  const list = Array.isArray(profile.args) ? profile.args : []
  return list.filter((entry) => typeof entry === 'string' && entry !== '')
}

/** One-shot command line; the prompt travels on standard input, never in argv. */
export function oneshotArgv(profile = {}) {
  if (permissionModeOf(profile.permissions) === 'manual') throw new Error(MANUAL_ONESHOT_REFUSAL)
  const argv = [commandOf(profile.command), ...ONESHOT_FLAGS]
  argv.push(...optionalFlagArgs(profile))
  argv.push(...settingsArgs(profile.settingsJson, profile.settingsPath))
  argv.push(...trailingArgs(profile))
  return argv
}

/** Persistent streaming command line; the session host drives stdin/stdout NDJSON. */
export function streamArgv(profile = {}) {
  const argv = [commandOf(profile.command), ...STREAM_FLAGS]
  if (permissionModeOf(profile.permissions) === 'manual') argv.push(...MANUAL_FLAGS)
  else argv.push('--dangerously-skip-permissions')
  argv.push(...optionalFlagArgs(profile))
  argv.push(...settingsArgs(profile.settingsJson, profile.settingsPath))
  argv.push(...trailingArgs(profile))
  return argv
}

export function planArgv(profile = {}, mode = 'one-shot') {
  if (mode === 'stream-json') return { mode, argv: streamArgv(profile), stdin: 'ndjson-messages' }
  return { mode: 'one-shot', argv: oneshotArgv(profile), stdin: 'prompt-text' }
}

function firstNonEmptyLine(text) {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const line2 = line.trim()
    if (line2 !== '') return line2
  }
  return undefined
}

export function parseEnvelope(stdout) {
  const text = String(stdout ?? '').trim()
  if (text === '') return undefined
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(parsed) || parsed.type !== 'result') return undefined
  return parsed
}

function subtypeError(subtype) {
  const name = typeof subtype === 'string' && subtype !== '' ? subtype : undefined
  return name === undefined
    ? 'Claude Code reported an error'
    : 'Claude Code reported subtype "' + name + '"'
}

/** Reads the one-shot result envelope: ok text, failure error and session id. */
export function interpret({ stdout, stderr } = {}) {
  const envelope = parseEnvelope(stdout)
  if (envelope === undefined) {
    return {
      ok: false,
      text: '',
      error: firstNonEmptyLine(stderr) ?? 'Claude Code printed no JSON result envelope',
    }
  }
  const text = typeof envelope.result === 'string' ? envelope.result : ''
  const sessionId =
    typeof envelope.session_id === 'string' && envelope.session_id !== '' ? envelope.session_id : undefined
  const session = sessionId === undefined ? {} : { sessionId }
  if (envelope.is_error === true) {
    const error = text === '' ? subtypeError(envelope.subtype) : text
    return { ok: false, text, error, ...session }
  }
  return { ok: true, text, ...session }
}

export { MANUAL_ONESHOT_REFUSAL }

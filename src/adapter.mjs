/**
 * Claude Code headless CLI adapter.
 *
 * Pure functions only: this module builds argv and reads the one-shot JSON
 * result envelope. It never starts a process and never touches the network.
 */

export const ADAPTER_ID = 'claude-code'
export const ADAPTER_LABEL = 'Claude Code'
export const ADAPTER_DESCRIPTION = 'Runs Claude Code in headless print mode and reads its JSON result envelope.'
export const DEFAULT_COMMAND = 'claude'
export const DOCS_URL = 'https://code.claude.com/docs/en/headless'
export const VERSION_ARGS = Object.freeze(['--version'])
export const PROTOCOL_KIND = 'claude-stream-json'

/** Fixed flags of the one-shot print mode; permission flags are appended per mode. */
const ONE_SHOT_FLAGS = Object.freeze(['-p', '--output-format', 'json'])

/** Fixed flags of the persistent stream-json protocol launch. */
const STREAM_FLAGS = Object.freeze([
  '-p',
  '--output-format',
  'stream-json',
  '--verbose',
  '--input-format',
  'stream-json',
  '--include-partial-messages',
])

export const MANUAL_ONE_SHOT_REFUSAL =
  'Claude Code one-shot invocation cannot ask for permissions; use the persistent stream-json session or set permissions to auto'

export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : ''
}

export function commandOf(profile) {
  const configured = trimmed(profile?.command)
  return configured === '' ? DEFAULT_COMMAND : configured
}

export function permissionMode(profile) {
  return profile?.permissions === 'manual' ? 'manual' : 'auto'
}

function permissionFlags(profile) {
  return permissionMode(profile) === 'manual'
    ? ['--permission-prompt-tool=stdio', '--permission-mode', 'default']
    : ['--dangerously-skip-permissions']
}

export function settingsArgs(profile) {
  if (isRecord(profile?.settings)) return ['--settings', JSON.stringify(profile.settings)]
  const settingsPath = trimmed(profile?.settingsPath)
  return settingsPath === '' ? [] : ['--settings', settingsPath]
}

function optionalFlags(profile) {
  const flags = []
  const model = trimmed(profile?.model)
  if (model !== '') flags.push('--model', model)
  const effort = trimmed(profile?.reasoningEffort)
  if (effort !== '') flags.push('--effort', effort)
  const agent = trimmed(profile?.agent)
  if (agent !== '') flags.push('--agent', agent)
  flags.push(...settingsArgs(profile))
  for (const value of profile?.args ?? []) {
    if (typeof value === 'string') flags.push(value)
  }
  return flags
}

function fixedFlags(profile) {
  return permissionMode(profile) === 'manual'
    ? ['--permission-prompt-tool=stdio', '--permission-mode', 'default']
    : ['--dangerously-skip-permissions']
}

/**
 * One-shot launch plan. Returns a refusal in `manual` mode because the print
 * mode cannot answer permission prompts; callers turn that into error text.
 */
export function oneShotPlan(profile) {
  if (permissionMode(profile) === 'manual') return { refused: MANUAL_ONE_SHOT_REFUSAL }
  return {
    argv: [commandOf(profile), ...ONE_SHOT_FLAGS, ...fixedFlags(profile), ...optionalFlags(profile)],
    stdin: 'prompt',
  }
}

/** Persistent stream-json launch plan; the session host owns stdin/stdout. */
export function streamPlan(profile) {
  return {
    protocol: PROTOCOL_KIND,
    argv: [commandOf(profile), ...STREAM_FLAGS, ...fixedFlags(profile), ...optionalFlags(profile)],
  }
}

function firstNonEmptyLine(text) {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const line2 = line.trim()
    if (line2 !== '') return line2
  }
  return undefined
}

function parseEnvelope(stdout) {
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
  const name = trimmed(subtype)
  return name === '' ? 'Claude Code reported an error' : 'Claude Code reported subtype "' + name + '"'
}

/** Map captured process output to the adapter result shape. */
export function interpret({ stdout = '', stderr = '', exitCode = null } = {}) {
  const envelope = parseEnvelope(stdout)
  if (envelope === undefined) {
    return {
      ok: false,
      text: '',
      error: firstNonEmptyLine(stderr) ?? 'Claude Code printed no JSON result envelope',
      exitCode,
    }
  }
  const text = typeof envelope.result === 'string' ? envelope.result : ''
  const sessionId = trimmed(envelope.session_id)
  const session = sessionId === '' ? {} : { sessionId }
  if (envelope.is_error === true) {
    const error = text === '' ? subtypeError(envelope.subtype) : text
    return { ok: false, text, error, exitCode, ...session }
  }
  return { ok: true, text, exitCode, ...session }
}

/** Readable text for a spawn failure, instead of a thrown error. */
export function spawnFailure(command, error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  const hint =
    code === 'ENOENT'
      ? ' Claude Code must be installed and resolvable through the configured command or PATH.'
      : ''
  const reason = error?.message || code || 'unknown error'
  return 'Could not start "' + command + '": ' + reason + '.' + hint
}

/** Describe the adapter surface, used by the launch-plan tool. */
export function adapterInfo() {
  return {
    id: ADAPTER_ID,
    label: ADAPTER_LABEL,
    description: ADAPTER_DESCRIPTION,
    defaultCommand: DEFAULT_COMMAND,
    docsUrl: DOCS_URL,
    versionArgs: [...VERSION_ARGS],
    protocol: PROTOCOL_KIND,
  }
}

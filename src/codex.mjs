/**
 * Codex CLI adapter core, carried over from the upstream bundle.
 *
 * The upstream package registered this adapter through a host service that only
 * exists in the original loader. Here the same invocation plan and event-stream
 * interpretation run behind Agnes tools, so the behaviour is unchanged and no
 * host service is required.
 */

export const id = 'codex'

export const label = 'Codex'

export const description = 'Runs the OpenAI Codex CLI in exec mode and reads its JSONL event stream.'

export const defaultCommand = 'codex'

export const docsUrl = 'https://developers.openai.com/codex/cli/reference'

export const versionArgs = ['--version']

/** Streaming protocol the upstream host drove over stdio for persistent sessions. */
export const protocolKind = 'codex-app-server'

/** Codex profile names allow letters, digits, underscore and hyphen only. */
export const CLI_PROFILE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

export const DEFAULT_TIMEOUT_MS = 600000

export const MAX_TIMEOUT_MS = 86400000

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function trimmedString(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function commandOf(profile) {
  return trimmedString(profile.command) ?? defaultCommand
}

/**
 * Normalise the raw tool input into the profile shape the adapter expects.
 * Throws on values the CLI cannot accept, so callers can report a readable error.
 */
export function normalizeProfile(input = {}) {
  if (!isRecord(input)) throw new Error('profile must be an object')
  const permissions = input.permissions ?? 'auto'
  if (permissions !== 'auto' && permissions !== 'manual') {
    throw new Error('permissions must be "auto" or "manual"')
  }
  const cliProfile = trimmedString(input.cliProfile)
  if (cliProfile !== undefined && !CLI_PROFILE_PATTERN.test(cliProfile)) {
    throw new Error('cliProfile must be 1-64 letters, digits, underscores or hyphens')
  }
  const command = trimmedString(input.command)
  if (command !== undefined && command.includes('\0')) throw new Error('command must not contain NUL')
  let args = []
  if (input.args !== undefined) {
    if (!Array.isArray(input.args) || input.args.some((value) => typeof value !== 'string')) {
      throw new Error('args must be an array of strings')
    }
    args = input.args.filter((value) => value !== '')
  }
  let env
  if (input.env !== undefined) {
    if (!isRecord(input.env)) throw new Error('env must be an object of string values')
    env = {}
    for (const [key, value] of Object.entries(input.env)) {
      if (typeof value !== 'string') throw new Error('env values must be strings')
      if (key === '' || key.includes('=') || key.includes('\0')) throw new Error('env keys must be names')
      env[key] = value
    }
  }
  const cwd = trimmedString(input.cwd)
  let timeoutMs = DEFAULT_TIMEOUT_MS
  if (input.timeoutMs !== undefined) {
    if (!Number.isInteger(input.timeoutMs) || input.timeoutMs < 1000 || input.timeoutMs > MAX_TIMEOUT_MS) {
      throw new Error(`timeoutMs must be an integer between 1000 and ${MAX_TIMEOUT_MS}`)
    }
    timeoutMs = input.timeoutMs
  }
  return {
    command,
    model: trimmedString(input.model),
    reasoningEffort: trimmedString(input.reasoningEffort),
    cliProfile,
    args,
    env,
    cwd,
    timeoutMs,
    permissions,
  }
}

/**
 * The one-shot command line: `codex exec --json --sandbox danger-full-access
 * --skip-git-repo-check`, then `--profile`, `--model`, the reasoning-effort
 * config, the profile args verbatim, and a trailing `-` so Codex reads the
 * prompt from standard input.
 */
export function invocation(profile, input) {
  if ((profile.permissions ?? 'auto') === 'manual') {
    throw new Error(
      'Codex one-shot invocation cannot ask for permissions; use permissions "auto" or run Codex in an interactive shell',
    )
  }
  const argv = [
    commandOf(profile),
    'exec',
    '--json',
    '--sandbox',
    'danger-full-access',
    '--skip-git-repo-check',
  ]
  if (profile.cliProfile !== undefined) argv.push('--profile', profile.cliProfile)
  if (profile.model !== undefined) argv.push('--model', profile.model)
  if (profile.reasoningEffort !== undefined) {
    argv.push('--config', 'model_reasoning_effort=' + JSON.stringify(profile.reasoningEffort))
  }
  argv.push(...(profile.args ?? []))
  argv.push('-')
  return { argv, stdin: input.prompt, cwd: input.cwd }
}

/** Persistent app-server launch plan; a harness must drive the JSON-RPC stream itself. */
export function launchPlan(profile) {
  return { argv: [commandOf(profile), 'app-server', ...(profile.args ?? [])] }
}

function parseEvents(stdout) {
  const events = []
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      const parsed = JSON.parse(trimmed)
      if (isRecord(parsed)) events.push(parsed)
    } catch {
      // A non-JSON line is not an event; keep reading the stream.
    }
  }
  return events
}

function messageText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function eventFailure(event, type) {
  const direct = messageText(event.message)
  if (direct !== undefined) return direct
  if (isRecord(event.error)) {
    const nested = messageText(event.error.message)
    if (nested !== undefined) return nested
  }
  return type === 'turn.failed' ? 'the Codex turn failed' : 'Codex reported an error'
}

/**
 * Read the `codex exec --json` event stream: `thread.started` supplies the
 * session id, the last completed `agent_message` item is the run text, and
 * `turn.failed` or `error` events fail the run.
 */
export function interpret(input) {
  let sessionId
  let lastMessage
  let turnFailure
  let lastError
  for (const event of parseEvents(input?.stdout)) {
    const type = typeof event.type === 'string' ? event.type : ''
    if (type === 'thread.started') {
      const threadId = typeof event.thread_id === 'string' && event.thread_id !== '' ? event.thread_id : undefined
      if (threadId !== undefined) sessionId = threadId
      continue
    }
    if (type === 'item.completed') {
      const item = isRecord(event.item) ? event.item : undefined
      if (item !== undefined && item.type === 'agent_message' && typeof item.text === 'string') {
        lastMessage = item.text
        lastError = undefined
      }
      continue
    }
    if (type === 'turn.failed') {
      turnFailure = eventFailure(event, type)
      continue
    }
    if (type === 'error') lastError = eventFailure(event, type)
  }
  if (turnFailure !== undefined) return { ok: false, text: lastMessage ?? '', error: turnFailure }
  if (lastMessage === undefined) {
    return {
      ok: false,
      text: '',
      error: lastError ?? 'the Codex event stream ended without an agent message',
    }
  }
  return sessionId === undefined
    ? { ok: true, text: lastMessage }
    : { ok: true, text: lastMessage, sessionId }
}

export const adapter = {
  id,
  label,
  description,
  defaultCommand,
  docsUrl,
  versionArgs,
  protocolKind,
}

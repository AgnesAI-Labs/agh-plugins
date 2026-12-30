/* The Antigravity CLI adapter itself: argv construction and result-envelope interpretation.
 *
 * Upstream this was registered into a host service so a harness profile could name the
 * `antigravity` adapter. AGH has no adapter registry, so the same protocol is exposed as
 * three tools over one pure module: `plan` renders the launch, `run` executes the one-shot
 * form and interprets it, and every launch value comes from a single tagged slot list so
 * the rendered plan and the executed argv can never drift apart.
 *
 * The CLI contract is unchanged and comes from the Antigravity headless documentation:
 *
 *   one-shot : agy --prompt=<prompt> --output-format json --dangerously-skip-permissions
 *              [--settings <json|path>] [--app-data-dir <dir>] [--model <id>]
 *              [--effort <level>] [--agent <name>] [profile args...]
 *   acp      : agy [--settings <json|path>] acp [--app-data-dir <dir>] [--agent <name>]
 *              [profile args...]
 *
 * `agy acp` rejects --settings, --model and --effort after the subcommand, so settings go to
 * the root command before `acp`, and model and effort travel over the ACP session instead.
 */

export const ADAPTER_ID = 'antigravity'
export const ADAPTER_LABEL = 'Antigravity'
export const DEFAULT_COMMAND = 'agy'
export const DOCS_URL = 'https://antigravity.google/docs/cli/headless/'
export const VERSION_ARGS = Object.freeze(['--version'])
export const PROTOCOL_KIND = 'acp'
export const PROTOCOL_ID = 'acp'

/** One --prompt argv token is bounded by the operating system argument limit. */
export const MAX_PROMPT_CHARACTERS = 32_000

/** Wrapper scripts that hand `acp` through to the real executable. */
const WRAPPER_COMMANDS = new Set([
  'agy-magpie',
  'agy-magpie.exe',
  'agy-magpie.cmd',
  'agy-magpie.bat',
])

export const PERMISSION_MODES = Object.freeze(['auto', 'manual'])
export const LAUNCH_MODES = Object.freeze(['oneshot', 'acp'])

/** A refusal that names a condition instead of failing with a stack trace. */
export class AdapterError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'AdapterError'
    this.code = code
  }
}

export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function trimmedText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function textOrUndefined(value) {
  const trimmed = trimmedText(value)
  return trimmed === '' ? undefined : trimmed
}

export function firstNonEmptyLine(value) {
  for (const line of String(value ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return undefined
}

export function baseNameOf(command) {
  return (String(command ?? '').split(/[\\/]/).pop() ?? '').toLowerCase()
}

export function isWrapperCommand(command) {
  return WRAPPER_COMMANDS.has(baseNameOf(command))
}

export function commandOf(profile = {}) {
  return textOrUndefined(profile.command) ?? DEFAULT_COMMAND
}

function configuredSettings(profile) {
  const settings = isRecord(profile.settings) && Object.keys(profile.settings).length > 0 ? profile.settings : undefined
  return { settings, settingsPath: textOrUndefined(profile.settingsPath) }
}

/**
 * `settings` wins over `settingsPath`; both become one `--settings` flag. A wrapper script
 * hands its own settings to the real executable and needs `acp` as the first user argument,
 * so a settings override is refused instead of being silently dropped.
 */
function settingsSlots(profile, mode) {
  const { settings, settingsPath } = configuredSettings(profile)
  if (settings === undefined && settingsPath === undefined) return []
  if (isWrapperCommand(commandOf(profile))) {
    throw new AdapterError(
      'wrapper-settings',
      baseNameOf(commandOf(profile)) +
        ' supplies its own --settings and requires acp as the first user argument; use the native executable for custom settings, or isolate state with appDataDir',
    )
  }
  const placement = mode === 'acp'
    ? 'root flag before acp, because agy acp rejects it after the subcommand'
    : 'after the fixed one-shot flags'
  if (settings !== undefined) {
    return [
      { value: '--settings', note: placement },
      { value: JSON.stringify(settings), note: 'inline JSON settings, which win over settingsPath' },
    ]
  }
  return [
    { value: '--settings', note: placement },
    { value: settingsPath, note: 'settings file the CLI reads instead of the default one' },
  ]
}

/**
 * Check the prompt and describe the slot it occupies. A plan may leave the prompt out — the
 * slot is still part of the launch shape, and the note says the run needs a prompt first — but a
 * run must have one, which `requirePrompt` enforces before any process starts.
 */
function promptSlot(prompt, { requirePrompt = false } = {}) {
  const raw = typeof prompt === 'string' ? prompt : ''
  if (raw.length > MAX_PROMPT_CHARACTERS) {
    throw new AdapterError(
      'prompt-too-long',
      'the prompt is ' + raw.length + ' characters; a one-shot prompt travels as one argv token, so this adapter accepts at most ' + MAX_PROMPT_CHARACTERS,
    )
  }
  const blank = raw.trim() === ''
  if (blank && requirePrompt) {
    throw new AdapterError('empty-prompt', 'a one-shot run needs a prompt; the acp mode drives prompts over the session instead')
  }
  return {
    value: '--prompt=<prompt>',
    prompt: true,
    note: blank
      ? 'no prompt yet: the run needs one before it starts; nothing is written to stdin'
      : 'one argv item carrying the prompt (' + raw.length + ' characters); nothing is written to stdin',
  }
}

function assertOneShotPermissions(profile) {
  if ((textOrUndefined(profile.permissions) ?? 'auto') === 'manual') {
    throw new AdapterError(
      'manual-permissions',
      'the Antigravity one-shot launch cannot ask for permissions; use the acp mode, or set permissions to auto',
    )
  }
}

function profileArgs(profile) {
  if (!Array.isArray(profile.args)) return []
  return profile.args
    .filter((item) => typeof item === 'string' && item !== '')
    .map((item) => ({ value: item, note: 'profile argument, one argv item, no shell quoting' }))
}

/**
 * Every argv item in launch order, each tagged with why it sits there. `plan` renders this
 * list as a table and `run` executes it, so the description and the process agree.
 */
export function launchSlots(profile = {}, { mode = 'oneshot', prompt = '', requirePrompt = false } = {}) {
  if (mode !== 'oneshot' && mode !== 'acp') {
    throw new AdapterError('unknown-mode', 'mode must be oneshot or acp')
  }
  const acp = mode === 'acp'
  if (!acp) assertOneShotPermissions(profile)
  const command = commandOf(profile)
  const slots = [
    {
      value: command,
      note: command === DEFAULT_COMMAND ? 'default executable, or the profile command' : 'profile command',
    },
  ]
  const settings = settingsSlots(profile, acp ? 'acp' : 'oneshot')
  const appDataDir = textOrUndefined(profile.appDataDir)
  const agent = textOrUndefined(profile.agent)
  const model = textOrUndefined(profile.model)
  const effort = textOrUndefined(profile.reasoningEffort)

  if (acp) {
    slots.push(...settings)
    slots.push({
      value: 'acp',
      note: settings.length === 0
        ? 'subcommand and first user argument, which wrapper scripts require'
        : 'subcommand, after the root settings flag',
    })
    if (appDataDir !== undefined) {
      slots.push(
        { value: '--app-data-dir', note: 'accepted after the acp subcommand' },
        { value: appDataDir, note: 'login, settings and state directory' },
      )
    }
    if (agent !== undefined) {
      slots.push(
        { value: '--agent', note: 'accepted after the acp subcommand' },
        { value: agent, note: 'agent name for the session' },
      )
    }
    slots.push(...profileArgs(profile))
    return slots
  }

  const promptEntry = promptSlot(prompt, { requirePrompt })
  slots.push(
    promptEntry,
    { value: '--output-format', note: 'fixed for the one-shot form' },
    { value: 'json', note: 'stdout carries one JSON result envelope' },
    { value: '--dangerously-skip-permissions', note: 'auto permission mode only; manual is refused' },
  )
  slots.push(...settings)
  if (appDataDir !== undefined) {
    slots.push(
      { value: '--app-data-dir', note: 'one-shot flag' },
      { value: appDataDir, note: 'login, settings and state directory' },
    )
  }
  if (model !== undefined) {
    slots.push(
      { value: '--model', note: 'one-shot flag; acp sessions set the model as a session config option' },
      { value: model, note: 'model id' },
    )
  }
  if (effort !== undefined) {
    slots.push(
      { value: '--effort', note: 'one-shot flag; acp sessions set effort as a session config option' },
      { value: effort, note: 'reasoning effort level' },
    )
  }
  if (agent !== undefined) {
    slots.push(
      { value: '--agent', note: 'one-shot flag, after --effort' },
      { value: agent, note: 'agent name' },
    )
  }
  slots.push(...profileArgs(profile))
  return slots
}

/**
 * The argv a process needs. The prompt slot is a single token, so the caller seals it with
 * `sealPrompt` before spawning; `plan` never does, because the rendered plan must not echo
 * prompt text.
 */
export function argvOf(slots, prompt = '') {
  return slots.map((slot) => (slot.prompt === true ? '--prompt=' + prompt : slot.value))
}

export function parseEnvelope(stdout) {
  const trimmed = String(stdout ?? '').trim()
  if (trimmed === '') return undefined
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  return isRecord(parsed) ? parsed : undefined
}

/**
 * Read one one-shot result envelope. A SUCCESS status, or an absent status with no error,
 * is success; `conversation_id` is the session id when present.
 */
export function interpret({ stdout = '', stderr = '', exitCode = null } = {}) {
  const envelope = parseEnvelope(stdout)
  if (envelope === undefined) {
    return {
      ok: false,
      text: '',
      error: firstNonEmptyLine(stderr) ?? 'Antigravity printed no JSON result envelope',
      exitCode,
      envelope: false,
    }
  }
  const status = envelope.status === undefined || envelope.status === null ? undefined : String(envelope.status)
  const text = typeof envelope.response === 'string' ? envelope.response : ''
  const message = typeof envelope.error === 'string' && envelope.error.trim() !== '' ? envelope.error : undefined
  const hasError = envelope.error !== undefined && envelope.error !== null && envelope.error !== ''
  const sessionId = typeof envelope.conversation_id === 'string' && envelope.conversation_id !== '' ? envelope.conversation_id : undefined
  if (status === 'SUCCESS' || (status === undefined && !hasError)) {
    return { ok: true, status, text, sessionId, exitCode, envelope: true }
  }
  const failure = message ?? (status === undefined
    ? 'Antigravity reported a failure'
    : 'Antigravity reported status "' + status + '"')
  return { ok: false, status, text, error: failure, sessionId, exitCode, envelope: true }
}

/** The adapter manifest a harness profile or another plugin reads, without any tool chrome. */
export function adapterDescriptor() {
  return {
    id: ADAPTER_ID,
    label: ADAPTER_LABEL,
    defaultCommand: DEFAULT_COMMAND,
    versionArgs: [...VERSION_ARGS],
    docsUrl: DOCS_URL,
    protocol: PROTOCOL_KIND,
    promptTransport: 'argv',
    permissions: [...PERMISSION_MODES],
    launchModes: [...LAUNCH_MODES],
    maxPromptCharacters: MAX_PROMPT_CHARACTERS,
  }
}

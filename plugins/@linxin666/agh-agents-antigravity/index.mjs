/* Antigravity CLI adapter for Agnes Harness.
 *
 * Upstream this package was a host-only bundle that registered an `antigravity` adapter with a
 * sibling plugin's agents-harness service so a profile could select it. AGH has no adapter
 * registry, so the adapter itself becomes the product: the same launch contract and the same
 * result-envelope reading are exposed as three tools over one pure module.
 *
 *   - `antigravity_plan` renders the exact launch for a profile: the one-shot argv with the
 *     prompt as a single --prompt token, or the `agy ... acp` launch a persistent ACP session
 *     drives. Nothing is executed, so it answers offline.
 *   - `antigravity_interpret` reads one one-shot result envelope: a SUCCESS status, or an
 *     absent status with no error, is success; conversation_id becomes the session id.
 *   - `antigravity_run` executes the one-shot form without a shell and reports the envelope.
 *
 * `agy acp` rejects --settings, --model and --effort after the subcommand, so settings move to
 * the root command before `acp`, and model and effort travel over the ACP session instead of
 * argv. A `manual` profile is refused before a process starts, because the one-shot launch
 * cannot ask for permissions.
 */

import { readFileSync } from 'node:fs'
import {
  ADAPTER_ID,
  AdapterError,
  MAX_PROMPT_CHARACTERS,
  adapterDescriptor,
  argvOf,
  interpret,
  launchSlots,
} from './lib/adapter.mjs'
import { DEFAULT_TIMEOUT_MS, MAX_BUFFER, MAX_TIMEOUT_MS, MIN_TIMEOUT_MS, head, runOnce, tail } from './lib/exec.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const str = (description, extra = {}) => ({ [Kind]: 'String', type: 'string', description, ...extra })
const optStr = (description, extra = {}) => ({ ...str(description, extra), [Optional]: 'Optional' })
const integer = (description, extra = {}) => ({ [Kind]: 'Integer', type: 'integer', description, ...extra })
const enumeration = (values, description) => ({
  [Kind]: 'Union',
  description,
  anyOf: values.map((value) => ({ [Kind]: 'Literal', type: 'string', const: value })),
})
const object = (properties) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required: Object.keys(properties).filter((key) => properties[key][Optional] === undefined),
  additionalProperties: false,
})
const arrayOf = (items, description) => ({ [Kind]: 'Array', type: 'array', description, items })
const settingsSchema = (description) => ({
  [Kind]: 'Object',
  type: 'object',
  description,
  properties: {},
  additionalProperties: true,
})

const text = (value) => ({ content: [{ type: 'text', text: String(value) }] })
const fail = (value) => ({ content: [{ type: 'text', text: String(value) }], isError: true })

/** A response longer than this is parsed completely but displayed head-first with a counted note. */
const DISPLAY_LIMIT = 16 * 1024

function describeError(error) {
  if (error instanceof AdapterError) return error.code + ': ' + error.message
  return error instanceof Error ? error.message : String(error)
}

/** Every tool funnels through here, so no refusal escapes as an uncaught throw. */
function guarded(label, inner) {
  return async (args) => {
    try {
      return await inner(args ?? {})
    } catch (error) {
      return fail(label + ' refused: ' + describeError(error))
    }
  }
}

/** One argv slot per table row; a pipe or a line break would break the table, so it is escaped. */
function cell(value) {
  return String(value).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|')
}

function renderPlan(slots) {
  const rows = ['| slot | argv | note |', '| --- | --- | --- |']
  slots.forEach((slot, index) => {
    rows.push('| ' + (index + 1) + ' | ' + cell(slot.value) + ' | ' + cell(slot.note) + ' |')
  })
  return rows.join('\n')
}

const PROFILE_FIELDS = [
  'command',
  'model',
  'reasoningEffort',
  'agent',
  'settings',
  'settingsPath',
  'appDataDir',
  'args',
  'permissions',
]

function profileArguments(args) {
  const profile = {}
  for (const key of PROFILE_FIELDS) {
    if (args[key] !== undefined && args[key] !== null) profile[key] = args[key]
  }
  return profile
}

const profileProperties = (promptDescription, { promptRequired = true } = {}) => ({
  prompt: promptRequired ? str(promptDescription) : optStr(promptDescription),
  command: optStr('Executable to run instead of the agy default. Surrounding whitespace is trimmed.'),
  model: optStr('Model id. A one-shot launch passes it as --model; an acp session sets it as a session config option.'),
  reasoningEffort: optStr('Reasoning effort. A one-shot launch passes it as --effort; an acp session sets it as a session config option.'),
  agent: optStr('Agent name, passed as --agent in both launches.'),
  settings: {
    ...settingsSchema(
      'Settings object serialized as one --settings flag. Takes precedence over settingsPath; in an acp launch it moves before the subcommand.',
    ),
    [Optional]: 'Optional',
  },
  settingsPath: optStr('Settings file used when settings is not an object; passed as --settings <path>.'),
  appDataDir: optStr('Directory for login, settings and state, passed as --app-data-dir.'),
  args: {
    ...arrayOf(str('One argv item.'), 'Extra argv items appended last, one per entry, with no shell quoting.'),
    [Optional]: 'Optional',
  },
  permissions: {
    ...enumeration(['auto', 'manual'], 'auto lets the launch run unattended; manual is refused by the one-shot form. Defaults to auto.'),
    [Optional]: 'Optional',
  },
})

const planTool = {
  name: 'antigravity_plan',
  description:
    'Render the exact Antigravity CLI launch for one profile as a table of argv slots, without starting a process. ' +
    'oneshot builds `agy --prompt=<prompt> --output-format json --dangerously-skip-permissions` followed by --settings, ' +
    '--app-data-dir, --model, --effort and --agent when set; acp builds `agy [--settings] acp [--app-data-dir] [--agent]`, ' +
    'because agy acp rejects those flags after the subcommand. Profile args are appended last, one argv item each. ' +
    'In acp mode the prompt is not part of the launch and may be omitted; a oneshot plan without a prompt still shows the ' +
    'slot the run needs, and antigravity_run refuses an empty prompt. ' +
    'A manual permission mode is refused for oneshot, and a wrapper command that owns --settings is refused.',
  parameters: object({
    ...profileProperties(
      'Prompt for a oneshot launch. Optional: omit it to plan an acp launch, or to see the slot a oneshot run still needs filled.',
      { promptRequired: false },
    ),
    mode: {
      ...enumeration(['oneshot', 'acp'], 'oneshot renders the prompt launch, acp renders the persistent session launch. Defaults to oneshot.'),
      [Optional]: 'Optional',
    },
  }),
  meta: {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: false,
  },
  execute: guarded('antigravity_plan', async (args) => {
    const mode = args.mode === 'acp' ? 'acp' : 'oneshot'
    const slots = launchSlots(profileArguments(args), { mode, prompt: typeof args.prompt === 'string' ? args.prompt : '' })
    return text(renderPlan(slots))
  }),
}

const interpretTool = {
  name: 'antigravity_interpret',
  description:
    'Read one Antigravity one-shot result envelope. A SUCCESS status, or an absent status with no error field, is a success ' +
    'with the `response` text; `conversation_id` is reported as the session id when present. Otherwise the envelope `error` is ' +
    'reported, or `Antigravity reported status "<status>"`. Output that is not a JSON envelope fails with the first stderr line. ' +
    'The verdict is written as text, so a failed CLI run is not reported as a tool error.',
  parameters: object({
    stdout: {
      ...str('Standard output of one Antigravity run.', { default: '' }),
      [Optional]: 'Optional',
    },
    stderr: optStr('Standard error of the same run, used when stdout carries no envelope.'),
    exitCode: {
      ...integer('Exit code of the same run, echoed back with the verdict.', { minimum: 0, maximum: 255 }),
      [Optional]: 'Optional',
    },
  }),
  meta: {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: false,
  },
  execute: guarded('antigravity_interpret', async (args) => {
    const result = interpret({
      stdout: typeof args.stdout === 'string' ? args.stdout : '',
      stderr: typeof args.stderr === 'string' ? args.stderr : '',
      exitCode: Number.isInteger(args.exitCode) ? args.exitCode : null,
    })
    const lines = []
    if (args.exitCode !== undefined && args.exitCode !== null) lines.push('exitCode: ' + args.exitCode)
    lines.push('envelope: ' + (result.envelope ? 'true' : 'false'))
    lines.push('ok: ' + (result.ok ? 'true' : 'false'))
    if (result.status !== undefined) lines.push('status: ' + result.status)
    if (result.sessionId !== undefined) lines.push('sessionId: ' + result.sessionId)
    if (result.error !== undefined) lines.push('reason: ' + result.error)
    lines.push('text: ' + (result.text === '' ? '(none)' : result.text))
    return text(lines.join('\n'))
  }),
}

const runTool = {
  name: 'antigravity_run',
  description:
    'Run the Antigravity CLI once for one profile and read its result envelope: no shell, so the prompt stays one --prompt argv token and ' +
    'nothing is written to stdin. The whole stdout is parsed, so a large envelope is read completely; only a response longer than ' +
    '16 KiB is displayed head-first with a counted note. Reports the exit code, the duration, the envelope status, the response text and the ' +
    'session id. Fails with readable text when the executable is missing, when a manual permission mode or an empty prompt is refused, when ' +
    'the run is cancelled at its timeout, or when stdout is not a JSON envelope. The persistent acp session is not driven here; use ' +
    'antigravity_plan mode acp for that launch.',
  parameters: object({
    ...profileProperties('Prompt sent as one --prompt argv token, at most ' + MAX_PROMPT_CHARACTERS + ' characters; required, because a one-shot run cannot take one from a session.'),
    cwd: optStr('Working directory for the process. Defaults to the host working directory.'),
    env: {
      ...{
        [Kind]: 'Object',
        type: 'object',
        description: 'Extra environment entries added to the inherited environment.',
        properties: {},
        additionalProperties: { [Kind]: 'String', type: 'string' },
      },
      [Optional]: 'Optional',
    },
    timeoutMs: {
      ...integer('Cancel the run after this many milliseconds. Defaults to ' + DEFAULT_TIMEOUT_MS + '.', {
        minimum: MIN_TIMEOUT_MS,
        maximum: MAX_TIMEOUT_MS,
      }),
      [Optional]: 'Optional',
    },
  }),
  meta: {
    isReadOnly: false,
    isDestructive: true,
    isConcurrencySafe: false,
    isOpenWorld: true,
  },
  execute: guarded('antigravity_run', async (args) => {
    const prompt = typeof args.prompt === 'string' ? args.prompt : ''
    const slots = launchSlots(profileArguments(args), { mode: 'oneshot', prompt, requirePrompt: true })
    const argv = argvOf(slots, prompt)
    const run = runOnce(argv, { cwd: args.cwd, env: args.env, timeoutMs: args.timeoutMs })
    if (!run.started) {
      const why = run.errorCode === 'ENOENT'
        ? 'the executable "' + run.command + '" was not found; install the Antigravity CLI, or set command to its absolute path'
        : 'the process could not be started (' + (run.errorCode ?? 'spawn') + '): ' + (run.errorMessage ?? 'unknown error')
      return fail('antigravity_run failed: ' + why)
    }
    // The envelope is parsed from the complete stdout; only the displayed text is bounded.
    const verdict = interpret({ stdout: run.stdout, stderr: run.stderr, exitCode: run.exitCode })
    const lines = [
      'command: ' + run.command,
      'argvItems: ' + argv.length,
      'exitCode: ' + (run.exitCode === null ? 'none' : run.exitCode),
      'durationMs: ' + run.durationMs,
      'envelope: ' + (verdict.envelope ? 'true' : 'false'),
      'ok: ' + (verdict.ok ? 'true' : 'false'),
    ]
    if (run.timedOut) lines.push('timedOut: true (the run was cancelled at ' + run.timeoutMs + ' ms)')
    if (run.outputExceeded) lines.push('outputExceeded: true (stdout or stderr passed ' + MAX_BUFFER + ' bytes and was cut)')
    if (verdict.status !== undefined) lines.push('status: ' + verdict.status)
    if (verdict.sessionId !== undefined) lines.push('sessionId: ' + verdict.sessionId)
    const reason = run.timedOut && !verdict.envelope
      ? 'the run was cancelled at ' + run.timeoutMs + ' ms before it printed a result envelope'
      : verdict.error
    if (reason !== undefined) lines.push('reason: ' + reason)
    lines.push('text: ' + (verdict.text === '' ? '(none)' : head(verdict.text, DISPLAY_LIMIT)))
    if (verdict.text.length > DISPLAY_LIMIT) {
      lines.push('textTruncated: true (' + verdict.text.length + ' characters; the first ' + DISPLAY_LIMIT + ' are shown)')
    }
    if (!verdict.ok && run.stderr.trim() !== '') lines.push('stderr: ' + tail(run.stderr).trim())
    return verdict.ok ? text(lines.join('\n')) : fail(lines.join('\n'))
  }),
}

export const TOOLS = Object.freeze([planTool, interpretTool, runTool])

export const SKILL_NAME = 'antigravity-cli'
export const SKILL_DESCRIPTION =
  'Drive the Antigravity headless CLI from Agnes Harness: build the exact launch for a one-shot or acp profile, ' +
  'run the one-shot form, and read the JSON result envelope, including the settings, model, effort and permission rules.'

const SKILL_PATH = new URL('./skills/antigravity-cli/SKILL.md', import.meta.url)

function registerSkill(ctx) {
  let body
  try {
    body = readFileSync(SKILL_PATH, 'utf8')
  } catch (error) {
    ctx.logger?.warn?.('[agh-agents-antigravity] the bundled skill could not be read: ' + describeError(error))
    return false
  }
  try {
    ctx.skills.register({ name: SKILL_NAME, description: SKILL_DESCRIPTION, body })
    return true
  } catch (error) {
    ctx.logger?.warn?.('[agh-agents-antigravity] the bundled skill could not be registered: ' + describeError(error))
    return false
  }
}

export function apply(ctx) {
  for (const tool of TOOLS) ctx.tools.register(tool)
  registerSkill(ctx)
}

export const antigravityAdapter = {
  name: 'agh-agents-antigravity',
  inject: ['tools', 'skills'],
  apply,
}

export { ADAPTER_ID, adapterDescriptor }

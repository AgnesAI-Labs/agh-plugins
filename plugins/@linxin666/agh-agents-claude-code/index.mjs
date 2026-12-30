import { readFileSync } from 'node:fs'
import {
  MANUAL_ONE_SHOT_REFUSAL,
  adapterInfo,
  commandOf,
  interpret,
  isRecord,
  oneShotPlan,
  permissionMode,
  spawnFailure,
  streamPlan,
} from './src/adapter.mjs'
import { DEFAULT_TIMEOUT_MS, runProcess } from './src/process.mjs'

/*
 * Parameters are hand-built TypeBox values (every node carries
 * Symbol.for('TypeBox.Kind')), so the package needs no runtime dependency.
 */
const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const optional = (schema) => ({ ...schema, [Optional]: 'Optional' })
const string = (extra = {}) => ({ [Kind]: 'String', type: 'string', ...extra })
const enumeration = (...values) => ({
  [Kind]: 'Union',
  anyOf: values.map((value) => ({ [Kind]: 'Literal', type: 'string', const: value })),
})

const profileProperties = {
  command: optional(
    string({
      maxLength: 4096,
      description: 'Executable to run. Blank uses "claude"; surrounding whitespace is trimmed.',
    }),
  ),
  model: optional(
    string({ maxLength: 256, description: 'Passed as --model when non-empty; blank keeps the CLI default.' }),
  ),
  reasoningEffort: optional(
    string({ maxLength: 64, description: 'Passed as --effort (low, medium, high, xhigh, max) when non-empty.' }),
  ),
  agent: optional(string({ maxLength: 256, description: 'Passed as --agent when non-empty, selecting a sub-agent.' })),
  settings: optional({
    [Kind]: 'Object',
    type: 'object',
    additionalProperties: true,
    description: 'JSON object serialized inline to --settings; takes precedence over settingsPath.',
  }),
  settingsPath: optional(
    string({ maxLength: 4096, description: 'Path passed as --settings when settings is not an object.' }),
  ),
  args: optional({
    [Kind]: 'Array',
    type: 'array',
    maxItems: 64,
    items: string({ maxLength: 4096 }),
    description: 'Extra argv items appended after the adapter flags, one value per entry, no shell quoting.',
  }),
  permissions: optional(enumeration('auto', 'manual')),
}

const planParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: { ...profileProperties },
}

const runParameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  required: ['prompt'],
  properties: {
    prompt: string({
      minLength: 1,
      maxLength: 200_000,
      description: 'Prompt text written to the CLI standard input.',
    }),
    ...profileProperties,
    cwd: optional(
      string({ maxLength: 4096, description: 'Working directory of the CLI process; defaults to the session cwd.' }),
    ),
    env: optional({
      [Kind]: 'Object',
      type: 'object',
      additionalProperties: string({ maxLength: 8192 }),
      description: 'Extra environment entries added to the inherited environment.',
    }),
    timeoutMs: optional({
      [Kind]: 'Integer',
      type: 'integer',
      minimum: 1_000,
      maximum: 1_800_000,
      description: 'Cancels an overlong run; defaults to five minutes.',
    }),
  },
}

const skillBody = readFileSync(new URL('./skills/claude-code-delegation/SKILL.md', import.meta.url), 'utf8')

export const SKILL_NAME = 'claude-code-delegation'

const RESULT_TEXT_LIMIT = 120_000

const textResult = (text) => ({ content: [{ type: 'text', text }] })
const errorResult = (text) => ({ content: [{ type: 'text', text }], isError: true })

function normalizeText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function profileFromInput(input) {
  const source = isRecord(input) ? input : {}
  return {
    command: normalizeText(source.command),
    model: normalizeText(source.model),
    reasoningEffort: normalizeText(source.reasoningEffort),
    agent: normalizeText(source.agent),
    settings: isRecord(source.settings) ? source.settings : undefined,
    settingsPath: normalizeText(source.settingsPath),
    args: Array.isArray(source.args) ? source.args.filter((value) => typeof value === 'string') : [],
    permissions: source.permissions === 'manual' ? 'manual' : 'auto',
  }
}

function planPayload(input) {
  const profile = profileFromInput(input)
  const oneShot = oneShotPlan(profile)
  return {
    adapter: adapterInfo(),
    command: commandOf(profile),
    permissions: permissionMode(profile),
    oneShot: oneShot.refused === undefined ? oneShot : { refused: oneShot.refused },
    persistent: streamPlan(profile),
    /* Always reported, so an auto plan still shows what manual permissions would do. */
    manualPermissionMode: {
      oneShot: { refused: MANUAL_ONE_SHOT_REFUSAL },
      persistent: streamPlan({ ...profile, permissions: 'manual' }),
    },
    notes: [
      'This package executes the one-shot print mode only; the persistent stream-json plan describes the launch line an external session host would use.',
      oneShot.refused === undefined
        ? 'auto permissions pass --dangerously-skip-permissions, so the CLI may read, write and run commands without confirmation; a manual profile is refused by the one-shot print mode.'
        : 'manual permissions cannot be served by the one-shot print mode, so the one-shot run is refused; only the persistent protocol can answer permission prompts.',
      'manualPermissionMode always reports the manual launch: its one-shot entry is refused before any process starts, and its persistent entry passes --permission-prompt-tool=stdio --permission-mode default.',
      'Each args entry becomes one argv item verbatim; shell syntax is never interpreted.',
    ],
  }
}

function boundedText(value) {
  if (typeof value !== 'string') return ''
  if (value.length <= RESULT_TEXT_LIMIT) return value
  return value.slice(0, RESULT_TEXT_LIMIT) + '\n[truncated after ' + RESULT_TEXT_LIMIT + ' characters]'
}

function formatOutcome(result, command) {
  const payload = { ok: result.ok === true }
  if (result.sessionId !== undefined) payload.sessionId = result.sessionId
  payload.text = boundedText(result.text ?? '')
  if (result.ok !== true) payload.error = result.error ?? 'Claude Code reported an error'
  payload.exitCode = result.exitCode ?? null
  payload.command = command
  const text = JSON.stringify(payload, null, 2)
  return result.ok === true ? textResult(text) : errorResult(text)
}

export const planTool = {
  name: 'claude_code_plan',
  description:
    'Show the exact Claude Code command line the claude-code adapter would use, without starting anything. Returns the one-shot print-mode argv (prompt on stdin) and the persistent stream-json launch argv for the given command, model, effort, agent, settings, extra args and permission mode, plus a manualPermissionMode block showing that a manual profile is refused by the one-shot print mode and what its persistent launch would pass. Use it to check flags or to explain what a run would do before calling claude_code_run. Permission mode auto passes --dangerously-skip-permissions; manual passes --permission-prompt-tool=stdio --permission-mode default.',
  parameters: planParameters,
  meta: {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: false,
  },
  async execute(input) {
    try {
      return textResult(JSON.stringify(planPayload(input), null, 2))
    } catch (error) {
      return errorResult('Could not build the launch plan: ' + (error?.message || String(error)))
    }
  },
}

export const runTool = {
  name: 'claude_code_run',
  description:
    'Run one prompt through Claude Code headless print mode (claude -p --output-format json) and read its JSON result envelope. Returns ok, result text, sessionId and exitCode, or an error with the result text, reported subtype or first stderr line. Claude Code must already be installed and resolvable through the command or PATH. Default permissions skip every confirmation inside cwd, so the directory must be scoped deliberately; manual permissions refuse this one-shot path. One run per call: no follow-up message, no partial streaming and no session replay.',
  parameters: runParameters,
  meta: {
    isReadOnly: false,
    isDestructive: true,
    isConcurrencySafe: false,
    isOpenWorld: true,
  },
  async execute(input) {
    const source = isRecord(input) ? input : {}
    const prompt = typeof source.prompt === 'string' ? source.prompt : ''
    if (prompt.trim() === '') return errorResult('claude_code_run needs a non-empty prompt.')
    const profile = profileFromInput(source)
    const plan = oneShotPlan(profile)
    if (plan.refused !== undefined) return errorResult('refused: ' + plan.refused)
    const [command, ...args] = plan.argv
    const env = isRecord(source.env) ? { ...process.env, ...source.env } : process.env
    const timeoutMs = source.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const run = await runProcess({
      command,
      args,
      stdin: prompt,
      cwd: normalizeText(source.cwd) || undefined,
      env,
      timeoutMs,
    })
    if (run.spawnError) return errorResult(spawnFailure(command, run.spawnError))
    if (run.timedOut) {
      return errorResult('Claude Code did not finish within ' + timeoutMs + ' ms and was stopped.')
    }
    return formatOutcome(interpret({ stdout: run.stdout, stderr: run.stderr, exitCode: run.exitCode }), command)
  },
}

export const tools = [planTool, runTool]

export const main = {
  inject: ['tools', 'skills'],
  apply(ctx) {
    for (const tool of tools) ctx.tools.register(tool)
    ctx.skills.register({
      name: SKILL_NAME,
      description:
        'Use when a task should be handed to the Claude Code CLI: preview the headless launch command, run one prompt, and read its result envelope.',
      body: skillBody,
    })
  },
}

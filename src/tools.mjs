import { runCommand } from './run.mjs'
import {
  ADAPTER_ID,
  ADAPTER_LABEL,
  commandOf,
  interpret,
  planArgv,
  permissionModeOf,
} from './adapter.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const optional = (schema) => ({ ...schema, [Optional]: 'Optional' })
const str = (extra = {}) => ({ [Kind]: 'String', type: 'string', ...extra })
const int = (extra = {}) => ({ [Kind]: 'Integer', type: 'integer', ...extra })
const strArray = (extra = {}) => ({ [Kind]: 'Array', type: 'array', items: str(), ...extra })
const obj = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties,
  required,
})
const literals = (...values) => ({
  [Kind]: 'Union',
  anyOf: values.map((value) => ({ [Kind]: 'Literal', type: 'string', const: value })),
})

const modeSchema = optional({ ...literals('one-shot', 'stream-json'), default: 'one-shot' })
const permissionsSchema = optional({ ...literals('auto', 'manual'), default: 'auto' })
const settingsJsonSchema = optional(str({ maxLength: 20000, description: 'Inline CLI settings as JSON object text.' }))
const settingsPathSchema = optional(str({ maxLength: 4096 }))
const argsSchema = optional(strArray({ maxItems: 64, items: str({ maxLength: 4096 }) }))

const profileProperties = {
  command: optional(str({ maxLength: 4096, description: 'Executable name or path; blank uses claude.' })),
  model: optional(str({ maxLength: 256 })),
  reasoningEffort: optional(str({ maxLength: 32 })),
  agent: optional(str({ maxLength: 128 })),
  settingsJson: settingsJsonSchema,
  settingsPath: settingsPathSchema,
  permissions: permissionsSchema,
  args: argsSchema,
}

function profileFrom(args) {
  return {
    command: args.command,
    model: args.model,
    reasoningEffort: args.reasoningEffort,
    agent: args.agent,
    settingsJson: args.settingsJson,
    settingsPath: args.settingsPath,
    permissions: args.permissions,
    args: args.args,
  }
}

function text(value) {
  return { content: [{ type: 'text', text: value }] }
}

function failure(value) {
  return { content: [{ type: 'text', text: value }], isError: true }
}

function renderArgv(plan, profile) {
  const lines = [
    ADAPTER_LABEL + ' launch plan (' + plan.mode + ')',
    'command: ' + plan.argv[0],
    'permission mode: ' + permissionModeOf(profile.permissions),
    'stdin: ' + plan.stdin,
    '',
    'argv:',
    JSON.stringify(plan.argv, null, 2),
  ]
  return lines.join('\n')
}

function describeSpawnError(command, result) {
  const code = result.spawnError?.code
  if (code === 'ENOENT') {
    return (
      'Could not start "' +
      command +
      '": the executable was not found. Install the Claude Code CLI or pass command with its full path.'
    )
  }
  if (result.timedOut) return 'The "' + command + '" process did not finish before the timeout and was stopped.'
  const first = String(result.stderr ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== '')
  return first ?? ('The "' + command + '" process exited with code ' + String(result.code) + '.')
}

export function registerTools(ctx) {
  ctx.tools.register({
    name: 'claude_code_launch_plan',
    description:
      'Build the Claude Code CLI command line for a headless run without starting it. mode=one-shot returns the print-mode command whose prompt travels on standard input; mode=stream-json returns the persistent NDJSON streaming command. Flags follow the profile fields: model, reasoningEffort, agent, inline settingsJson (wins over settingsPath), permissions=auto adds --dangerously-skip-permissions while permissions=manual adds --permission-prompt-tool=stdio and --permission-mode default, and args are appended one argv value per entry with no shell quoting. A manual one-shot plan is refused because the one-shot path cannot ask for approval. Use this to review the exact argv before running the CLI.',
    parameters: obj({ ...profileProperties, mode: modeSchema }),
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
      replay: 'safe',
      deferLoading: true,
      discoveryGroup: 'Claude Code delegation',
      presentation: {
        title: 'Claude Code launch plan',
        description: 'Shows the exact headless argv for Claude Code without starting a process.',
      },
    },
    async execute(rawArgs) {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
      const profile = profileFrom(args)
      const mode = args.mode === 'stream-json' ? 'stream-json' : 'one-shot'
      try {
        const plan = planArgv(profile, mode)
        return text(renderArgv(plan, profile))
      } catch (error) {
        return failure('Cannot plan this command: ' + (error?.message ?? String(error)))
      }
    },
  })

  ctx.tools.register({
    name: 'claude_code_result',
    description:
      'Read a Claude Code JSON result envelope and report the outcome. Takes the standard output of a print-mode run plus optional standard error and exit code, and answers with ok, the result text, the error text when is_error is true or no envelope was found, and the session id when present. Output that is not one {"type":"result"} object fails with the first stderr line or a fixed message rather than being guessed. Use this to interpret saved CLI output without running anything.',
    parameters: obj(
      {
        stdout: str({ description: 'Captured standard output of a print-mode run.' }),
        stderr: optional(str()),
        exitCode: optional(int()),
      },
      ['stdout'],
    ),
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
      replay: 'safe',
      deferLoading: true,
      discoveryGroup: 'Claude Code delegation',
      presentation: {
        title: 'Claude Code result reader',
        description: 'Parses a print-mode result envelope into outcome, text, error and session id.',
      },
    },
    async execute(rawArgs) {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
      const stdout = typeof args.stdout === 'string' ? args.stdout : ''
      const stderr = typeof args.stderr === 'string' ? args.stderr : ''
      const outcome = interpret({ stdout, stderr })
      const body = {
        ok: outcome.ok,
        text: outcome.text,
        ...(outcome.error === undefined ? {} : { error: outcome.error }),
        ...(outcome.sessionId === undefined ? {} : { sessionId: outcome.sessionId }),
        ...(Number.isInteger(args.exitCode) ? { exitCode: args.exitCode } : {}),
      }
      const header = outcome.ok
        ? 'Claude Code finished: ' + (outcome.text === '' ? 'no result text' : 'result text available')
        : 'Claude Code did not report success'
      return text(header + '\n\n' + JSON.stringify(body, null, 2))
    },
  })

  ctx.tools.register({
    name: 'claude_code_doctor',
    description:
      'Check whether the Claude Code CLI is installed and print its version. Runs the configured executable with --version and reports the first version line, or a readable explanation when the executable is missing or exits unsuccessfully. Use this before delegating work to Claude Code.',
    parameters: obj({
      command: optional(str({ maxLength: 4096, description: 'Executable name or path; blank uses claude.' })),
    }),
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
      replay: 'safe',
      deferLoading: true,
      discoveryGroup: 'Claude Code delegation',
      presentation: {
        title: 'Claude Code availability check',
        description: 'Reports the Claude Code CLI version or a readable not-installed explanation.',
      },
    },
    async execute(rawArgs) {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
      const command = commandOf(args.command)
      const result = await runCommand({
        command,
        argv: ['--version'],
        timeoutMs: 20_000,
      })
      if (result.spawnError) return failure(describeSpawnError(command, result))
      const first = String(result.stdout ?? '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line !== '')
      if (result.timedOut || result.code !== 0) {
        return failure(describeSpawnError(command, result))
      }
      return text(
        'Claude Code is available: ' +
          (first ?? 'version unknown') +
          '\ncommand: ' +
          command +
          '\nheadless print mode: supported\nstreaming protocol: claude-stream-json\nadapter id: ' +
          ADAPTER_ID,
      )
    },
  })

  ctx.tools.register({
    name: 'claude_code_run',
    description:
      'Delegate one headless task to the Claude Code CLI in print mode and return its result text. The prompt travels on standard input, never in argv. Permission mode auto (default) passes --dangerously-skip-permissions so the run is unattended and may modify files in cwd; permissions=manual is refused for the one-shot path because it cannot ask for approval. model, reasoningEffort, agent, settingsJson/settingsPath, args, cwd, envVars and timeoutMs shape the process. A non-zero exit, a timeout, a missing executable or output without a result envelope is reported as a readable error message. Use claude_code_launch_plan first when the exact argv matters.',
    parameters: obj(
      {
        prompt: str({ description: 'Task text sent to the CLI on standard input.' }),
        ...profileProperties,
        cwd: optional(str({ maxLength: 4096 })),
        envVars: optional(strArray({ maxItems: 32, items: str({ maxLength: 4096 }) })),
        timeoutMs: optional(int({ minimum: 1000, maximum: 1800000, default: 300000 })),
      },
      ['prompt'],
    ),
    meta: {
      isReadOnly: false,
      isDestructive: false,
      isConcurrencySafe: false,
      isOpenWorld: true,
      replay: 'never',
      requiresApproval: 'always',
      deferLoading: true,
      discoveryGroup: 'Claude Code delegation',
      costHint: { wallMs: 300000 },
      presentation: {
        title: 'Run Claude Code',
        description: 'Runs one unattended Claude Code print-mode task and returns its result text.',
      },
    },
    async execute(rawArgs, context) {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
      const prompt = typeof args.prompt === 'string' ? args.prompt : ''
      if (prompt.trim() === '') return failure('claude_code_run needs a non-empty prompt.')
      const profile = profileFrom(args)
      let argv
      try {
        argv = planArgv(profile, 'one-shot').argv
      } catch (error) {
        return failure('Cannot run this command: ' + (error?.message ?? String(error)))
      }
      const env = {}
      if (Array.isArray(args.envVars)) {
        for (const entry of args.envVars) {
          if (typeof entry !== 'string') continue
          const index = entry.indexOf('=')
          if (index <= 0) continue
          env[entry.slice(0, index)] = entry.slice(index + 1)
        }
      }
      context?.signal?.throwIfAborted?.()
      const result = await runCommand({
        command: argv[0],
        argv: argv.slice(1),
        stdin: prompt,
        cwd: args.cwd,
        env,
        timeoutMs: args.timeoutMs,
      })
      if (result.spawnError) return failure(describeSpawnError(argv[0], result))
      if (result.timedOut) return failure(describeSpawnError(argv[0], result))
      const outcome = interpret({ stdout: result.stdout, stderr: result.stderr })
      if (!outcome.ok) {
        const message = outcome.error ?? 'Claude Code did not report a result'
        return failure(message + (outcome.text === '' ? '' : '\n\n' + outcome.text))
      }
      const session = outcome.sessionId === undefined ? '' : '\n\nsession: ' + outcome.sessionId
      return text((outcome.text === '' ? 'Claude Code returned an empty result.' : outcome.text) + session)
    },
  })
}

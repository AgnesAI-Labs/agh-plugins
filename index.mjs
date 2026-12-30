import { runProcess } from './src/exec.mjs'
import {
  adapter,
  defaultCommand,
  docsUrl,
  interpret,
  invocation,
  launchPlan,
  normalizeProfile,
  protocolKind,
  versionArgs,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
} from './src/codex.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const text = (maxLength = 4096, minLength = 1) => ({ [Kind]: 'String', type: 'string', minLength, maxLength })
const optional = (schema) => ({ ...schema, [Optional]: 'Optional' })
const enumeration = (...values) => ({
  [Kind]: 'Union',
  anyOf: values.map((value) => ({ [Kind]: 'Literal', const: value, type: 'string' })),
})
const object = (properties) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required: Object.keys(properties).filter((key) => !properties[key][Optional]),
  additionalProperties: false,
})
const list = (items, maxItems) => ({ [Kind]: 'Array', type: 'array', items, minItems: 0, maxItems })
const stringMap = () => ({
  [Kind]: 'Object',
  type: 'object',
  properties: {},
  required: [],
  additionalProperties: text(8192, 0),
})
const integer = (minimum, maximum) => ({ [Kind]: 'Integer', type: 'integer', minimum, maximum })

const profileProperties = {
  command: optional(text(4096)),
  model: optional(text(256)),
  reasoningEffort: optional(text(64)),
  cliProfile: optional({ ...text(64), pattern: '^[A-Za-z0-9_-]+$' }),
  args: optional(list(text(2048, 0), 64)),
  env: optional(stringMap()),
  cwd: optional(text(4096)),
  timeoutMs: optional(integer(1000, MAX_TIMEOUT_MS)),
}

function result(value, details = {}, isError = false) {
  return {
    content: [{ type: 'text', text: value }],
    ...(isError ? { isError: true } : {}),
    structured: { adapter: adapter.id, ...details },
  }
}

function failure(message, details = {}) {
  return result(message, details, true)
}

function stderrHint(stderr) {
  const trimmed = String(stderr ?? '').trim()
  if (trimmed === '') return ''
  const tail = trimmed.length > 800 ? trimmed.slice(trimmed.length - 800) : trimmed
  return `\n\nCodex stderr:\n${tail}`
}

function cwdOf(profile, ctx) {
  if (profile.cwd !== undefined) return profile.cwd
  if (typeof ctx?.cwd === 'string' && ctx.cwd !== '') return ctx.cwd
  return process.cwd()
}

/** Run one Codex turn through the one-shot `codex exec --json` path. */
async function runCodex(args, ctx) {
  if (typeof args?.prompt !== 'string' || args.prompt.trim() === '') {
    return failure('prompt must be a non-empty string.')
  }
  let profile
  try {
    profile = normalizeProfile(args)
  } catch (error) {
    return failure(`Invalid Codex options: ${error.message}`)
  }
  if (profile.permissions === 'manual') {
    return failure(
      'Codex one-shot invocation cannot ask for permissions; use permissions "auto" or run Codex interactively in a terminal.',
    )
  }
  let plan
  try {
    plan = invocation(profile, { prompt: args.prompt, cwd: cwdOf(profile, ctx) })
  } catch (error) {
    return failure(`Codex invocation refused: ${error.message}`)
  }

  const run = await runProcess({
    argv: plan.argv,
    cwd: plan.cwd,
    env: { ...process.env, ...(profile.env ?? {}) },
    stdin: plan.stdin,
    timeoutMs: profile.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    signal: ctx?.signal,
  })

  if (run.error) {
    const code = run.error.code ? ` (${run.error.code})` : ''
    if (run.error.code === 'ENOENT') {
      return failure(
        `Codex CLI "${plan.argv[0]}" was not found${code}. Nothing was started. Pass "command" with the executable path, or paste a captured stream into codex_interpret_stream to read a run without the CLI. Reference: ${docsUrl}`,
        { error: 'ENOENT' },
      )
    }
    return failure(`Codex could not be started${code}: ${run.error.message}`, { error: 'E_SPAWN' })
  }
  if (run.aborted) return failure('Codex run was cancelled before it finished.', { error: 'E_CANCELLED' })
  if (run.timedOut) {
    return failure(
      `Codex run timed out after ${profile.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms and the process was stopped.`,
      { error: 'E_TIMEOUT' },
    )
  }

  const output = interpret({ stdout: run.stdout, stderr: run.stderr, exitCode: run.exitCode })
  const details = {
    exitCode: run.exitCode,
    ...(output.sessionId === undefined ? {} : { sessionId: output.sessionId }),
  }
  if (!output.ok) {
    return failure(`Codex run failed: ${output.error}${stderrHint(run.stderr)}`, { ...details, error: 'E_CODEX_RUN' })
  }
  return result(output.text, { ...details, ok: true })
}

const execProperties = {
  prompt: text(200000),
  permissions: optional(enumeration('auto', 'manual')),
  ...profileProperties,
}

const streamProperties = {
  stdout: text(2000000),
  stderr: optional(text(2000000, 0)),
  exitCode: optional(integer(-1, 255)),
}

const infoProperties = {
  prompt: optional(text(200000)),
  permissions: optional(enumeration('auto', 'manual')),
  ...profileProperties,
}

/** Parse a captured `codex exec --json` stream without starting any process. */
function interpretStream(args) {
  const stdout = typeof args?.stdout === 'string' ? args.stdout : ''
  const stderr = typeof args?.stderr === 'string' ? args.stderr : ''
  const exitCode = Number.isInteger(args?.exitCode) ? args.exitCode : null
  const output = interpret({ stdout, stderr, exitCode })
  const details = { exitCode, ok: output.ok }
  if (output.sessionId !== undefined) details.sessionId = output.sessionId
  if (output.error !== undefined) details.error = output.error
  const summary = {
    ok: output.ok,
    text: output.text,
    ...(output.sessionId === undefined ? {} : { sessionId: output.sessionId }),
    ...(output.error === undefined ? {} : { error: output.error }),
    exitCode,
    note: 'Interpreted offline from the supplied stream; no Codex process was started.',
  }
  if (!output.ok) return failure(`Codex stream interpreted: ${output.error}`, details)
  return result(JSON.stringify(summary, null, 2), details)
}

function executableInfo(args) {
  const profile = normalizeProfile({ ...args, permissions: 'auto' })
  const prompt = typeof args.prompt === 'string' && args.prompt !== '' ? args.prompt : 'example prompt'
  const info = {
    adapter: adapter.id,
    label: adapter.label,
    description: adapter.description,
    defaultCommand,
    docsUrl,
    versionArgs,
    protocol: {
      kind: protocolKind,
      launch: launchPlan(profile).argv,
      note: 'Persistent app-server sessions need a JSON-RPC driver that Agnes does not run; this plugin drives the one-shot exec path only.',
    },
    oneShot: {
      argv: invocation(profile, { prompt, cwd: profile.cwd ?? process.cwd() }).argv,
      stdin: 'the prompt text',
      streamEvents: ['thread.started', 'item.completed (agent_message)', 'turn.failed', 'error'],
    },
    note: 'Argv is never shell-quoted: every args entry is exactly one argument value.',
  }
  return result(JSON.stringify(info, null, 2), { ok: true })
}

export function createTools() {
  return [
    {
      name: 'codex_exec',
      description:
        'Run the OpenAI Codex CLI non-interactively (`codex exec --json`) with the given prompt and return the last agent message. Codex must already be installed and resolvable through `command` or PATH; this plugin bundles no CLI, so if the executable is missing use codex_interpret_stream to read a captured stream instead. Each call runs with `--sandbox danger-full-access` and no approval prompts, so treat it as authority to act in `cwd`. `permissions: manual` is refused because one-shot execution cannot ask for approval.',
      parameters: object(execProperties),
      meta: {
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: false,
        isOpenWorld: true,
        replay: 'never',
        requiresApproval: 'always',
        discoveryGroup: 'Codex CLI',
      },
      execute(args, ctx) {
        return runCodex(args ?? {}, ctx)
      },
    },
    {
      name: 'codex_adapter_info',
      description:
        'Show the Codex CLI adapter descriptor and the exact argv it would build for the supplied options, without starting a process. Use it to check `model`, `reasoningEffort`, `cliProfile`, `args` and `permissions` before running codex_exec.',
      parameters: object(infoProperties),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
        replay: 'safe',
        requiresApproval: 'never',
        discoveryGroup: 'Codex CLI',
      },
      execute(args) {
        try {
          return executableInfo(args ?? {})
        } catch (error) {
          return failure(`Invalid Codex options: ${error.message}`)
        }
      },
    },
    {
      name: 'codex_interpret_stream',
      description:
        'Parse a captured `codex exec --json` JSONL stream offline and return the run text, session id and failure reason exactly as codex_exec does, without starting Codex. Pass the raw stdout lines (for example a saved run, or a stream an operator pasted) in `stdout`; `stderr` and `exitCode` are optional context. Use it to read a saved run on a host where the Codex CLI is not installed.',
      parameters: object(streamProperties),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
        replay: 'safe',
        requiresApproval: 'never',
        discoveryGroup: 'Codex CLI',
      },
      execute(args) {
        try {
          return interpretStream(args ?? {})
        } catch (error) {
          return failure(`Invalid Codex stream: ${error.message}`)
        }
      },
    },
  ]
}

export const main = {
  inject: ['tools'],
  apply(ctx) {
    for (const tool of createTools()) ctx.tools.register(tool)
  },
}

export default main

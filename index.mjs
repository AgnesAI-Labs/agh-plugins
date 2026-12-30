/* Kimi Code harness adapter for AGH.
 *
 * The upstream package was a host-only bundle: it resolved the host's
 * `agentsHarness` service, registered one `kimi-code` adapter row and let the
 * host agent panel own every profile. AGH has no agent-harness driver service,
 * so the same adapter contract is exposed on the surfaces AGH actually offers:
 *
 *   - `kimi_code_invocation` (tools): the pure argv planner. One-shot mode
 *     reproduces `kimi --prompt=<prompt> --output-format stream-json` with
 *     `--model <model>` when the profile names a model and the profile args
 *     appended verbatim; acp mode reproduces `kimi acp` plus the same args.
 *   - `kimi_code_run` (tools): runs that one-shot command line once in a
 *     chosen directory and returns the assistant message, so the adapter is
 *     directly usable without a host driver.
 *   - `kimi_code_interpret` (tools): the pure stream reader for JSONL output
 *     produced elsewhere, e.g. over ssh.
 *   - `skills`: one bundled skill documents the profile-to-argv mapping and
 *     the permission model.
 *
 * Nothing is executed at load time, and the plugin never mutates a profile.
 */

import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const Kind = Symbol.for('TypeBox.Kind')

/* ------------------------------------------------------------------ */
/* Schemas                                                             */
/* ------------------------------------------------------------------ */

const str = (options = {}) => ({ [Kind]: 'String', type: 'string', ...options })
const arrayOfStrings = (options = {}) => ({ [Kind]: 'Array', type: 'array', items: str(), ...options })
const integer = (options = {}) => ({ [Kind]: 'Integer', type: 'integer', ...options })

function obj(properties, required = []) {
  return {
    [Kind]: 'Object',
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  }
}

const TEXT = (text) => ({ content: [{ type: 'text', text }] })
const FAIL = (text) => ({ content: [{ type: 'text', text }], isError: true })

/* ------------------------------------------------------------------ */
/* Adapter contract restated from the upstream package                 */
/* ------------------------------------------------------------------ */

const ADAPTER_ID = 'kimi-code'
const ADAPTER_LABEL = 'Kimi Code'
const ADAPTER_DESCRIPTION =
  'Runs the Kimi Code CLI with stream-json output and reads the final assistant message.'
const DEFAULT_COMMAND = 'kimi'
const DOCS_URL = 'https://www.kimi.com/code/docs/kimi-code-cli/reference/kimi-command.html'
const VERSION_ARGS = ['--version']
const PROTOCOL_KIND = 'acp'
const NO_ASSISTANT_MESSAGE =
  'the Kimi Code event stream ended without an assistant message'

const DEFAULT_TIMEOUT_MS = 120_000
const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 600_000
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024

function commandOf(command) {
  if (typeof command !== 'string') return DEFAULT_COMMAND
  const trimmed = command.trim()
  return trimmed === '' ? DEFAULT_COMMAND : trimmed
}

function modelOf(model) {
  if (typeof model !== 'string') return undefined
  const trimmed = model.trim()
  return trimmed === '' ? undefined : trimmed
}

function profileArgs(args) {
  if (!Array.isArray(args)) return []
  return args.filter((item) => typeof item === 'string' && item !== '')
}

/** One-shot fallback: the prompt is one argv value and no stdin is used. */
function oneShotArgv({ prompt, command, model, args }) {
  const argv = [commandOf(command), `--prompt=${prompt}`, '--output-format', 'stream-json']
  const selected = modelOf(model)
  if (selected !== undefined) argv.push('--model', selected)
  argv.push(...profileArgs(args))
  return argv
}

/** Persistent streaming launch: the acp subcommand plus the profile args. */
function acpArgv({ command, args }) {
  return [commandOf(command), 'acp', ...profileArgs(args)]
}

/* ------------------------------------------------------------------ */
/* Stream interpretation                                               */
/* ------------------------------------------------------------------ */

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value) {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function hasNoToolCalls(value) {
  return value === undefined || value === null || (Array.isArray(value) && value.length === 0)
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

function interpretOutput(stdout) {
  let sessionId
  let preferred
  let fallback
  for (const event of parseEvents(stdout)) {
    if (event.type === 'session.resume_hint') {
      const candidate = nonEmptyString(event.session_id)
      if (candidate !== undefined) sessionId = candidate
    }
    if (event.role === 'assistant' && typeof event.content === 'string') {
      fallback = event.content
      if (event.content !== '' && hasNoToolCalls(event.tool_calls)) preferred = event.content
    }
  }
  const text = preferred ?? fallback
  if (text === undefined) return { ok: false, text: '', error: NO_ASSISTANT_MESSAGE }
  return { ok: true, text, ...(sessionId === undefined ? {} : { sessionId }) }
}

/* ------------------------------------------------------------------ */
/* CLI execution                                                       */
/* ------------------------------------------------------------------ */

function clampTimeout(value) {
  if (!Number.isFinite(value)) return DEFAULT_TIMEOUT_MS
  const rounded = Math.trunc(value)
  if (rounded < MIN_TIMEOUT_MS) return MIN_TIMEOUT_MS
  if (rounded > MAX_TIMEOUT_MS) return MAX_TIMEOUT_MS
  return rounded
}

function tail(text, limit = 2_000) {
  const value = String(text ?? '').trim()
  if (value.length <= limit) return value
  return `...${value.slice(value.length - limit)}`
}

/** Run one argv plan; never throws, always resolves to a shaped result. */
function runArgv(argv, { cwd, timeoutMs }) {
  return new Promise((resolvePromise) => {
    let settled = false
    const done = (value) => {
      if (!settled) {
        settled = true
        resolvePromise(value)
      }
    }
    let child
    try {
      child = execFile(
        argv[0],
        argv.slice(1),
        { cwd, timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true },
        (error, stdout, stderr) => {
          done({
            exitCode: error ? (typeof error.code === 'number' ? error.code : null) : 0,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            failure: error ? String(error.message ?? error) : null,
          })
        },
      )
    } catch (error) {
      done({ exitCode: null, stdout: '', stderr: '', failure: String((error && error.message) || error) })
      return
    }
    if (child && typeof child.on === 'function') {
      child.on('error', (error) => {
        done({ exitCode: null, stdout: '', stderr: '', failure: String((error && error.message) || error) })
      })
    }
  })
}

function adapterSummary(mode, argv) {
  return {
    adapter: {
      id: ADAPTER_ID,
      label: ADAPTER_LABEL,
      description: ADAPTER_DESCRIPTION,
      defaultCommand: DEFAULT_COMMAND,
      versionArgs: VERSION_ARGS,
      docsUrl: DOCS_URL,
    },
    mode,
    protocol: mode === 'acp' ? { kind: PROTOCOL_KIND, launch: { argv } } : null,
    argv,
    stdin: null,
  }
}

/* ------------------------------------------------------------------ */
/* Skills                                                              */
/* ------------------------------------------------------------------ */

function readSkill(relPath) {
  const raw = readFileSync(join(ROOT, relPath), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const frontMatter = raw.match(/^---\n([\s\S]*?)\n---\n?/)
  const fallbackName = relPath.split('/').slice(-2)[0]
  if (!frontMatter) return { name: fallbackName, description: '', body: raw.trim() }
  const nameLine = frontMatter[1].match(/^name:\s*(.+)$/m)
  const descLine = frontMatter[1].match(/^description:\s*(.+)$/m)
  return {
    name: nameLine ? nameLine[1].trim().replace(/^["']|["']$/g, '') : fallbackName,
    description: descLine ? descLine[1].trim().replace(/^["']|["']$/g, '') : '',
    body: raw.slice(frontMatter[0].length).trim(),
  }
}

/* ------------------------------------------------------------------ */
/* Plugin                                                              */
/* ------------------------------------------------------------------ */

export function apply(ctx) {
  ctx.tools.register({
    name: 'kimi_code_invocation',
    description:
      'Plan a Kimi Code CLI command line for a harness profile without running anything. Mode "oneshot" builds `kimi --prompt=<prompt> --output-format stream-json`, adds `--model <model>` for a non-blank model, then appends the profile args verbatim and sends no stdin. Mode "acp" builds the persistent `kimi acp` launch argv with the same args appended. The profile object is never mutated.',
    parameters: obj(
      {
        prompt: str({ description: 'Prompt text for oneshot mode; placed in a single --prompt=<prompt> argv value.' }),
        mode: str({ enum: ['oneshot', 'acp'], description: 'Command line to plan; defaults to oneshot.' }),
        command: str({ description: 'CLI executable for the profile; blank or absent uses `kimi`, surrounding whitespace is trimmed.' }),
        model: str({ description: 'Model name; omitted or blank keeps the CLI default and adds no flag.' }),
        args: arrayOfStrings({ description: 'Extra argv entries appended verbatim, one argv item per entry, with no shell quoting.' }),
      },
      ['prompt'],
    ),
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
    },
    async execute(args) {
      try {
        const prompt = typeof args?.prompt === 'string' ? args.prompt : ''
        const mode = args?.mode === 'acp' ? 'acp' : 'oneshot'
        const argv =
          mode === 'acp'
            ? acpArgv({ command: args?.command, args: args?.args })
            : oneShotArgv({ prompt, command: args?.command, model: args?.model, args: args?.args })
        const summary = adapterSummary(mode, argv)
        const lines = [
          `adapter: ${summary.adapter.id} (${summary.adapter.label})`,
          `mode: ${mode}`,
          `argv: ${JSON.stringify(argv)}`,
          'stdin: none',
          '',
          JSON.stringify(summary, null, 2),
        ]
        return TEXT(lines.join('\n'))
      } catch (error) {
        return FAIL(`Kimi Code invocation planning failed: ${(error && error.message) || String(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'kimi_code_run',
    description:
      'Run the Kimi Code CLI once for a prompt and return the final assistant message. Uses the same one-shot command line as `kimi_code_invocation` (`--prompt=<prompt> --output-format stream-json`, optional `--model`, then the profile args). Returns a readable failure when the CLI is missing, exits non-zero or emits no assistant message.',
    parameters: obj(
      {
        prompt: str({ description: 'Prompt text for the run; bound as one --prompt=<prompt> argv value.' }),
        command: str({ description: 'CLI executable; blank or absent uses `kimi`.' }),
        model: str({ description: 'Model name; blank keeps the CLI default.' }),
        args: arrayOfStrings({ description: 'Extra argv entries appended verbatim.' }),
        cwd: str({ description: 'Working directory for the CLI process; defaults to the session working directory.' }),
        timeoutMs: integer({ description: `Run timeout in milliseconds; defaults to ${DEFAULT_TIMEOUT_MS} and is clamped to ${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}.` }),
      },
      ['prompt'],
    ),
    meta: {
      isReadOnly: false,
      isDestructive: false,
      isConcurrencySafe: false,
      isOpenWorld: true,
    },
    async execute(args, exec) {
      try {
        const prompt = typeof args?.prompt === 'string' ? args.prompt : ''
        const argv = oneShotArgv({ prompt, command: args?.command, model: args?.model, args: args?.args })
        const requestedCwd = typeof args?.cwd === 'string' && args.cwd.trim() !== '' ? args.cwd.trim() : null
        const cwd =
          requestedCwd ??
          (exec && typeof exec.cwd === 'string' && exec.cwd !== '' ? exec.cwd : process.cwd())
        const timeoutMs = clampTimeout(args?.timeoutMs)
        const result = await runArgv(argv, { cwd, timeoutMs })
        const parsed = interpretOutput(result.stdout)
        const header = [`argv: ${JSON.stringify(argv)}`, `cwd: ${cwd}`, `exitCode: ${result.exitCode === null ? 'none' : result.exitCode}`]

        if (result.failure !== null) {
          const reason = /ENOENT|not found/i.test(result.failure)
            ? `Kimi Code CLI "${argv[0]}" was not found. Install it, put it on PATH, or pass the executable as "command".`
            : result.failure
          return FAIL([...header, '', `run failed: ${reason}`].join('\n'))
        }

        if (parsed.ok) {
          const notes = []
          if (result.exitCode !== 0) notes.push(`the CLI exited with code ${result.exitCode}`)
          const stderrTail = tail(result.stderr)
          if (stderrTail !== '') notes.push(`stderr:\n${stderrTail}`)
          const body = [...header, `sessionId: ${parsed.sessionId ?? 'none'}`, '', parsed.text]
          if (notes.length > 0) body.push('', ...notes)
          return TEXT(body.join('\n'))
        }

        const stderrTail = tail(result.stderr)
        const body = [...header, '', `run failed: ${NO_ASSISTANT_MESSAGE}`]
        if (stderrTail !== '') body.push('', `stderr:\n${stderrTail}`)
        return FAIL(body.join('\n'))
      } catch (error) {
        return FAIL(`Kimi Code run failed: ${(error && error.message) || String(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'kimi_code_interpret',
    description:
      'Interpret a Kimi Code stream-json event stream captured elsewhere, such as over ssh. Reads `session.resume_hint` as the session id, prefers the last assistant message with non-empty string content and no tool calls, falls back to the last assistant message with string content, and ignores non-JSON lines. Returns the parsed result as JSON with ok, text, error and sessionId.',
    parameters: obj(
      {
        stdout: str({ description: 'Raw JSONL stdout of one Kimi Code run.' }),
        exitCode: integer({ description: 'Observed exit code of the run, reported alongside the parsed result.' }),
        stderr: str({ description: 'Raw stderr of the run, reported alongside the parsed result.' }),
      },
      ['stdout'],
    ),
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
    },
    async execute(args) {
      try {
        const raw = typeof args?.stdout === 'string' ? args.stdout : ''
        const parsed = interpretOutput(raw)
        const payload = {
          ...parsed,
          events: parseEvents(raw).length,
          exitCode: Number.isFinite(args?.exitCode) ? Math.trunc(args.exitCode) : null,
        }
        const stderrTail = tail(args?.stderr, 1_000)
        const lines = [
          `ok: ${payload.ok}`,
          `events: ${payload.events}`,
          `sessionId: ${payload.sessionId ?? 'none'}`,
          `exitCode: ${payload.exitCode === null ? 'none' : payload.exitCode}`,
        ]
        if (payload.error !== undefined) lines.push(`error: ${payload.error}`)
        if (payload.ok) lines.push('', payload.text)
        if (stderrTail !== '') lines.push('', `stderr:\n${stderrTail}`)
        lines.push('', JSON.stringify(payload, null, 2))
        return TEXT(lines.join('\n'))
      } catch (error) {
        return FAIL(`Kimi Code stream interpretation failed: ${(error && error.message) || String(error)}`)
      }
    },
  })

  const skill = readSkill('skills/kimi-code-harness/SKILL.md')
  ctx.skills.register({ name: skill.name, description: skill.description, body: skill.body })
}

/** AGH loads `agnes.plugins[0].export` and calls `apply(ctx)` on the object. */
export const main = { apply }

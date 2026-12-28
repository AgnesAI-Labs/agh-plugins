/**
 * @linxin666/agh-agents-antigravity — AGH community plugin entry.
 *
 * The upstream package is a host-only bundle that registers an Antigravity CLI
 * adapter into an agents harness service supplied by another host package. AGH
 * has no such harness service and no ACP session driver, so this port keeps the
 * portable half of that adapter:
 *
 *   - `antigravity_adapter`   adapter identity, protocol kind and what AGH cannot host
 *   - `antigravity_plan`      the exact one-shot / ACP argv the upstream adapter built
 *   - `antigravity_interpret` the upstream JSON result-envelope interpretation
 *   - `antigravity_run`       the one-shot path, executed with cwd, env and timeout
 *
 * Argv order, refusal rules and envelope parsing follow the upstream adapter
 * line for line; nothing here guesses a result the CLI did not print.
 */
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const SKILL_PATH = join(HERE, "skills", "antigravity-cli", "SKILL.md")

/* AGH validates tool parameter schemas by their TypeBox.Kind symbol, so the
 * schemas below are TypeBox-compatible without a runtime dependency. */
const Kind = Symbol.for("TypeBox.Kind")
const OptionalMarker = Symbol.for("TypeBox.Optional")

const Type = Object.freeze({
  Object: (properties = {}, options = {}) => ({ [Kind]: "Object", type: "object", properties, ...options }),
  String: (options = {}) => ({ [Kind]: "String", type: "string", ...options }),
  Number: (options = {}) => ({ [Kind]: "Number", type: "number", ...options }),
  Boolean: (options = {}) => ({ [Kind]: "Boolean", type: "boolean", ...options }),
  Array: (items, options = {}) => ({ [Kind]: "Array", type: "array", items, ...options }),
  Literal: (value) => ({ [Kind]: "Literal", const: value, type: typeof value }),
  Union: (anyOf, options = {}) => ({ [Kind]: "Union", anyOf, ...options }),
  Optional: (schema) => ({ ...schema, [OptionalMarker]: "Optional" }),
})

const META_READ = Object.freeze({
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
})

const META_RUN = Object.freeze({
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  isOpenWorld: true,
})

const ADAPTER = Object.freeze({
  id: "antigravity",
  label: "Antigravity",
  description: "Runs the Antigravity headless CLI and reads its JSON result envelope.",
  defaultCommand: "agy",
  docsUrl: "https://antigravity.google/docs/cli/headless/",
  versionArgs: ["--version"],
  protocolKind: "acp",
})

const MAX_PROMPT = 32000
const MAX_ARGS = 64
const DEFAULT_TIMEOUT_MS = 300000
const MAX_TIMEOUT_MS = 1800000
const MAX_CAPTURE = 8 * 1024 * 1024

class AdapterError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function text(value) {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] }
}

function failure(error) {
  const code = error instanceof AdapterError ? error.code : "error"
  const message = error instanceof Error ? error.message : String(error)
  return { content: [{ type: "text", text: `${code}: ${message}` }], isError: true }
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function nonEmptyString(value) {
  return typeof value === "string" && value !== "" ? value : undefined
}

function firstNonEmptyLine(value) {
  for (const line of String(value ?? "").split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed !== "") return trimmed.slice(0, 500)
  }
  return undefined
}

function optionalText(value, field, limit = 4000) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string") throw new AdapterError("invalid-" + field, `${field} must be a string`)
  const trimmed = value.trim()
  if (trimmed === "") return undefined
  if (trimmed.length > limit) throw new AdapterError("invalid-" + field, `${field} must be at most ${limit} characters`)
  return trimmed
}

function optionalStringArray(value, field) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new AdapterError("invalid-" + field, `${field} must be an array of argv strings`)
  if (value.length > MAX_ARGS) throw new AdapterError("invalid-" + field, `${field} accepts at most ${MAX_ARGS} entries`)
  return value.map((entry, index) => {
    if (typeof entry !== "string") throw new AdapterError("invalid-" + field, `${field}[${index}] must be a string`)
    return entry
  })
}

function optionalStringMap(value, field) {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) throw new AdapterError("invalid-" + field, `${field} must be an object of string values`)
  const out = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") throw new AdapterError("invalid-" + field, `${field}.${key} must be a string`)
    out[key] = entry
  }
  return out
}

/** Read the profile-shaped input once so every path sees the same normalized values. */
function readProfile(input = {}) {
  const settings = input.settings
  if (settings !== undefined && settings !== null && !isRecord(settings)) {
    throw new AdapterError("invalid-settings", "settings must be a JSON object")
  }
  const profile = {
    command: optionalText(input.command, "command", 1024),
    model: optionalText(input.model, "model", 200),
    reasoningEffort: optionalText(input.reasoningEffort, "reasoningEffort", 100),
    agent: optionalText(input.agent, "agent", 200),
    settingsPath: optionalText(input.settingsPath, "settingsPath", 2048),
    appDataDir: optionalText(input.appDataDir, "appDataDir", 2048),
    permissions: optionalText(input.permissions, "permissions", 20) ?? "auto",
    args: optionalStringArray(input.args, "args"),
  }
  if (isRecord(settings) && Object.keys(settings).length > 0) profile.settings = settings
  if (profile.permissions !== "auto" && profile.permissions !== "manual") {
    throw new AdapterError("invalid-permissions", 'permissions must be "auto" or "manual"')
  }
  return profile
}

function commandOf(profile) {
  return profile.command ?? ADAPTER.defaultCommand
}

function isMagpieWrapperCommand(command) {
  const base = (String(command).split(/[\\/]/).pop() ?? "").toLowerCase()
  return base === "agy-magpie" || base === "agy-magpie.exe" || base === "agy-magpie.cmd" || base === "agy-magpie.bat"
}

function settingsArgs(profile) {
  const settingsPath = profile.settingsPath
  // The wrapper requires acp in user_args[0] and the CLI keeps only the last
  // --settings value, dropping the wrapper's own custom model config.
  if (isMagpieWrapperCommand(commandOf(profile)) && (profile.settings !== undefined || settingsPath !== undefined)) {
    throw new AdapterError(
      "magpie-settings-conflict",
      "agy-magpie supplies its own --settings and requires acp first; use the native agy command for custom settings, or set appDataDir instead",
    )
  }
  if (profile.settings !== undefined) return ["--settings", JSON.stringify(profile.settings)]
  return settingsPath === undefined ? [] : ["--settings", settingsPath]
}

function appendOptionalTail(argv, profile) {
  if (profile.appDataDir !== undefined) argv.push("--app-data-dir", profile.appDataDir)
  if (profile.agent !== undefined) argv.push("--agent", profile.agent)
  argv.push(...profile.args)
  return argv
}

/** One-shot fallback; refuses manual permissions before any process starts. */
function oneShotArgv(profile, prompt) {
  if (profile.permissions === "manual") {
    throw new AdapterError(
      "permissions-manual",
      "Antigravity one-shot invocation cannot ask for permissions; use the ACP session shape or set permissions to auto",
    )
  }
  const argv = [commandOf(profile), "--prompt=" + prompt, "--output-format", "json", "--dangerously-skip-permissions"]
  argv.push(...settingsArgs(profile))
  if (profile.appDataDir !== undefined) argv.push("--app-data-dir", profile.appDataDir)
  if (profile.model !== undefined) argv.push("--model", profile.model)
  if (profile.reasoningEffort !== undefined) argv.push("--effort", profile.reasoningEffort)
  if (profile.agent !== undefined) argv.push("--agent", profile.agent)
  argv.push(...profile.args)
  return argv
}

/** ACP launch shape: root settings, then `acp`, then the flags the subcommand accepts. */
function acpArgv(profile) {
  const argv = [commandOf(profile), ...settingsArgs(profile), "acp"]
  return appendOptionalTail(argv, profile)
}

function parseEnvelope(stdout) {
  const trimmed = String(stdout ?? "").trim()
  if (trimmed === "") return undefined
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  return isRecord(parsed) ? parsed : undefined
}

/** Exact upstream interpretation of one printed result envelope. */
function interpretOutput(input) {
  const envelope = parseEnvelope(input.stdout)
  if (envelope === undefined) {
    return {
      ok: false,
      text: "",
      error: firstNonEmptyLine(input.stderr) ?? "Antigravity printed no JSON result envelope",
      envelopeFound: false,
    }
  }
  const status = envelope.status === undefined || envelope.status === null ? undefined : String(envelope.status)
  const responseText = typeof envelope.response === "string" ? envelope.response : ""
  const envelopeError =
    typeof envelope.error === "string" && envelope.error.trim() !== "" ? envelope.error : undefined
  const hasError = envelope.error !== undefined && envelope.error !== null && envelope.error !== ""
  const sessionId = nonEmptyString(envelope.conversation_id)
  const result = { envelopeFound: true, status }
  if (sessionId !== undefined) result.sessionId = sessionId
  if (status === "SUCCESS" || (status === undefined && !hasError)) {
    return { ok: true, text: responseText, ...result }
  }
  const reason =
    envelopeError ??
    (status === undefined ? "Antigravity reported a failure" : 'Antigravity reported status "' + status + '"')
  return { ok: false, text: responseText, error: reason, ...result }
}

function runOnce(argv, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    let timedOut = false
    let settled = false
    let child
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        env: { ...process.env, ...(env ?? {}) },
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
      })
    } catch (error) {
      resolve({ spawnError: error, stdout, stderr, exitCode: null, timedOut })
      return
    }
    const collect = (current, chunk) => (current.length >= MAX_CAPTURE ? current : (current + chunk.toString("utf8")).slice(0, MAX_CAPTURE))
    child.stdout?.on("data", (chunk) => {
      stdout = collect(stdout, chunk)
    })
    child.stderr?.on("data", (chunk) => {
      stderr = collect(stderr, chunk)
    })
    const finish = (exitCode, spawnError) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ spawnError, stdout, stderr, exitCode, timedOut })
    }
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill("SIGKILL")
      } catch {
        /* the process may exit between the timeout and the kill */
      }
    }, timeoutMs)
    child.on("error", (error) => finish(null, error))
    child.on("close", (code) => finish(code))
  })
}

const planPathShape = {
  protocol: Type.Optional(
    Type.Union([Type.Literal("one-shot"), Type.Literal("acp"), Type.Literal("both")], {
      description: 'Which launch shape to build; defaults to "both".',
    }),
  ),
  prompt: Type.Optional(
    Type.String({ description: "Prompt text embedded as one --prompt=<prompt> argv token in the one-shot shape." }),
  ),
}

const profileShape = {
  command: Type.Optional(Type.String({ description: "Executable to run; blank uses agy. Surrounding whitespace is trimmed." })),
  model: Type.Optional(Type.String({ description: "Model id passed as --model in the one-shot shape." })),
  reasoningEffort: Type.Optional(Type.String({ description: "Effort level passed as --effort in the one-shot shape." })),
  agent: Type.Optional(Type.String({ description: "Agent name passed as --agent in both shapes." })),
  settings: Type.Optional(
    Type.Object({}, { additionalProperties: true, description: "Inline settings object serialized as --settings <json>." }),
  ),
  settingsPath: Type.Optional(Type.String({ description: "Settings file path used as --settings <path> when settings is absent." })),
  appDataDir: Type.Optional(Type.String({ description: "Directory passed as --app-data-dir to isolate login, settings and state." })),
  args: Type.Optional(Type.Array(Type.String(), { description: "Extra argv entries appended last, one item each, no shell quoting." })),
  permissions: Type.Optional(
    Type.Union([Type.Literal("auto"), Type.Literal("manual")], {
      description: 'Profile permission mode; the one-shot shape refuses "manual".',
    }),
  ),
}

const adapterTool = {
  name: "antigravity_adapter",
  description:
    "Report the Antigravity harness adapter this plugin ports: adapter id, label, default command agy, docs URL, version probe args, the acp protocol kind, and exactly which upstream host behaviours AGH cannot provide. Read-only and offline.",
  parameters: Type.Object({}),
  meta: META_READ,
  async execute() {
    return text({
      ok: true,
      adapter: {
        id: ADAPTER.id,
        label: ADAPTER.label,
        description: ADAPTER.description,
        defaultCommand: ADAPTER.defaultCommand,
        docsUrl: ADAPTER.docsUrl,
        versionArgs: ADAPTER.versionArgs,
        protocolKind: ADAPTER.protocolKind,
      },
      surfaces: ["antigravity_adapter", "antigravity_plan", "antigravity_interpret", "antigravity_run"],
      hostRegistration: {
        available: false,
        reason:
          "The upstream bundle mounted this adapter into a host-agent harness service owned by a separate package, and that package drove ACP sessions. AGH exposes no harness-service or ACP session API, so no adapter row can be registered here; these tools carry the same argv and envelope logic.",
      },
      cliRequired:
        "Antigravity must already be installed and resolvable as agy, or through the command field of antigravity_plan / antigravity_run.",
    })
  },
}

const planTool = {
  name: "antigravity_plan",
  description:
    "Build the exact Antigravity CLI argv without starting a process: the one-shot headless command and/or the acp launch shape, including the upstream settings precedence, refusal rules and flag order. Read-only and deterministic.",
  parameters: Type.Object({
    ...profileShape,
    ...planPathShape,
    cwd: Type.Optional(Type.String({ description: "Reported verbatim as the working directory the run would use." })),
  }),
  meta: META_READ,
  async execute(input) {
    try {
      const args = input ?? {}
      const profile = readProfile(args)
      const protocol = args.protocol ?? "both"
      if (protocol !== "one-shot" && protocol !== "acp" && protocol !== "both") {
        throw new AdapterError("invalid-protocol", 'protocol must be "one-shot", "acp" or "both"')
      }
      const prompt = optionalText(args.prompt, "prompt", MAX_PROMPT)
      const report = {
        ok: true,
        adapter: ADAPTER.id,
        command: commandOf(profile),
        cwd: optionalText(args.cwd, "cwd", 4096) ?? null,
        notes: [],
      }
      if (protocol !== "acp") {
        if (prompt === undefined) {
          report.oneShot = { protocol: "one-shot", requiresPrompt: true, argvTemplate: oneShotArgv(profile, "<prompt>") }
          report.notes.push("one-shot: pass prompt to bind it as one argv token.")
        } else {
          try {
            report.oneShot = { protocol: "one-shot", promptLength: prompt.length, argv: oneShotArgv(profile, prompt) }
          } catch (error) {
            if (!(error instanceof AdapterError)) throw error
            report.oneShot = { protocol: "one-shot", refused: true, code: error.code, error: error.message }
          }
        }
      }
      if (protocol !== "one-shot") {
        try {
          report.acp = { protocol: "acp", kind: ADAPTER.protocolKind, argv: acpArgv(profile) }
          report.notes.push(
            "acp: this argv is informational only. AGH has no ACP session driver, so antigravity_run cannot drive it; the upstream host sent prompts, model and effort over ACP session config.",
          )
        } catch (error) {
          if (!(error instanceof AdapterError)) throw error
          report.acp = { protocol: "acp", refused: true, code: error.code, error: error.message }
        }
      }
      if (profile.settings !== undefined && profile.settingsPath !== undefined) {
        report.notes.push("settings takes precedence over settingsPath; the path is ignored.")
      }
      return text(report)
    } catch (error) {
      return failure(error)
    }
  },
}

const interpretTool = {
  name: "antigravity_interpret",
  description:
    "Interpret one captured Antigravity run: a SUCCESS status, or an absent status without an error, becomes ok with the response text and conversation_id as the session id; other envelopes become a failure with the reported error or status. Non-JSON output fails with the first stderr line. Read-only; nothing is executed.",
  parameters: Type.Object({
    stdout: Type.String({ description: "Captured standard output of the agy process." }),
    stderr: Type.Optional(Type.String({ description: "Captured standard error, used for the failure message when stdout is not an envelope." })),
    exitCode: Type.Optional(Type.Number({ description: "Observed exit code, reported back for context; the upstream interpreter does not consult it." })),
  }),
  meta: META_READ,
  async execute(input) {
    try {
      const args = input ?? {}
      if (typeof args.stdout !== "string") throw new AdapterError("invalid-stdout", "stdout must be a string")
      if (args.stderr !== undefined && args.stderr !== null && typeof args.stderr !== "string") {
        throw new AdapterError("invalid-stderr", "stderr must be a string")
      }
      if (args.exitCode !== undefined && args.exitCode !== null && typeof args.exitCode !== "number") {
        throw new AdapterError("invalid-exitCode", "exitCode must be a number")
      }
      const result = interpretOutput({ stdout: args.stdout, stderr: args.stderr })
      return text({
        ...result,
        exitCode: typeof args.exitCode === "number" ? args.exitCode : null,
        exitCodeConsulted: false,
      })
    } catch (error) {
      return failure(error)
    }
  },
}

const runTool = {
  name: "antigravity_run",
  description:
    "Run the Antigravity headless CLI once with the exact upstream one-shot argv, in a given working directory, with optional environment additions and a hard timeout, then interpret the printed JSON result envelope. This starts an external agent that may read and write files and run commands without confirmation prompts.",
  parameters: Type.Object({
    prompt: Type.String({ description: "Task text sent as one --prompt=<prompt> argv token; no stdin is used." }),
    cwd: Type.Optional(Type.String({ description: "Working directory for the CLI process; defaults to the AGH session working directory." })),
    timeoutMs: Type.Optional(Type.Number({ description: "Hard timeout in milliseconds (default 300000, maximum 1800000)." })),
    env: Type.Optional(
      Type.Object({}, { additionalProperties: true, description: "Extra environment entries added to the inherited environment." }),
    ),
    ...profileShape,
  }),
  meta: META_RUN,
  async execute(input) {
    try {
      const args = input ?? {}
      const profile = readProfile(args)
      const prompt = optionalText(args.prompt, "prompt", MAX_PROMPT)
      if (prompt === undefined) throw new AdapterError("invalid-prompt", "prompt must be a non-blank string")
      const argv = oneShotArgv(profile, prompt)
      const cwd = optionalText(args.cwd, "cwd", 4096)
      const env = optionalStringMap(args.env, "env")
      let timeoutMs = DEFAULT_TIMEOUT_MS
      if (args.timeoutMs !== undefined && args.timeoutMs !== null) {
        if (typeof args.timeoutMs !== "number" || !Number.isFinite(args.timeoutMs)) {
          throw new AdapterError("invalid-timeoutMs", "timeoutMs must be a finite number")
        }
        timeoutMs = Math.min(Math.max(Math.trunc(args.timeoutMs), 1000), MAX_TIMEOUT_MS)
      }
      const shortArgv = argv.map((entry) => (entry.length > 300 ? entry.slice(0, 300) + "…" : entry))
      const base = { argv: shortArgv, cwd: cwd ?? null, timeoutMs, stdinUsed: false }
      const run = await runOnce(argv, { cwd, env, timeoutMs })
      if (run.spawnError) {
        const code = run.spawnError.code ?? "spawn-failed"
        return {
          content: [
            {
              type: "text",
              text: [
                `${code}: could not start "${argv[0]}" (${run.spawnError.message})`,
                `Install the Antigravity CLI so it resolves as "${ADAPTER.defaultCommand}" or pass command. Docs: ${ADAPTER.docsUrl}`,
                JSON.stringify(base, null, 2),
              ].join("\n\n"),
            },
          ],
          isError: true,
        }
      }
      const interpretation = interpretOutput({ stdout: run.stdout, stderr: run.stderr })
      const report = {
        ...base,
        exitCode: run.exitCode,
        timedOut: run.timedOut,
        interpretation,
      }
      if (run.timedOut) {
        return {
          content: [
            {
              type: "text",
              text: `timeout: Antigravity did not finish within ${timeoutMs} ms and was killed.\n\n${JSON.stringify(report, null, 2)}`,
            },
          ],
          isError: true,
        }
      }
      if (!interpretation.ok) {
        const stderrLine = firstNonEmptyLine(run.stderr)
        report.stderrExcerpt = stderrLine ? stderrLine : null
        return {
          content: [
            {
              type: "text",
              text: `antigravity-failed: ${interpretation.error}\n\n${JSON.stringify(report, null, 2)}`,
            },
          ],
          isError: true,
        }
      }
      return text(report)
    } catch (error) {
      return failure(error)
    }
  },
}

const SKILL_META = Object.freeze({
  name: "antigravity-cli",
  description:
    "Use the Antigravity headless CLI (agy) from an AGH session: plan argv, run one-shot prompts, and read the JSON result envelope.",
})

function registerSkill(ctx) {
  if (!ctx.skills || typeof ctx.skills.register !== "function") return
  let body
  try {
    body = readFileSync(SKILL_PATH, "utf8")
  } catch (error) {
    ctx.logger?.warn?.(`antigravity: could not read the bundled skill (${error?.message || error})`)
    return
  }
  try {
    ctx.skills.register({ name: SKILL_META.name, description: SKILL_META.description, body })
  } catch (error) {
    ctx.logger?.warn?.(`antigravity: could not register skill ${SKILL_META.name} (${error?.message || error})`)
  }
}

export const main = {
  name: "agh-agents-antigravity",
  apply(ctx) {
    for (const tool of [adapterTool, planTool, interpretTool, runTool]) {
      ctx.tools.register(tool)
    }
    registerSkill(ctx)
  },
}

export default main

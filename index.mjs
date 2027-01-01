// AGH community plugin: OpenPets for OpenClaw, converted from @open-pets/openclaw 5.0.0 (MIT).
//
// Surface mapping (OpenClaw native plugin -> AGH plugin):
//   - `definePluginEntry({ id: 'openpets' })` plus `api.on('model_call_started')` and
//     `api.on('before_tool_call')` belong to the OpenClaw gateway lifecycle. An AGH host does not
//     deliver those gateway events, so the hook port is not re-registered here and no activity is
//     invented. The OpenPets desktop IPC client (`@open-pets/client`) and its curated speech pool
//     (`@open-pets/agent-events`) are not part of this package either, so no reaction is simulated.
//   - `src/management.ts` (exact command specs, version gating, cold-inventory parsing, nine setup
//     states, postcondition-checked mutation plans) becomes read-only AGH tools that keep the same
//     command shapes and the same state machine, so a plan produced here can be executed by hand or
//     by another agent with identical arguments.
//   - The setup guidance of the upstream README becomes the bundled `openclaw-companion-setup` skill.
//
// Every tool answers with text. A missing `openclaw` CLI, malformed inventory or unsupported host is
// reported as a status value instead of an exception, so a session keeps working on a cold machine.

const Kind = Symbol.for('TypeBox.Kind')

const PACKAGE_NAME = '@open-pets/openclaw'
const PLUGIN_ID = 'openpets'
const MINIMUM_VERSION = '2026.7.1'
const MAX_STRUCTURED_OUTPUT_BYTES = 256 * 1024
const DEFAULT_CLI_TIMEOUT_MS = 15_000
const MAX_CLI_OUTPUT_BYTES = 512 * 1024

function text(value) {
  return { content: [{ type: 'text', text: value }] }
}

function failure(value) {
  return { content: [{ type: 'text', text: value }], isError: true }
}

function stringField(description) {
  return { [Kind]: 'String', type: 'string', description }
}

function booleanField(description) {
  return { [Kind]: 'Boolean', type: 'boolean', description }
}

function numberField(description) {
  return { [Kind]: 'Number', type: 'number', description }
}

function objectSchema(properties) {
  return { [Kind]: 'Object', type: 'object', additionalProperties: false, properties }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Snapshot inputs arrive as JSON text because that is exactly what the OpenClaw CLI prints.
function parseJsonInput(value, label) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (trimmed.length > MAX_STRUCTURED_OUTPUT_BYTES) {
    throw new Error(`${label} exceeds the ${MAX_STRUCTURED_OUTPUT_BYTES} byte structured-output limit.`)
  }
  try {
    return JSON.parse(trimmed)
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error?.message || String(error)}`)
  }
}

function compareVersions(left, right) {
  const a = String(left).split('-')[0].split('.').map(Number)
  const b = String(right).split('-')[0].split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    const x = Number.isFinite(a[index]) ? a[index] : 0
    const y = Number.isFinite(b[index]) ? b[index] : 0
    if (x !== y) return x - y
  }
  return 0
}

function isSupportedOpenClawVersion(version) {
  return compareVersions(version, MINIMUM_VERSION) >= 0
}

function parseOpenClawVersion(output) {
  const match = String(output || '').match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/)
  return match ? match[1] : undefined
}

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

function exactPackageSpec(targetVersion) {
  if (typeof targetVersion !== 'string' || !VERSION_PATTERN.test(targetVersion.trim())) {
    throw new Error(`OpenClaw package version "${String(targetVersion)}" is invalid; pass an exact version such as "5.0.0".`)
  }
  return `${PACKAGE_NAME}@${targetVersion.trim()}`
}

const COMMAND_ACTIONS = ['version', 'list', 'inspect', 'install', 'enable', 'update', 'remove']

function buildCommand(action, targetVersion, openclawPath) {
  const command = typeof openclawPath === 'string' && openclawPath.trim() !== '' ? openclawPath.trim() : 'openclaw'
  switch (action) {
    case 'version': return { command, args: ['--version'] }
    case 'list': return { command, args: ['plugins', 'list', '--json'] }
    case 'inspect': return { command, args: ['plugins', 'inspect', PLUGIN_ID, '--json'] }
    case 'install': return { command, args: ['plugins', 'install', `npm:${exactPackageSpec(targetVersion)}`] }
    case 'enable': return { command, args: ['plugins', 'enable', PLUGIN_ID] }
    case 'update': return { command, args: ['plugins', 'update', exactPackageSpec(targetVersion)] }
    case 'remove': return { command, args: ['plugins', 'uninstall', PLUGIN_ID, '--force'] }
    default: throw new Error(`Unknown OpenClaw command action "${String(action)}".`)
  }
}

function describeCommand(spec) {
  return [spec.command, ...spec.args].join(' ')
}

function parsePluginList(value) {
  if (!isRecord(value) || !Array.isArray(value.plugins)) return undefined
  const plugin = value.plugins.find((entry) => isRecord(entry) && (entry.id === PLUGIN_ID || entry.name === PLUGIN_ID))
  if (plugin === undefined) return {}
  if (!isRecord(plugin) || typeof plugin.enabled !== 'boolean') return undefined
  const dependencyStatus = plugin.dependencyStatus
  if (dependencyStatus === undefined) return { plugin: { enabled: plugin.enabled } }
  if (!isRecord(dependencyStatus) || (dependencyStatus.requiredInstalled !== undefined && typeof dependencyStatus.requiredInstalled !== 'boolean')) return undefined
  return {
    plugin: {
      enabled: plugin.enabled,
      ...(typeof dependencyStatus.requiredInstalled === 'boolean' ? { requiredInstalled: dependencyStatus.requiredInstalled } : {}),
    },
  }
}

function parseOwnedSpecVersion(value) {
  if (typeof value !== 'string') return undefined
  return value.startsWith(`${PACKAGE_NAME}@`) ? value.slice(`${PACKAGE_NAME}@`.length) : undefined
}

function normalizeInspect(value) {
  if (!isRecord(value)) return undefined
  const plugin = value.plugin
  if (!isRecord(plugin)) return undefined
  if (plugin.id !== PLUGIN_ID && plugin.name !== PLUGIN_ID) return undefined
  const status = plugin.status
  const dependencyStatus = plugin.dependencyStatus
  const invalidDependencyStatus =
    dependencyStatus !== undefined &&
    (!isRecord(dependencyStatus) || (dependencyStatus.requiredInstalled !== undefined && typeof dependencyStatus.requiredInstalled !== 'boolean'))
  return {
    invalid:
      (typeof plugin.id !== 'string' && typeof plugin.name !== 'string') ||
      (status !== undefined && status !== 'loaded' && status !== 'disabled' && status !== 'error') ||
      invalidDependencyStatus,
    status: status === 'loaded' || status === 'disabled' || status === 'error' ? status : undefined,
    requiredInstalled: isRecord(dependencyStatus) && typeof dependencyStatus.requiredInstalled === 'boolean' ? dependencyStatus.requiredInstalled : undefined,
    enabled: typeof plugin.enabled === 'boolean' ? plugin.enabled : undefined,
    install: value.install,
    version:
      typeof plugin.version === 'string'
        ? plugin.version
        : isRecord(value.install) && typeof value.install.version === 'string'
          ? value.install.version
          : isRecord(value.install)
            ? parseOwnedSpecVersion(value.install.spec)
            : undefined,
  }
}

function classifyInstallSource(value) {
  if (!isRecord(value) || typeof value.source !== 'string') return 'untracked'
  const owned = typeof value.spec === 'string' && value.spec.startsWith(`${PACKAGE_NAME}@`)
  if (value.source === 'npm' && owned) return 'official-package'
  if (value.source === 'npm' || value.source === 'path' || value.source === 'archive' || value.source === 'clawhub' || value.source === 'git') return 'custom-source'
  return 'untracked'
}

function makeStatus(state, label, details, version, installedVersion, trackedSource) {
  return {
    state,
    label,
    details,
    ...(version ? { version } : {}),
    ...(installedVersion ? { installedVersion } : {}),
    ...(trackedSource ? { trackedSource } : {}),
    canInstall: state === 'not-installed',
    canUpdate: state === 'not-installed' || state === 'installed-disabled' || state === 'installed-enabled',
    canEnable: state === 'installed-disabled',
    canRemove: state === 'installed-disabled' || state === 'installed-enabled',
  }
}

function classifyStatus(input) {
  if (input.hostSupported === false) return makeStatus('unsupported-host', 'Unsupported host', 'OpenClaw management is not supported on this host.')
  if (input.nixMode === true) {
    return makeStatus('management-disabled', 'Managed externally', 'OpenClaw runs in Nix mode; its plugin files and configuration are managed externally.')
  }
  if (!input.version) return makeStatus('unavailable', 'OpenClaw unavailable', 'OpenClaw was not found or did not report a version.')
  if (!isSupportedOpenClawVersion(input.version)) {
    return makeStatus('unsupported-host', 'OpenClaw version unsupported', `OpenClaw ${input.version} is older than the supported ${MINIMUM_VERSION}.`)
  }

  const listed = parsePluginList(input.list)
  if (!listed) return makeStatus('indeterminate', 'Status unavailable', 'OpenClaw returned a malformed plugin list status.', input.version)
  const inspected = normalizeInspect(input.inspect)
  if (!listed.plugin && !inspected) {
    return input.inspectMissing
      ? makeStatus('not-installed', 'Not installed', 'The OpenPets OpenClaw plugin is not installed.', input.version)
      : makeStatus('indeterminate', 'Status unavailable', 'OpenClaw did not return a structured OpenPets plugin inspection.', input.version)
  }
  if (!inspected || inspected.invalid) {
    return makeStatus('invalid', 'Invalid installation', 'OpenClaw returned incomplete or invalid OpenPets plugin metadata.', input.version)
  }
  if (inspected.install === undefined) {
    return makeStatus('invalid', 'Invalid installation', 'OpenClaw did not report the installed OpenPets plugin source.', input.version, inspected.version, 'untracked')
  }
  const sourceCategory = classifyInstallSource(inspected.install)
  if (sourceCategory !== 'official-package') {
    return makeStatus(
      'conflict',
      'Installation conflict',
      'The openpets plugin id is owned by a different or untracked source.',
      input.version,
      inspected.version,
      sourceCategory,
    )
  }
  if (inspected.status === 'error' || listed.plugin?.requiredInstalled === false || inspected.requiredInstalled === false) {
    return makeStatus(
      'invalid',
      'Invalid installation',
      'OpenClaw reports that the installed OpenPets plugin cannot load its dependencies.',
      input.version,
      inspected.version,
      sourceCategory,
    )
  }
  const enabled = listed.plugin?.enabled ?? inspected.enabled
  if (enabled === undefined) {
    return makeStatus(
      'invalid',
      'Invalid installation',
      'OpenClaw did not report whether the installed OpenPets plugin is enabled.',
      input.version,
      inspected.version,
      sourceCategory,
    )
  }
  return makeStatus(
    enabled ? 'installed-enabled' : 'installed-disabled',
    enabled ? 'Installed and enabled' : 'Installed but disabled',
    enabled ? 'OpenClaw has the owned OpenPets plugin enabled.' : 'OpenClaw has the owned OpenPets plugin installed but disabled.',
    input.version,
    inspected.version,
    sourceCategory,
  )
}

const BLOCKED_STATES = ['unsupported-host', 'management-disabled', 'unavailable', 'invalid', 'conflict', 'indeterminate']

function planMutation(status, mutation, targetVersion) {
  if (BLOCKED_STATES.includes(status.state)) return []
  if (mutation === 'remove') return status.state === 'not-installed' ? [] : ['remove']
  if (mutation === 'configure') {
    if (status.state === 'installed-enabled' && status.installedVersion === targetVersion) return []
    if (status.state === 'installed-disabled' && status.installedVersion === targetVersion) return ['enable']
    return [status.state === 'not-installed' ? 'install' : 'update', 'enable']
  }
  if (status.state === 'installed-enabled' && status.installedVersion === targetVersion) return []
  return [status.state === 'not-installed' ? 'install' : 'update', 'enable']
}

function discoveryFromArgs(args) {
  const version = typeof args.version === 'string' && args.version.trim() !== '' ? args.version.trim() : undefined
  return {
    version,
    list: parseJsonInput(args.pluginsList, 'pluginsList'),
    inspect: parseJsonInput(args.pluginInspect, 'pluginInspect'),
    hostSupported: typeof args.hostSupported === 'boolean' ? args.hostSupported : undefined,
    nixMode: typeof args.nixMode === 'boolean' ? args.nixMode : undefined,
    inspectMissing: typeof args.inspectMissing === 'boolean' ? args.inspectMissing : undefined,
  }
}

function targetVersionFromArgs(args) {
  const raw = typeof args.targetVersion === 'string' ? args.targetVersion.trim() : ''
  return raw === '' ? undefined : raw
}

function enumField(values, description) {
  return { [Kind]: 'String', type: 'string', enum: values, description }
}

const DISCOVERY_PROPERTIES = {
  version: stringField('Version reported by `openclaw --version`, for example "2026.7.1".'),
  pluginsList: stringField('JSON text of `openclaw plugins list --json`.'),
  pluginInspect: stringField('JSON text of `openclaw plugins inspect openpets --json`.'),
  targetVersion: stringField('Exact @open-pets/openclaw version to plan for, for example "5.0.0".'),
  hostSupported: booleanField('Set false when this host cannot manage OpenClaw plugins at all.'),
  nixMode: booleanField('Set true when OpenClaw is installed through Nix and its files are managed externally.'),
  inspectMissing: booleanField('Set true when `plugins inspect openpets` reported that the plugin does not exist.'),
  openclawPath: stringField('Path or command name of the OpenClaw CLI; defaults to "openclaw".'),
}

const PREFLIGHT_ACTIONS = ['version', 'list', 'inspect']

function planRows(status, mutation, targetVersion, openclawPath) {
  const rows = PREFLIGHT_ACTIONS.map((action, index) => {
    const spec = buildCommand(action, targetVersion, openclawPath)
    return { step: index + 1, phase: 'preflight', action, command: describeCommand(spec) }
  })
  for (const action of planMutation(status, mutation, targetVersion)) {
    const spec = buildCommand(action, targetVersion, openclawPath)
    rows.push({ step: rows.length + 1, phase: 'mutate', action, command: describeCommand(spec) })
  }
  return rows
}

function statusTool() {
  return {
    name: 'openclaw_plugin_status',
    description:
      'Classify the OpenPets plugin of an OpenClaw installation into one of the nine upstream setup states (unavailable, unsupported-host, management-disabled, not-installed, installed-disabled, installed-enabled, invalid, conflict, indeterminate) from the reported OpenClaw version plus `plugins list --json` and `plugins inspect openpets --json` snapshots. Read-only: it parses the snapshots you supply and never runs a command.',
    parameters: objectSchema(DISCOVERY_PROPERTIES),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute(args = {}) {
      let discovery
      try {
        discovery = discoveryFromArgs(args)
      } catch (error) {
        return failure(`openclaw_plugin_status could not read the supplied snapshots: ${error?.message || String(error)}`)
      }
      const status = classifyStatus(discovery)
      const targetVersion = targetVersionFromArgs(args)
      const nextActions = targetVersion ? planMutation(status, 'configure', targetVersion) : []
      return text(
        JSON.stringify(
          {
            ...status,
            ...(targetVersion ? { targetVersion, nextActions } : {}),
            observed: {
              version: discovery.version ?? null,
              listed: discovery.list === undefined ? 'not supplied' : 'supplied',
              inspected: discovery.inspect === undefined ? 'not supplied' : 'supplied',
            },
          },
          null,
          2,
        ),
      )
    },
  }
}

function planTool() {
  return {
    name: 'openclaw_setup_plan',
    description:
      'Plan the OpenClaw commands that bring the OpenPets plugin to the requested state and print them as a step table: the three preflight discovery commands followed by the exact install, update, enable or uninstall command the upstream management contract would run. Mutations are never executed here; a blocked state returns the preflight steps only.',
    parameters: objectSchema({
      ...DISCOVERY_PROPERTIES,
      mutation: enumField(['configure', 'update', 'remove'], 'Requested mutation; defaults to "configure" (install and enable the target version).'),
    }),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute(args = {}) {
      try {
        const discovery = discoveryFromArgs(args)
        const mutation = typeof args.mutation === 'string' && args.mutation.trim() !== '' ? args.mutation.trim() : 'configure'
        if (!['configure', 'update', 'remove'].includes(mutation)) {
          return failure(`openclaw_setup_plan does not support mutation "${mutation}"; use configure, update or remove.`)
        }
        const targetVersion = targetVersionFromArgs(args)
        if (mutation !== 'remove' && !targetVersion) {
          return failure('openclaw_setup_plan needs an exact targetVersion (for example "5.0.0") for configure and update plans.')
        }
        const status = classifyStatus(discovery)
        const rows = planRows(status, mutation, targetVersion, args.openclawPath)
        return text(JSON.stringify(rows, null, 2))
      } catch (error) {
        return failure(`openclaw_setup_plan could not build a plan: ${error?.message || String(error)}`)
      }
    },
  }
}

function commandTool() {
  return {
    name: 'openclaw_cli_command',
    description:
      'Translate one management action (version, list, inspect, install, enable, update, remove) into the exact OpenClaw CLI command and argument vector used by the OpenPets package, so a human or another agent can run it unchanged. Read-only: the command is described, never executed.',
    parameters: objectSchema({
      action: enumField(COMMAND_ACTIONS, 'Management action to translate.'),
      targetVersion: stringField('Exact @open-pets/openclaw version; required for install and update.'),
      openclawPath: stringField('Path or command name of the OpenClaw CLI; defaults to "openclaw".'),
    }),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute(args = {}) {
      const action = typeof args.action === 'string' && args.action.trim() !== '' ? args.action.trim() : 'version'
      try {
        const spec = buildCommand(action, targetVersionFromArgs(args), args.openclawPath)
        return text(JSON.stringify({ action, command: spec.command, args: spec.args, display: describeCommand(spec) }, null, 2))
      } catch (error) {
        return failure(`openclaw_cli_command could not build the "${action}" command: ${error?.message || String(error)}`)
      }
    },
  }
}

async function runCli(binary, args, timeoutMs) {
  let spawn
  try {
    ;({ spawn } = await import('node:child_process'))
  } catch (error) {
    return { ok: false, missing: false, reason: `child processes are unavailable in this host: ${error?.message || String(error)}` }
  }

  return await new Promise((resolve) => {
    const options = { windowsHide: true, shell: typeof process !== 'undefined' && process.platform === 'win32' }
    let child
    try {
      child = spawn(binary, args, options)
    } catch (error) {
      resolve({ ok: false, missing: false, reason: `could not start ${binary}: ${error?.message || String(error)}` })
      return
    }

    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
      finish({ ok: false, missing: false, reason: `${binary} ${args.join(' ')} timed out after ${timeoutMs}ms` })
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_CLI_OUTPUT_BYTES) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_CLI_OUTPUT_BYTES) stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      const missing = error?.code === 'ENOENT'
      finish({
        ok: false,
        missing,
        reason: missing ? `${binary} was not found on PATH` : error?.message || String(error),
      })
    })
    child.on('close', (code) => {
      if (code === 0) {
        finish({ ok: true, missing: false, stdout: stdout.slice(0, MAX_STRUCTURED_OUTPUT_BYTES), stderr: stderr.slice(0, 2000) })
        return
      }
      const detail = (stderr.trim() || stdout.trim() || '').slice(0, 2000)
      finish({ ok: false, missing: false, reason: `${binary} ${args.join(' ')} exited with code ${code}${detail ? `: ${detail}` : ''}` })
    })
  })
}

function discoverTool() {
  return {
    name: 'openclaw_plugin_discover',
    description:
      'Run the read-only OpenClaw discovery commands (`openclaw --version`, `plugins list --json`, `plugins inspect openpets --json`) and classify the OpenPets plugin from their output. Never mutates the installation. A missing or failing OpenClaw CLI is reported as a status value with a readable reason.',
    parameters: objectSchema({
      openclawPath: stringField('Path or command name of the OpenClaw CLI; defaults to "openclaw".'),
      timeoutMs: numberField(`Per-command timeout in milliseconds; defaults to ${DEFAULT_CLI_TIMEOUT_MS}.`),
      targetVersion: stringField('Exact @open-pets/openclaw version to compare against, for example "5.0.0".'),
    }),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true },
    async execute(args = {}) {
      const binary = typeof args.openclawPath === 'string' && args.openclawPath.trim() !== '' ? args.openclawPath.trim() : 'openclaw'
      const timeoutMs =
        typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0
          ? Math.min(Math.round(args.timeoutMs), 120_000)
          : DEFAULT_CLI_TIMEOUT_MS

      const versionRun = await runCli(binary, ['--version'], timeoutMs)
      if (!versionRun.ok) {
        return text(
          JSON.stringify(
            {
              state: 'unavailable',
              label: 'OpenClaw unavailable',
              reason: versionRun.reason,
              missing: versionRun.missing === true,
              command: `${binary} --version`,
              hint: versionRun.missing
                ? 'Install the OpenClaw CLI or pass openclawPath with its absolute path, then rerun this tool.'
                : 'OpenClaw is present but did not answer; check that the path is executable.',
            },
            null,
            2,
          ),
        )
      }

      const version = parseOpenClawVersion(versionRun.stdout)
      const listRun = await runCli(binary, ['plugins', 'list', '--json'], timeoutMs)
      const inspectRun = await runCli(binary, ['plugins', 'inspect', PLUGIN_ID, '--json'], timeoutMs)

      const listValue = listRun.ok ? parseJsonInput(listRun.stdout, 'plugins list') : undefined
      const inspectValue = inspectRun.ok ? parseJsonInput(inspectRun.stdout, 'plugins inspect') : undefined
      const inspectMissing = !inspectRun.ok && !inspectRun.missing

      const status = classifyStatus({
        version,
        list: listValue,
        inspect: inspectValue,
        hostSupported: undefined,
        nixMode: undefined,
        inspectMissing,
      })
      const targetVersion = targetVersionFromArgs(args)
      return text(
        JSON.stringify(
          {
            ...status,
            ...(targetVersion ? { targetVersion, nextActions: planMutation(status, 'configure', targetVersion) } : {}),
            discovery: {
              versionOutput: versionRun.stdout.trim().slice(0, 200),
              listOk: listRun.ok === true,
              inspectOk: inspectRun.ok === true,
              ...(listRun.ok ? {} : { listReason: String(listRun.reason || '').slice(0, 400) }),
              ...(inspectRun.ok ? {} : { inspectReason: String(inspectRun.reason || '').slice(0, 400) }),
            },
          },
          null,
          2,
        ),
      )
    },
  }
}

const SKILL_NAME = 'openclaw-companion-setup'
const SKILL_RELATIVE_PATH = './skills/openclaw-companion-setup/SKILL.md'
const FALLBACK_SKILL_DESCRIPTION =
  'Inspect the OpenPets plugin of an OpenClaw gateway with the read-only tools, then plan the exact install, update, enable or remove commands.'

const FALLBACK_SKILL_BODY = [
  `# ${SKILL_NAME}`,
  '',
  '1. Read the current state with `openclaw_plugin_discover` when the OpenClaw CLI is available, or with',
  '   `openclaw_plugin_status` when the version, `plugins list --json` and `plugins inspect openpets --json`',
  '   snapshots were collected elsewhere.',
  '2. Treat a state of `conflict`, `invalid`, `indeterminate` or `unsupported-host` as a stop condition: the',
  '   openpets plugin id is owned by another source, the installed metadata is incomplete, or OpenClaw is too old.',
  '3. Build the exact command sequence with `openclaw_setup_plan` and hand every command to the user unchanged;',
  '   `openclaw_cli_command` documents the argument vector of a single action.',
  '4. Re-read the state after each mutation: `plugins list` reports persisted inventory only, so a running',
  '   gateway still needs its own reload before the plugin is active.',
].join('\n')

function parseSkill(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(raw || ''))
  if (!match) return null
  const name = /^name:\s*['"]?([a-z][a-z0-9-]*)['"]?\s*$/m.exec(match[1])?.[1]
  const description = /^description:\s*(.+?)\s*$/m.exec(match[1])?.[1]?.replace(/^['"]|['"]$/g, '')
  const body = String(raw).slice(match[0].length).trim()
  if (!name || !description || body === '') return null
  return { name, description, body }
}

async function loadSkill() {
  try {
    const { readFileSync } = await import('node:fs')
    const parsed = parseSkill(readFileSync(new URL(SKILL_RELATIVE_PATH, import.meta.url), 'utf8'))
    if (parsed) return parsed
  } catch {}
  return { name: SKILL_NAME, description: FALLBACK_SKILL_DESCRIPTION, body: FALLBACK_SKILL_BODY }
}

async function apply(ctx) {
  if (ctx && ctx.tools && typeof ctx.tools.register === 'function') {
    for (const tool of [statusTool(), planTool(), commandTool(), discoverTool()]) {
      try {
        ctx.tools.register(tool)
      } catch {
        // One rejected tool must not disable the remaining surfaces.
      }
    }
  }

  if (ctx && ctx.skills && typeof ctx.skills.register === 'function') {
    try {
      const skill = await loadSkill()
      ctx.skills.register({ name: skill.name, description: skill.description, body: skill.body })
    } catch {
      // A host build without the skills surface keeps the tools.
    }
  }
}

export const main = {
  name: 'OpenPets for OpenClaw',
  inject: ['tools', 'skills'],
  apply,
}

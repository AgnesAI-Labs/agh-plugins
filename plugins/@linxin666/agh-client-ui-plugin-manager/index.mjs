import { Kind, array, boolean, object, optional, string } from './src/schema.mjs'
import { runtimeGateRows } from './src/gate.mjs'
import { applyRows, registryRows, restartAction, statusRows } from './src/lifecycle.mjs'
import { registerServices } from './src/service.mjs'
import { layerRows } from './src/layers.mjs'
import { updateRows } from './src/updates.mjs'

const SKILL_URL = new URL('./skills/plugin-update-audit/SKILL.md', import.meta.url)
const SKILL_NAME = 'plugin-update-audit'
const SKILL_DESCRIPTION =
  'Audit installed plugin versions against the newest version their registry serves, gate each offered update on the runtime range the release declares, and report the plugin layer diff.'

// The host reads the served text, so the tool never returns anything but one JSON payload.
const payload = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })

const failure = (error) => ({
  content: [
    {
      type: 'text',
      text: JSON.stringify({
        rows: [],
        note: `The request could not be evaluated (${error instanceof Error ? error.message : String(error)}). Pass arrays of rows and a runtime version, then retry.`,
      }),
    },
  ],
  isError: true,
})

function safe(run) {
  return async (args) => {
    try {
      return payload(await run(args))
    } catch (error) {
      return failure(error)
    }
  }
}

const installedRow = object({
  id: string(200),
  version: string(64),
  source: optional(string(8)),
})

const releasedRow = object({
  id: string(200),
  version: string(64),
  requires: optional(string(200)),
})

const ignoredRow = object({
  id: string(200),
  version: string(64),
})

const updateParameters = object({
  installed: optional(array(installedRow)),
  released: optional(array(releasedRow)),
  ignored: optional(array(ignoredRow)),
  platformScopes: optional(array(string(120))),
  runtime: optional(string(64)),
})

const layerSnapshot = object({
  rows: optional(array(object({ id: string(200), enabled: optional(boolean()) }))),
  bundles: optional(array(string(200))),
})

const layerParameters = object({
  before: optional(layerSnapshot),
  after: optional(layerSnapshot),
})

const gateParameters = object({
  requires: optional(string(200)),
  runtime: optional(string(64)),
})

const idsOnly = object({
  ids: optional(array(string(200))),
  installed: optional(array(object({ id: string(200), version: string(64) }))),
  runtime: optional(string(64)),
})

const applyParameters = object({
  ids: optional(array(string(200))),
  targets: optional(array(object({ id: string(200), version: string(64) }))),
  runtime: optional(string(64)),
})

const restartParameters = object({
  confirm: optional(string(16)),
})

// Every registered parameters schema must stay a TypeBox object schema; the host reads that tag.
function checkedParameters(schema) {
  if (schema === null || typeof schema !== 'object' || schema[Kind] !== 'Object') {
    throw new Error('parameters must be a TypeBox object schema carrying TypeBox.Kind')
  }
  return schema
}

function registerTools(ctx) {
  ctx.tools.register({
    name: 'plugin_update_check',
    description:
      'List every offered plugin update with its decision. Pass the installed rows (id, version, optional source npm|git), the versions the registry serves (id, version, optional requires range declared for the runtime), the exact-version ignore rules (id, version), the runtime version, and the platform-owned scopes excluded from bulk updates. The requires cell is the declared range, or the bare version when the declaration is a bare >= floor. A decision is update, ignored, platform-managed, blocked-runtime or unverifiable-runtime; a git row or an unchanged version is not listed. Nothing is installed, written or fetched by this tool.',
    parameters: checkedParameters(updateParameters),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    execute: safe((args) => updateRows(args ?? {})),
  })

  ctx.tools.register({
    name: 'plugin_layer_diff',
    description:
      'Compare two plugin layer snapshots and report only the ids whose state changes. A snapshot takes rows (id plus the boolean enabled state) and bundles (ids the layer inserts); an unmentioned id counts as uninstalled, so absence is never reported as enabled. Returns one row per change with the before and after state (enabled, disabled or uninstalled).',
    parameters: checkedParameters(layerParameters),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    execute: safe((args) => layerRows(args ?? {})),
  })

  ctx.tools.register({
    name: 'plugin_lifecycle_status',
    description:
      'Read the installed package snapshot from this host (id, version, source, desired and actual state) instead of relying on caller-supplied rows. Use it to discover the ids to check or update. Read-only: it runs the host package status read and changes nothing.',
    parameters: checkedParameters(object({})),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
    execute: safe(() => statusRows()),
  })

  ctx.tools.register({
    name: 'plugin_registry_check',
    description:
      'Resolve the newest version each registry source serves for the given ids and report the decision per package: update, up-to-date, blocked-runtime, unverifiable-runtime, platform-managed or registry-unreadable. The plugin performs the registry lookup itself; an unreadable lookup is never reported as up to date. Read-only and network-reading.',
    parameters: checkedParameters(idsOnly),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
    execute: safe((args) => registryRows(args ?? {})),
  })

  ctx.tools.register({
    name: 'plugin_update_apply',
    description:
      'Install or update the given package ids through the host CLI, one row at a time: platform-owned ids are refused, an id whose served release fails the runtime gate is refused before anything runs, and every row reports its own outcome and landed version plus whether a restart is required. Targets can pin an exact version. This tool mutates the installation; ask for approval before calling it.',
    parameters: checkedParameters(applyParameters),
    meta: { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: true },
    execute: safe((args) => applyRows(args ?? {})),
  })

  ctx.tools.register({
    name: 'plugin_restart',
    description:
      'Plan and dispatch the host restart that makes an installed update take effect. The plan names only a mode this launch proves: systemd when this process is supervised by a unit read from its own cgroup, otherwise manual. Without confirm "restart" nothing runs and the plan is returned. A manual plan is refused: it reports the command and stops nothing, because no restart can be proven from here. Ask for approval before confirming.',
    parameters: checkedParameters(restartParameters),
    meta: { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: false },
    execute: safe((args) => restartAction(args ?? {})),
  })

  ctx.tools.register({
    name: 'plugin_runtime_gate',
    description:
      'Evaluate one declared runtime range against the running runtime version and return satisfied, host-too-low or unverifiable. Supports ordered comparators, ^ and ~ ranges, x-ranges and || alternatives; a declaration this evaluator cannot parse is unverifiable and must never be reported as an old runtime.',
    parameters: checkedParameters(gateParameters),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    execute: safe((args) => runtimeGateRows(args ?? {})),
  })
}

// The bundled Skill document is read from the package at apply time, never by a stored path.
async function readSkillBody() {
  try {
    const { readFileSync } = await import('node:fs')
    return readFileSync(SKILL_URL, 'utf8')
  } catch {
    return ''
  }
}

export const main = {
  name: 'plugin-manager-update-check',
  inject: ['tools', 'skills', 'services'],
  async apply(ctx) {
    registerTools(ctx)
    const { disposers, failures } = registerServices(ctx)
    if (failures.length > 0) ctx.logger?.warn?.(`[plugin-manager] client service registration was refused: ${failures.join('; ')}`)
    if (disposers.length > 0 && typeof ctx.effect === 'function') ctx.effect(() => () => disposers.forEach((dispose) => dispose()))
    const body = await readSkillBody()
    if (typeof body !== 'string' || body.trim() === '') return
    ctx.skills.register({ name: SKILL_NAME, description: SKILL_DESCRIPTION, body })
  },
}

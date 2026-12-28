/**
 * @linxin666/agh-agents — AGH community plugin entry.
 *
 * The upstream package defines agent squads for a host-managed agent runtime:
 * a squad is a named, ordered set of reusable member definitions, a member
 * carries a preset, permission, model pin, reasoning effort and a brief, and a
 * formed squad runs relay / pincer / race / cover plays.
 *
 * This port keeps the portable half on AGH surfaces: `ctx.tools` registers the
 * squad ledger (create/read/update/delete squads and members), the formation
 * planner/stepper/debrief and the delegation contract; `ctx.skills` registers
 * the bundled `agent-squads` playbook. Definitions and formation state live in
 * a single JSON ledger under the AGH home, so they survive restarts.
 *
 * Launching a host-managed agent session is not an AGH plugin surface. The run
 * and delegate tools therefore resolve the exact member brief and task text
 * and hand them back as readable output, with a stable `runtime-unavailable`
 * code, instead of pretending a session was opened.
 */
import crypto from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SKILL_PATH = path.join(HERE, 'skills', 'agent-squads', 'SKILL.md')
const LEDGER_FILE = 'squads.json'
const SCHEMA_VERSION = 1
const ID_MAX_LENGTH = 64
const NAME_MAX_LENGTH = 80
const BRIEF_MAX_LENGTH = 8000

/* AGH validates tool parameter schemas by their TypeBox.Kind symbol, so this
 * plugin declares TypeBox-compatible schemas without a runtime dependency on
 * the host's bundled type library. */
const Kind = Symbol.for('TypeBox.Kind')
const OptionalMarker = Symbol.for('TypeBox.Optional')

const Type = Object.freeze({
  Object: (properties = {}, options = {}) => ({ [Kind]: 'Object', type: 'object', properties, ...options }),
  String: (options = {}) => ({ [Kind]: 'String', type: 'string', ...options }),
  Number: (options = {}) => ({ [Kind]: 'Number', type: 'number', ...options }),
  Boolean: (options = {}) => ({ [Kind]: 'Boolean', type: 'boolean', ...options }),
  Array: (items, options = {}) => ({ [Kind]: 'Array', type: 'array', items, ...options }),
  Literal: (value) => ({ [Kind]: 'Literal', const: value, type: typeof value }),
  Union: (anyOf, options = {}) => ({ [Kind]: 'Union', anyOf, ...options }),
  Optional: (schema) => ({ ...schema, [OptionalMarker]: 'Optional' }),
})

const META_READ = Object.freeze({
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
})

const META_WRITE = Object.freeze({
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: false,
})

const META_DELETE = Object.freeze({
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  isOpenWorld: false,
})

const META_RUN = Object.freeze({
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: true,
})

function text(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] }
}

function failure(message, code) {
  const body = code === undefined ? { ok: false, message } : { ok: false, code, message }
  return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }], isError: true }
}

function ok(value) {
  return text({ ok: true, ...value })
}

class AgentsError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'AgentsError'
    this.code = code
  }
}

function asFailure(error) {
  if (error instanceof AgentsError) return failure(error.message, error.code)
  return failure(error instanceof Error ? error.message : String(error), 'internal-error')
}

/* ---------------------------------------------------------------- ledger */

function agentsDirectory() {
  const explicit = process.env.AGH_AGENTS_HOME
  if (typeof explicit === 'string' && explicit.trim() !== '') return path.resolve(explicit.trim())
  const aghHome = process.env.AGH_HOME
  if (typeof aghHome === 'string' && aghHome.trim() !== '') return path.join(path.resolve(aghHome.trim()), 'agents')
  return path.join(os.homedir(), '.agh', 'agents')
}

function ledgerPath() {
  return path.join(agentsDirectory(), LEDGER_FILE)
}

function emptyLedger() {
  return { schemaVersion: SCHEMA_VERSION, teams: [], operations: [], harnesses: [], runs: [] }
}

function loadLedger() {
  const file = ledgerPath()
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptyLedger()
    throw new AgentsError('ledger-unreadable', `cannot read the squad ledger at ${file}: ${error.message}`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new AgentsError('ledger-unreadable', `the squad ledger at ${file} is not valid JSON: ${error.message}`)
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.teams) || !Array.isArray(parsed.operations)) {
    throw new AgentsError('ledger-unreadable', `the squad ledger at ${file} does not carry teams and operations arrays`)
  }
  if (!Array.isArray(parsed.harnesses)) parsed.harnesses = []
  if (!Array.isArray(parsed.runs)) parsed.runs = []
  return parsed
}

function recordRun(ledger, record) {
  ledger.runs.push({ id: freshId('run', record.kind ?? 'run', new Set(ledger.runs.map((row) => row.id))), createdAt: Date.now(), ...record })
  if (ledger.runs.length > 200) ledger.runs = ledger.runs.slice(-200)
  saveLedger(ledger)
}

function saveLedger(ledger) {
  const dir = agentsDirectory()
  fs.mkdirSync(dir, { recursive: true })
  const file = ledgerPath()
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(temp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
  fs.renameSync(temp, file)
  return file
}

/* ----------------------------------------------------------- validation */

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanId(value, label) {
  if (typeof value !== 'string') throw new AgentsError('invalid-request', `${label} must be a non-blank string`)
  const trimmed = value.trim()
  if (trimmed === '') throw new AgentsError('invalid-request', `${label} must be a non-blank string`)
  if (trimmed.length > ID_MAX_LENGTH) throw new AgentsError('invalid-request', `${label} must be at most ${ID_MAX_LENGTH} characters`)
  return trimmed
}

function cleanName(value, label) {
  if (typeof value !== 'string') throw new AgentsError('invalid-request', `${label} must be a non-blank string`)
  const trimmed = value.trim()
  if (trimmed === '') throw new AgentsError('invalid-request', `${label} must not be blank`)
  if (trimmed.length > NAME_MAX_LENGTH) throw new AgentsError('invalid-request', `${label} must be at most ${NAME_MAX_LENGTH} characters`)
  return trimmed
}

function optionalText(value, label, maxLength = 400) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new AgentsError('invalid-request', `${label} must be text`)
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (trimmed.length > maxLength) throw new AgentsError('invalid-request', `${label} must be at most ${maxLength} characters`)
  return trimmed
}

function briefText(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new AgentsError('invalid-request', 'brief must be text')
  if (value.length > BRIEF_MAX_LENGTH) throw new AgentsError('invalid-request', `brief must be at most ${BRIEF_MAX_LENGTH} characters`)
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function slugOf(value) {
  const slug = String(value)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 40)
  return slug === '' ? 'squad' : slug
}

function freshId(prefix, label, taken) {
  const base = `${prefix}-${slugOf(label)}`.slice(0, 56)
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const candidate = `${base}-${crypto.randomBytes(3).toString('hex')}`
    if (!taken.has(candidate)) return candidate
  }
  throw new AgentsError('internal-error', 'could not allocate a unique id')
}

function teamById(ledger, value) {
  const id = cleanId(value, 'squadId')
  const team = ledger.teams.find((row) => row.id === id)
  if (!team) throw new AgentsError('team-not-found', `no squad matches "${id}"`)
  return team
}

function memberById(team, value) {
  const id = cleanId(value, 'memberId')
  const member = team.members.find((row) => row.id === id)
  if (!member) throw new AgentsError('member-not-found', `no member matches "${id}" in squad "${team.name}"`)
  return member
}

function memberSummary(member) {
  return {
    id: member.id,
    name: member.name,
    ...(member.preset === undefined ? {} : { preset: member.preset }),
    ...(member.harness === undefined ? {} : { harness: member.harness }),
    ...(member.permission === undefined ? {} : { permission: member.permission }),
    ...(member.model === undefined ? {} : { model: member.model }),
    ...(member.reasoningEffort === undefined ? {} : { reasoningEffort: member.reasoningEffort }),
    ...(member.petId === undefined ? {} : { petId: member.petId }),
    ...(member.brief === undefined ? {} : { brief: member.brief }),
    createdAt: member.createdAt,
    updatedAt: member.updatedAt,
  }
}

function teamSummary(team) {
  return {
    id: team.id,
    name: team.name,
    ...(team.description === undefined ? {} : { description: team.description }),
    ...(team.workspaceId === undefined ? {} : { workspaceId: team.workspaceId }),
    ...(team.leadPreset === undefined ? {} : { leadPreset: team.leadPreset }),
    ...(team.leadHarness === undefined ? {} : { leadHarness: team.leadHarness }),
    ...(team.leadPetId === undefined ? {} : { leadPetId: team.leadPetId }),
    ...(team.order === undefined ? {} : { order: team.order }),
    memberCount: team.members.length,
    members: team.members.map(memberSummary),
    createdAt: team.createdAt,
    updatedAt: team.updatedAt,
  }
}

const PERMISSIONS = ['read-only', 'workspace-write', 'danger-full-access']

function applyMemberDraft(target, draft) {
  if (draft.name !== undefined) target.name = cleanName(draft.name, 'name')
  for (const field of ['preset', 'harness', 'model', 'reasoningEffort', 'petId']) {
    if (draft[field] === undefined) continue
    const value = optionalText(draft[field], field)
    if (value === undefined) delete target[field]
    else target[field] = value
  }
  if (draft.brief !== undefined) {
    const value = briefText(draft.brief)
    if (value === undefined) delete target.brief
    else target.brief = value
  }
  if (draft.permission !== undefined) {
    const value = draft.permission === '' ? undefined : draft.permission
    if (value !== undefined && !PERMISSIONS.includes(value)) {
      throw new AgentsError('invalid-request', `permission must be one of ${PERMISSIONS.join(', ')}`)
    }
    if (value === undefined) delete target.permission
    else target.permission = value
  }
  if (target.harness !== undefined && (target.preset !== undefined || target.permission !== undefined)) {
    throw new AgentsError('invalid-request', 'a harness member binds no preset or permission; model and reasoning effort may still override the harness defaults')
  }
  if (target.name === '') throw new AgentsError('invalid-request', 'name must not be blank')
}

function memberInput(args) {
  if (!isRecord(args)) throw new AgentsError('invalid-request', 'arguments must be an object')
  return args
}

/* ----------------------------------------------------------- formations */

const FORMATIONS = Object.freeze({
  relay: {
    id: 'relay',
    label: 'Relay',
    play: 'One engineer at a time. Each starts when the one before has finished and been checked; hand the next one what the last one left.',
    parallel: false,
    worktrees: false,
    stepReview: true,
    defaultEngineerCount: 3,
  },
  pincer: {
    id: 'pincer',
    label: 'Pincer',
    play: 'Split the task by area and start every engineer at once, each on its own area. When they are all done, the reviewer checks the whole.',
    parallel: true,
    worktrees: false,
    stepReview: true,
    defaultEngineerCount: 3,
  },
  race: {
    id: 'race',
    label: 'Race',
    play: 'Give every engineer the same task at once, each in its own worktree. When they are done, the reviewer compares the attempts and you keep the best one.',
    parallel: true,
    worktrees: true,
    stepReview: true,
    defaultEngineerCount: 3,
  },
  cover: {
    id: 'cover',
    label: 'Cover',
    play: 'The engineer does one step, the reviewer checks it, then the next step. Never two steps unchecked.',
    parallel: false,
    worktrees: false,
    stepReview: true,
    defaultEngineerCount: 1,
  },
})

const FORMATION_IDS = Object.freeze(Object.keys(FORMATIONS))

function formationOf(value) {
  const id = optionalText(value, 'formation')
  if (id !== undefined && FORMATION_IDS.includes(id)) return FORMATIONS[id]
  if (id !== undefined) throw new AgentsError('invalid-request', `formation must be one of ${FORMATION_IDS.join(', ')}`)
  return FORMATIONS.relay
}

function memberCandidate(team, member) {
  const harness = member.harness !== undefined
  return {
    target: typeof member.__target === 'string' ? member.__target : `${team.name} / ${member.name}`,
    memberId: member.id,
    name: member.name,
    runtime: member.__runtime ?? (harness ? 'harness' : 'managed'),
    ...(harness ? { harness: member.harness } : {}),
    ...(member.__adapter === undefined ? {} : { adapter: member.__adapter }),
    ...(member.preset === undefined ? {} : { preset: member.preset }),
    ...(member.model === undefined ? {} : { model: member.model }),
    ...(member.reasoningEffort === undefined ? {} : { reasoningEffort: member.reasoningEffort }),
    ...(member.brief === undefined ? {} : { brief: member.brief }),
  }
}

function rosterFor(ledger, args) {
  if (args.squadId !== undefined) return teamOrName(ledger, args.squadId)
  if (Array.isArray(args.candidates) && args.candidates.length > 0) {
    const name = optionalText(args.squadName, 'squadName', 80) ?? 'formation'
    const members = args.candidates.map((candidate, index) => {
      if (!isRecord(candidate)) throw new AgentsError('invalid-request', 'each candidate must be an object with a target')
      const target = cleanId(candidate.target, 'candidate target')
      const harness = optionalText(candidate.harness, 'candidate harness')
      const runtime = optionalText(candidate.runtime, 'candidate runtime')
      if (runtime !== undefined && runtime !== 'dsh' && runtime !== 'harness' && runtime !== 'managed') {
        throw new AgentsError('invalid-request', 'candidate runtime must be dsh, harness or managed')
      }
      return {
        id: `cand-${index + 1}`,
        name: optionalText(candidate.name, 'candidate name') ?? target,
        __target: target,
        ...(runtime === undefined ? {} : { __runtime: runtime }),
        ...(optionalText(candidate.adapter, 'candidate adapter') === undefined ? {} : { __adapter: candidate.adapter }),
        ...(harness === undefined ? {} : { harness }),
        ...(optionalText(candidate.preset, 'candidate preset') === undefined ? {} : { preset: candidate.preset }),
        ...(optionalText(candidate.model, 'candidate model') === undefined ? {} : { model: candidate.model }),
        ...(optionalText(candidate.brief, 'candidate brief', BRIEF_MAX_LENGTH) === undefined ? {} : { brief: candidate.brief }),
        ...(optionalText(candidate.area, 'candidate area', 200) === undefined ? {} : { __area: candidate.area }),
      }
    })
    return { id: undefined, name, members }
  }
  throw new AgentsError('invalid-request', 'pass squadId or an explicit candidates[] list to plan a formation')
}

function resolveTarget(team, value) {
  const raw = cleanId(value, 'target')
  const handle = `${team.name} / `
  const name = raw.startsWith(handle) ? raw.slice(handle.length) : raw
  const matches = team.members.filter((member) => member.id === name || member.name === name)
  if (matches.length === 0) throw new AgentsError('target-not-found', `no member of squad "${team.name}" matches "${raw}"`)
  if (matches.length > 1) throw new AgentsError('target-ambiguous', `more than one member of squad "${team.name}" is named "${name}"; pass the member id`)
  return matches[0]
}

function limitOf(value, label, fallback, min, max) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new AgentsError('invalid-request', `${label} must be an integer between ${min} and ${max}`)
  }
  return value
}

function findOperation(ledger, value) {
  const id = cleanId(value, 'operationId')
  const operation = ledger.operations.find((row) => row.id === id)
  if (!operation) throw new AgentsError('formation-not-found', `no formation operation matches "${id}"`)
  return operation
}

function operationView(operation) {
  return {
    id: operation.id,
    ...(operation.squadId === undefined ? {} : { squadId: operation.squadId }),
    squadName: operation.squadName,
    formation: operation.formation,
    task: operation.task,
    workspaceRoot: operation.workspaceRoot,
    plan: operation.plan,
    ...(operation.scoutTarget === undefined ? {} : { scoutTarget: operation.scoutTarget }),
    objectives: operation.objectives,
    ...(operation.budgetCny === undefined ? {} : { budgetCny: operation.budgetCny }),
    ...(operation.budgetTokens === undefined ? {} : { budgetTokens: operation.budgetTokens }),
    spendCny: operation.spendCny ?? 0,
    spendTokens: operation.spendTokens ?? 0,
    budgetUnmeasurable: operation.budgetUnmeasurable !== false,
    ...(operation.skills === undefined ? {} : { privateSkills: operation.skills.map((skill) => skill.name) }),
    maxRework: operation.maxRework,
    timeoutMs: operation.timeoutMs,
    phase: operation.phase,
    paused: operation.paused === true,
    ...(operation.pauseReason === undefined ? {} : { pauseReason: operation.pauseReason }),
    currentStepIndex: operation.currentStepIndex,
    tasks: operation.tasks,
    reworks: operation.reworks,
    lessons: operation.lessons,
    debriefs: operation.debriefs,
    createdAt: operation.createdAt,
    updatedAt: operation.updatedAt,
  }
}

function buildPlan(team, args, preset) {
  const members = team.members
  if (members.length === 0) throw new AgentsError('invalid-request', `squad "${team.name}" has no members to form`)
  const fallbackCount = preset.stepReview && args.reviewerTarget === undefined
    ? Math.max(1, Math.min(preset.defaultEngineerCount, members.length - 1))
    : preset.defaultEngineerCount
  const requested = Array.isArray(args.engineerTargets) && args.engineerTargets.length > 0
    ? args.engineerTargets.map((value) => resolveTarget(team, value))
    : Array.from({ length: limitOf(args.engineerCount, 'engineerCount', fallbackCount, 1, 8) }, (_, index) => members[index % members.length])
  if (requested.length === 0) throw new AgentsError('invalid-request', 'a formation needs at least one engineer')
  if (requested.length > 8) throw new AgentsError('invalid-request', 'a formation carries at most 8 engineers')
  const engineers = requested
  let reviewer
  if (args.reviewerTarget !== undefined) {
    reviewer = resolveTarget(team, args.reviewerTarget)
    if (engineers.every((member) => member.id !== reviewer.id)) {
      // explicit reviewer outside the engineer set
    }
  } else {
    const used = new Set(engineers.map((member) => member.id))
    const firstAdapter = engineers[0]?.__adapter
    reviewer = members.find((member) => !used.has(member.id) && firstAdapter !== undefined && member.__adapter !== undefined && member.__adapter !== firstAdapter)
      ?? members.find((member) => !used.has(member.id))
  }
  if (preset.stepReview && reviewer === undefined) {
    throw new AgentsError('invalid-request', `formation ${preset.id} needs a reviewer distinct from the engineers; add a member or pass reviewerTarget`)
  }
  if (reviewer !== undefined && engineers.some((member) => member.id === reviewer.id)) {
    throw new AgentsError('invalid-request', 'the reviewer must be a different member than every engineer')
  }
  const areas = Array.isArray(args.areas)
    ? args.areas.map((area) => optionalText(area, 'area', 200)).filter((area) => area !== undefined)
    : engineers.map((member) => member.__area).filter((area) => typeof area === 'string')
  const steps = engineers.map((member, index) => ({
    id: `step-${index + 1}`,
    kind: 'engineer',
    target: memberCandidate(team, member).target,
    ...(preset.parallel && areas[index] !== undefined ? { area: areas[index] } : {}),
    ...(preset.worktrees ? { worktree: true } : {}),
    status: 'pending',
  }))
  if (reviewer !== undefined) {
    steps.push({
      id: `step-${steps.length + 1}`,
      kind: 'reviewer',
      target: memberCandidate(team, reviewer).target,
      status: 'pending',
    })
  }
  return {
    plan: {
      formation: preset.id,
      label: preset.label,
      play: preset.play,
      parallel: preset.parallel,
      worktrees: preset.worktrees,
      stepReview: preset.stepReview,
      steps,
      ...(args.scoutTarget === undefined ? {} : { scout: { target: cleanId(args.scoutTarget, 'scoutTarget'), status: 'pending' } }),
    },
  }
}

function objectiveList(value, workspaceRoot) {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new AgentsError('invalid-request', 'objectives must be an array of { command, dir? }')
  if (value.length > 32) throw new AgentsError('invalid-request', 'objectives exceed the cap of 32')
  return value.map((raw) => {
    const row = typeof raw === 'string' ? { command: raw } : raw
    if (!isRecord(row)) throw new AgentsError('invalid-request', 'each objective must be a command string or an object with command and optional dir')
    const command = optionalText(row.command, 'objective command', 500)
    if (command === undefined) throw new AgentsError('invalid-request', 'objective command must be non-blank text')
    const dir = optionalText(row.dir, 'objective dir', 240)
    if (dir !== undefined && (dir.startsWith('/') || dir.startsWith('\\') || /^[A-Za-z]:/u.test(dir) || dir.split(/[\\/]+/u).includes('..'))) {
      throw new AgentsError('objective-outside-workspace', 'objective dir must be relative to the workspace root and must not contain .. segments')
    }
    if (dir !== undefined && !fs.existsSync(path.resolve(workspaceRoot, dir))) {
      throw new AgentsError('objective-outside-workspace', `objective dir "${dir}" does not exist inside the workspace root`)
    }
    return { command, ...(dir === undefined ? {} : { dir }) }
  })
}

function budgetExceeded(operation) {
  const cny = operation.spendCny ?? 0
  const tokens = operation.spendTokens ?? 0
  return (operation.budgetCny !== undefined && cny > operation.budgetCny) || (operation.budgetTokens !== undefined && tokens > operation.budgetTokens)
}

function findMemberForTarget(ledger, operation, target) {
  for (const team of ledger.teams) {
    if (team.id !== operation.squadId) continue
    for (const member of team.members) {
      const candidate = memberCandidate(team, member)
      if (candidate.target === target) return candidate
    }
  }
  return undefined
}

function runObjective(operation, objective) {
  return new Promise((resolve) => {
    let cwd
    try {
      const root = fs.realpathSync(operation.workspaceRoot)
      cwd = objective.dir === undefined ? root : fs.realpathSync(path.resolve(root, objective.dir))
      if (cwd !== root && !cwd.startsWith(root + path.sep)) {
        resolve({ command: objective.command, dir: objective.dir, exitCode: 126, tail: 'objective dir escapes the workspace root' })
        return
      }
    } catch (error) {
      resolve({ command: objective.command, dir: objective.dir, exitCode: 127, tail: `objective dir is not usable: ${error.message}` })
      return
    }
    execFile('/bin/sh', ['-c', objective.command], { cwd, timeout: operation.timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      const exitCode = error === null ? 0 : typeof error.code === 'number' ? error.code : 124
      const tail = `${stdout ?? ''}\n${stderr ?? ''}`.trim().slice(-2000)
      resolve({ command: objective.command, dir: objective.dir, exitCode, tail })
    })
  })
}

function runtimeGap(what) {
  return {
    ok: false,
    code: 'runtime-unavailable',
    message: `${what} needs the host-managed agent runtime, which this deployment does not offer to plugins. The squad ledger, member briefs and formation plan are available; hand the returned brief and task text to a subagent or an external CLI harness yourself.`,
  }
}

function resolveHarness(ledger, id) {
  const key = cleanId(id, 'harness')
  return ledger.harnesses.find((profile) => profile.id === key || profile.name === key)
}

function runHarness(profile, prompt) {
  return new Promise((resolve) => {
    const allowed = ['codex', 'claude', 'kimi', 'antigravity']
    const executable = String(profile.command ?? '').split(/[\\/]/u).pop()
    if (!allowed.includes(executable) || (profile.adapter !== undefined && !allowed.includes(profile.adapter))) {
      resolve({ ok: false, exitCode: -1, output: `harness command "${profile.command}" is not one of the supported adapters: ${allowed.join(', ')}`, command: profile.command })
      return
    }
    const child = spawn(profile.command, Array.isArray(profile.args) ? profile.args : [], {
      cwd: profile.cwd === undefined ? process.cwd() : profile.cwd,
      env: { ...process.env, ...(profile.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timeout = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    }, profile.timeoutMs ?? 120000)
    child.stdout.on('data', (chunk) => { stdout = (stdout + chunk.toString('utf8')).slice(-20000) })
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-20000) })
    const finish = (code, error) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve({
        ok: code === 0,
        exitCode: code,
        output: (stdout || stderr).trim().slice(-8000),
        ...(error === undefined ? {} : { failure: error }),
        command: profile.command,
      })
    }
    child.on('error', (error) => finish(-1, error.message))
    child.stdin.on('error', () => { /* CLI closed stdin early; exit handler reports the run */ })
    child.stdout.on('error', () => {})
    child.stderr.on('error', () => {})
    child.on('exit', (code) => finish(code ?? -1))
    try {
      child.stdin.end(prompt)
    } catch {
      /* the CLI may ignore stdin */
    }
  })
}

/* --------------------------------------------------------------- tools */

const teamIdField = Type.String({ description: 'Squad id from squads_list.' })

function teamOrName(ledger, value) {
  const raw = cleanId(value, 'squadId')
  const team = ledger.teams.find((row) => row.id === raw || row.name === raw)
  if (!team) throw new AgentsError('team-not-found', `no squad matches "${raw}"`)
  return team
}

const squadsCatalog = {
  name: 'squads_catalog',
  description: 'Read the choices this deployment can honor before proposing a squad: the squad ledger location, its squads and members, the four formation presets, the member fields, and the permission modes. Read-only and free. Nothing here opens an agent session.',
  parameters: Type.Object({}),
  meta: META_READ,
  async execute() {
    try {
      const ledger = loadLedger()
      return text({
        ok: true,
        ledger: ledgerPath(),
        formations: FORMATION_IDS.map((id) => ({ ...FORMATIONS[id] })),
        permissions: PERMISSIONS,
        memberFields: ['name', 'preset', 'harness', 'permission', 'model', 'reasoningEffort', 'brief', 'petId'],
        memberRule: 'A member binds either preset/permission (managed runtime) or harness (external CLI), never both; model and reasoningEffort override either default.',
        runtime: {
          managedSessionsAvailable: false,
          harnessExecution: true,
          detail: 'A harness-bound member or Lead is spawned through its saved CLI profile and returns exit code/output. Managed sessions have no plugin spawn API, so those calls return the prepared brief and task text with code runtime-unavailable.',
        },
        squads: ledger.teams.map((team) => ({ id: team.id, name: team.name, memberCount: team.members.length })),
      })
    } catch (error) {
      return asFailure(error)
    }
  },
}

const squadsList = {
  name: 'squads_list',
  description: 'List every squad definition in the durable ledger with its members and pinned workspace or Lead binding. Read-only.',
  parameters: Type.Object({
    search: Type.Optional(Type.String({ description: 'Optional case-insensitive substring matched against squad names and member names.' })),
  }),
  meta: META_READ,
  async execute(args) {
    try {
      const ledger = loadLedger()
      const needle = optionalText(args?.search, 'search', 120)?.toLowerCase()
      const rows = ledger.teams
        .filter((team) => needle === undefined || team.name.toLowerCase().includes(needle) || team.members.some((member) => member.name.toLowerCase().includes(needle)))
        .map((team) => ({ id: team.id, name: team.name, ...(team.description === undefined ? {} : { description: team.description }), memberCount: team.members.length, members: team.members.map((member) => member.name) }))
      return text({ ok: true, count: rows.length, squads: rows })
    } catch (error) {
      return asFailure(error)
    }
  },
}

const squadsRead = {
  name: 'squads_read',
  description: 'Read one full squad definition: every member name, preset or harness binding, permission, model pin, reasoning effort and the complete brief. Read-only.',
  parameters: Type.Object({ squadId: teamIdField }),
  meta: META_READ,
  async execute(args) {
    try {
      const ledger = loadLedger()
      return text({ ok: true, squad: teamSummary(teamById(ledger, args?.squadId)) })
    } catch (error) {
      return asFailure(error)
    }
  },
}

const squadsCreate = {
  name: 'squads_create',
  description: 'Create a named squad definition that holds reusable member definitions. The name must be unique in the ledger. An optional workspaceId, leadPreset, leadHarness or leadPetId is stored as the squad default; leadPreset and leadHarness are mutually exclusive.',
  parameters: Type.Object({
    name: Type.String({ description: 'Squad display name, unique in the ledger.' }),
    description: Type.Optional(Type.String({ description: 'Optional one-paragraph description.' })),
    workspaceId: Type.Optional(Type.String({ description: 'Optional pinned workspace id.' })),
    leadPreset: Type.Optional(Type.String({ description: 'Optional managed agent preset id for the Lead.' })),
    leadHarness: Type.Optional(Type.String({ description: 'Optional external CLI harness id for the Lead.' })),
    leadPetId: Type.Optional(Type.String({ description: 'Optional appearance id for the Lead.' })),
    squadId: Type.Optional(Type.String({ description: 'Optional explicit id; generated from the name when omitted.' })),
    members: Type.Optional(Type.Array(Type.Object({
      name: Type.String({ description: 'Member display name; it must not be blank.' }),
      harness: Type.Optional(Type.String()),
      preset: Type.Optional(Type.String()),
      permission: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      reasoningEffort: Type.Optional(Type.String()),
      brief: Type.Optional(Type.String()),
      petId: Type.Optional(Type.String()),
    }), { description: 'Member definitions to add in the same call, in roster order.' })),
  }),
  meta: META_WRITE,
  async execute(args) {
    try {
      args = memberInput(args)
      const ledger = loadLedger()
      const name = cleanName(args.name, 'name')
      if (ledger.teams.some((team) => team.name === name)) throw new AgentsError('team-exists', `a squad named "${name}" already exists`)
      const leadPreset = optionalText(args.leadPreset, 'leadPreset')
      const leadHarness = optionalText(args.leadHarness, 'leadHarness')
      if (leadPreset !== undefined && leadHarness !== undefined) {
        throw new AgentsError('invalid-request', 'leadPreset and leadHarness are mutually exclusive')
      }
      const taken = new Set(ledger.teams.map((team) => team.id))
      const id = args.squadId === undefined ? freshId('squad', name, taken) : cleanId(args.squadId, 'squadId')
      if (taken.has(id)) throw new AgentsError('team-exists', `a squad with id "${id}" already exists`)
      const now = Date.now()
      const team = {
        id,
        name,
        ...(args.description === undefined ? {} : { description: optionalText(args.description, 'description', 800) ?? '' }),
        ...(optionalText(args.workspaceId, 'workspaceId') === undefined ? {} : { workspaceId: optionalText(args.workspaceId, 'workspaceId') }),
        ...(leadPreset === undefined ? {} : { leadPreset }),
        ...(leadHarness === undefined ? {} : { leadHarness }),
        ...(optionalText(args.leadPetId, 'leadPetId') === undefined ? {} : { leadPetId: optionalText(args.leadPetId, 'leadPetId') }),
        members: [],
        createdAt: now,
        updatedAt: now,
      }
      if (args.members !== undefined) {
        if (!Array.isArray(args.members)) throw new AgentsError('invalid-request', 'members must be an array of member drafts')
        for (const row of args.members) {
          if (!isRecord(row)) throw new AgentsError('invalid-request', 'each member must be an object with a name')
          const member = { id: '', teamId: team.id, name: '', createdAt: now, updatedAt: now }
          applyMemberDraft(member, row)
          if (team.members.some((existing) => existing.name === member.name)) throw new AgentsError('member-exists', `squad "${team.name}" already has a member named "${member.name}"`)
          const takenMembers = new Set(team.members.map((existing) => existing.id))
          member.id = row.memberId === undefined ? freshId('member', member.name, takenMembers) : cleanId(row.memberId, 'memberId')
          if (takenMembers.has(member.id)) throw new AgentsError('member-exists', `squad "${team.name}" already has member id "${member.id}"`)
          team.members.push(member)
        }
      }
      ledger.teams.push(team)
      saveLedger(ledger)
      return ok({ squad: teamSummary(team) })
    } catch (error) {
      return asFailure(error)
    }
  },
}

const squadsUpdate = {
  name: 'squads_update',
  description: 'Partially update one squad: an omitted field keeps its current value, an empty string clears an optional field, and a name must not be blank. leadPreset and leadHarness are mutually exclusive; setting one clears the other.',
  parameters: Type.Object({
    squadId: teamIdField,
    name: Type.Optional(Type.String()),
    description: Type.Optional(Type.String()),
    workspaceId: Type.Optional(Type.String()),
    leadPreset: Type.Optional(Type.String()),
    leadHarness: Type.Optional(Type.String()),
    leadPetId: Type.Optional(Type.String()),
    order: Type.Optional(Type.Number()),
  }),
  meta: META_WRITE,
  async execute(args) {
    try {
      const ledger = loadLedger()
      const team = teamById(ledger, args?.squadId)
      if (args.name !== undefined) {
        const name = cleanName(args.name, 'name')
        if (ledger.teams.some((row) => row !== team && row.name === name)) throw new AgentsError('team-exists', `a squad named "${name}" already exists`)
        team.name = name
      }
      for (const field of ['description', 'workspaceId', 'leadPetId']) {
        if (args[field] === undefined) continue
        const value = optionalText(args[field], field)
        if (value === undefined) delete team[field]
        else team[field] = value
      }
      if (args.leadPreset !== undefined && args.leadHarness !== undefined) {
        const presetValue = optionalText(args.leadPreset, 'leadPreset')
        const harnessValue = optionalText(args.leadHarness, 'leadHarness')
        if (presetValue !== undefined && harnessValue !== undefined) {
          throw new AgentsError('invalid-request', 'leadPreset and leadHarness are mutually exclusive')
        }
      }
      if (args.leadPreset !== undefined) {
        const value = optionalText(args.leadPreset, 'leadPreset')
        if (value === undefined) delete team.leadPreset
        else {
          team.leadPreset = value
          delete team.leadHarness
        }
      }
      if (args.leadHarness !== undefined) {
        const value = optionalText(args.leadHarness, 'leadHarness')
        if (value === undefined) delete team.leadHarness
        else {
          team.leadHarness = value
          delete team.leadPreset
        }
      }
      if (args.order !== undefined) {
        if (args.order === null) delete team.order
        else if (typeof args.order !== 'number' || !Number.isFinite(args.order)) throw new AgentsError('invalid-request', 'order must be a number')
        else team.order = args.order
      }
      team.updatedAt = Date.now()
      saveLedger(ledger)
      return ok({ squad: teamSummary(team) })
    } catch (error) {
      return asFailure(error)
    }
  },
}

const squadsDelete = {
  name: 'squads_delete',
  description: 'Delete one squad definition and its members. Requires confirm: true, and answers with the deleted name. Formation operations stay in the ledger as history.',
  parameters: Type.Object({ squadId: teamIdField, confirm: Type.Boolean({ description: 'Must be true.' }) }),
  meta: META_DELETE,
  async execute(args) {
    try {
      if (args?.confirm !== true) throw new AgentsError('confirmation-required', 'squads_delete requires confirm: true')
      const ledger = loadLedger()
      const team = teamById(ledger, args?.squadId)
      ledger.teams = ledger.teams.filter((row) => row !== team)
      saveLedger(ledger)
      return ok({ deleted: team.name, id: team.id })
    } catch (error) {
      return asFailure(error)
    }
  },
}

const memberFields = {
  squadId: teamIdField,
  name: Type.String({ description: 'Member display name, unique inside the squad.' }),
  preset: Type.Optional(Type.String({ description: 'Managed runtime agent preset id.' })),
  harness: Type.Optional(Type.String({ description: 'External CLI harness profile id.' })),
  permission: Type.Optional(Type.String({ enum: PERMISSIONS, description: 'Permission mode of a managed member.' })),
  model: Type.Optional(Type.String({ description: 'Model route override.' })),
  reasoningEffort: Type.Optional(Type.String({ description: 'Reasoning effort override.' })),
  brief: Type.Optional(Type.String({ description: 'Member brief carried verbatim into the member task text and system prompt by the runtime.' })),
  petId: Type.Optional(Type.String({ description: 'Optional appearance id.' })),
  memberId: Type.Optional(Type.String({ description: 'Optional explicit member id.' })),
}

const squadMemberAdd = {
  name: 'squad_member_add',
  description: 'Add one reusable member definition to a squad. A member binds either preset/permission or harness, never both; its brief is the reusable personality and rules that travel with every task.',
  parameters: Type.Object(memberFields),
  meta: META_WRITE,
  async execute(args) {
    try {
      args = memberInput(args)
      const ledger = loadLedger()
      const team = teamById(ledger, args.squadId)
      const draft = { ...args }
      delete draft.squadId
      const member = { id: '', teamId: team.id, name: '', createdAt: Date.now(), updatedAt: Date.now() }
      applyMemberDraft(member, draft)
      if (team.members.some((row) => row.name === member.name)) throw new AgentsError('member-exists', `squad "${team.name}" already has a member named "${member.name}"`)
      const taken = new Set(team.members.map((row) => row.id))
      member.id = args.memberId === undefined ? freshId('member', member.name, taken) : cleanId(args.memberId, 'memberId')
      if (taken.has(member.id)) throw new AgentsError('member-exists', `squad "${team.name}" already has member id "${member.id}"`)
      team.members.push(member)
      team.updatedAt = Date.now()
      saveLedger(ledger)
      return ok({ member: memberSummary(member), squadId: team.id })
    } catch (error) {
      return asFailure(error)
    }
  },
}

const squadMemberUpdate = {
  name: 'squad_member_update',
  description: 'Partially update one member: an omitted field keeps its current value and an empty string clears it. Switching to harness clears preset and permission; switching away from harness clears harness.',
  parameters: Type.Object({
    squadId: teamIdField,
    memberId: Type.String(),
    name: Type.Optional(Type.String()),
    preset: Type.Optional(Type.String()),
    harness: Type.Optional(Type.String()),
    permission: Type.Optional(Type.String()),
    model: Type.Optional(Type.String()),
    reasoningEffort: Type.Optional(Type.String()),
    brief: Type.Optional(Type.String()),
    petId: Type.Optional(Type.String()),
  }),
  meta: META_WRITE,
  async execute(args) {
    try {
      const ledger = loadLedger()
      const team = teamById(ledger, args?.squadId)
      const member = memberById(team, args?.memberId)
      const draft = { ...args }
      const switchingToHarness = optionalText(draft.harness, 'harness') !== undefined
      if (switchingToHarness) {
        delete draft.preset
        delete draft.permission
        delete member.preset
        delete member.permission
      } else if (optionalText(draft.preset, 'preset') !== undefined) {
        delete member.harness
      }
      applyMemberDraft(member, draft)
      if (draft.harness === '') {
        delete member.harness
      }
      if (team.members.some((row) => row !== member && row.name === member.name)) throw new AgentsError('member-exists', `squad "${team.name}" already has a member named "${member.name}"`)
      member.updatedAt = Date.now()
      team.updatedAt = member.updatedAt
      saveLedger(ledger)
      return ok({ member: memberSummary(member), squadId: team.id })
    } catch (error) {
      return asFailure(error)
    }
  },
}

const squadMemberRemove = {
  name: 'squad_member_remove',
  description: 'Remove one member from a squad. Requires confirm: true and answers with the deleted member name.',
  parameters: Type.Object({ squadId: teamIdField, memberId: Type.String(), confirm: Type.Boolean() }),
  meta: META_DELETE,
  async execute(args) {
    try {
      if (args?.confirm !== true) throw new AgentsError('confirmation-required', 'squad_member_remove requires confirm: true')
      const ledger = loadLedger()
      const team = teamById(ledger, args?.squadId)
      const member = memberById(team, args?.memberId)
      team.members = team.members.filter((row) => row !== member)
      team.updatedAt = Date.now()
      saveLedger(ledger)
      return ok({ deleted: member.name, id: member.id, squadId: team.id })
    } catch (error) {
      return asFailure(error)
    }
  },
}

function preparedRun(what, team, member, task) {
  const candidate = memberCandidate(team, member)
  const brief = candidate.brief
  const composed = brief === undefined ? task : `${brief}\n\n${task}`
  return {
    ...runtimeGap(what),
    target: candidate.target,
    runtime: candidate.runtime,
    ...(candidate.harness === undefined ? {} : { harness: candidate.harness }),
    ...(candidate.preset === undefined ? {} : { preset: candidate.preset }),
    ...(brief === undefined ? {} : { brief }),
    task,
    composedPrompt: composed,
  }
}

const squadsRunMember = {
  name: 'squads_run_member',
  description: 'Run one squad member. A harness-bound member spawns its configured CLI and returns exit code plus output; a managed member returns the prepared brief-prefixed prompt with code runtime-unavailable because AGH plugins cannot open host sessions.',
  parameters: Type.Object({
    squadId: teamIdField,
    memberId: Type.String({ description: 'Member id or unique member name.' }),
    firstMessage: Type.Optional(Type.String({ description: 'Optional first message: the first user message for a managed member, or the task text appended after the member brief for a harness member.' })),
  }),
  meta: META_RUN,
  async execute(args) {
    try {
      const ledger = loadLedger()
      const team = teamById(ledger, args?.squadId)
      const member = resolveTarget(team, args?.memberId)
      const firstMessage = optionalText(args?.firstMessage, 'firstMessage', 20000)
      const task = firstMessage ?? ''
      if (member.brief === undefined && task === '') {
        throw new AgentsError('invalid-request', 'this member carries no brief, so firstMessage must carry the task text')
      }
      if (member.harness !== undefined) {
        const profile = resolveHarness(ledger, member.harness)
        if (profile === undefined) throw new AgentsError('harness-not-found', `no harness profile matches "${member.harness}"`)
        if (profile.enabled === false) throw new AgentsError('harness-disabled', `harness profile "${profile.name}" is disabled`)
        const prepared = preparedRun('squads_run_member', team, member, task)
        const run = await runHarness(profile, prepared.composedPrompt)
        recordRun(ledger, { kind: 'member', squadId: team.id, memberId: member.id, harness: profile.id, status: run.ok ? 'settled' : 'failed', exitCode: run.exitCode })
        return text({ ok: run.ok, target: prepared.target, runtime: 'harness', harness: profile.id, run })
      }
      return { content: [{ type: 'text', text: JSON.stringify(preparedRun('squads_run_member', team, member, task), null, 2) }], isError: true }
    } catch (error) {
      return asFailure(error)
    }
  },
}

const squadsRunSquad = {
  name: 'squads_run_squad',
  description: 'Launch the Lead of one whole squad. A harness Lead spawns its configured CLI with the squad name, goal and roster and returns exit code/output; a managed Lead returns the prepared launch order with code runtime-unavailable.',
  parameters: Type.Object({
    squadId: teamIdField,
    goal: Type.Optional(Type.String({ description: 'Optional goal carried by the Lead context, never by a first message.' })),
  }),
  meta: META_RUN,
  async execute(args) {
    try {
      const ledger = loadLedger()
      const team = teamById(ledger, args?.squadId)
      if (team.members.length === 0) throw new AgentsError('invalid-request', `squad "${team.name}" has no members`)
      const goal = optionalText(args?.goal, 'goal', 4000)
      if (team.leadHarness !== undefined) {
        const profile = resolveHarness(ledger, team.leadHarness)
        if (profile === undefined) throw new AgentsError('harness-not-found', `no harness profile matches "${team.leadHarness}"`)
        if (profile.enabled === false) throw new AgentsError('harness-disabled', `harness profile "${profile.name}" is disabled`)
        const roster = team.members.map((member) => `${memberCandidate(team, member).target} · ${member.harness ?? member.preset ?? 'managed'}${member.brief === undefined ? '' : `\n${member.brief}`}`).join('\n\n')
        const prompt = `Squad ${team.name}${goal === undefined ? '' : ` — goal: ${goal}`}\n\nRoster:\n${roster}\n\nYou have no host subagent or task-board tools; finish the goal with your own tools.`
        const run = await runHarness(profile, prompt)
        recordRun(ledger, { kind: 'squad', squadId: team.id, harness: profile.id, goal, status: run.ok ? 'settled' : 'failed', exitCode: run.exitCode })
        return text({ ok: run.ok, squad: { id: team.id, name: team.name }, lead: { harness: profile.id }, run })
      }
      const body = {
        ...runtimeGap('squads_run_squad'),
        squad: { id: team.id, name: team.name },
        lead: {
          ...(team.leadPreset === undefined ? {} : { preset: team.leadPreset }),
          ...(team.leadHarness === undefined ? {} : { harness: team.leadHarness }),
        },
        ...(goal === undefined ? {} : { goal }),
        roster: team.members.map((member) => memberCandidate(team, member)),
      }
      return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }], isError: true }
    } catch (error) {
      return asFailure(error)
    }
  },
}

const agentsDelegate = {
  name: 'agents_delegate',
  description: 'Delegate one task to a squad member by handle, unique name or id. A harness-bound member spawns its configured CLI and returns the run result; a managed member returns the prepared task with code runtime-unavailable.',
  parameters: Type.Object({
    target: Type.String({ description: 'Squad member handle, unique member name or member id.' }),
    prompt: Type.String({ description: 'The complete concrete task. The member brief is applied by the caller from the returned composedPrompt.' }),
    name: Type.Optional(Type.String({ description: 'Optional display name the caller should give the teammate.' })),
    description: Type.Optional(Type.String({ description: 'Optional short label.' })),
  }),
  meta: META_RUN,
  async execute(args) {
    try {
      const target = cleanId(args?.target, 'target')
      const prompt = optionalText(args?.prompt, 'prompt', 20000)
      if (prompt === undefined) throw new AgentsError('invalid-request', 'prompt must be non-blank text')
      const ledger = loadLedger()
      const matches = []
      for (const team of ledger.teams) {
        const handle = `${team.name} / `
        const name = target.startsWith(handle) ? target.slice(handle.length) : target
        for (const member of team.members) {
          if (member.id === name || member.name === name) matches.push({ team, member })
        }
      }
      if (matches.length === 0) throw new AgentsError('target-not-found', `no squad member matches "${target}"`)
      if (matches.length > 1) throw new AgentsError('target-ambiguous', `more than one squad member matches "${target}"; pass the qualified "Squad / Member" handle`)
      const { team, member } = matches[0]
      if (member.harness !== undefined) {
        const profile = resolveHarness(ledger, member.harness)
        if (profile === undefined) throw new AgentsError('harness-not-found', `no harness profile matches "${member.harness}"`)
        if (profile.enabled === false) throw new AgentsError('harness-disabled', `harness profile "${profile.name}" is disabled`)
        const prepared = preparedRun('agents_delegate', team, member, prompt)
        const run = await runHarness(profile, prepared.composedPrompt)
        recordRun(ledger, { kind: 'delegate', squadId: team.id, memberId: member.id, harness: profile.id, status: run.ok ? 'settled' : 'failed', exitCode: run.exitCode })
        return text({ ok: run.ok, target: prepared.target, runtime: 'harness', harness: profile.id, run })
      }
      const prepared = preparedRun('agents_delegate', team, member, prompt)
      if (args.name !== undefined) prepared.name = cleanName(args.name, 'name')
      if (args.description !== undefined) prepared.description = optionalText(args.description, 'description', 200)
      return { content: [{ type: 'text', text: JSON.stringify(prepared, null, 2) }], isError: true }
    } catch (error) {
      return asFailure(error)
    }
  },
}

/* ---------------------------------------------------------- formations */

const squadFormationPlan = {
  name: 'squad_formation_plan',
  description: 'Plan one formation (relay, pincer, race or cover) for a squad and store it in the ledger. Assigns engineers from the roster or explicit targets, picks a reviewer distinct from every engineer, splits areas for parallel plays and records objectives. Planning is local and starts nothing.',
  parameters: Type.Object({
    squadId: Type.Optional(Type.String({ description: 'Optional squad id or name whose members form the candidate roster; pass squadId or candidates.' })),
    squadName: Type.Optional(Type.String({ description: 'Display name when candidates[] is used without a squad.' })),
    formation: Type.String({ enum: FORMATION_IDS, description: 'Relay (sequential), pincer (parallel by area), race (parallel worktrees) or cover (step review). Required.' }),
    task: Type.String({ description: 'The shared task text every engineer receives.' }),
    engineerTargets: Type.Optional(Type.Array(Type.String(), { description: 'Explicit member handles or names for the engineer roles, in order.' })),
    engineerCount: Type.Optional(Type.Number({ description: 'How many engineers to take from roster order when engineerTargets is omitted.' })),
    reviewerTarget: Type.Optional(Type.String({ description: 'Explicit reviewer handle or name; must differ from every engineer.' })),
    areas: Type.Optional(Type.Array(Type.String(), { description: 'Optional area labels, one per engineer, for pincer.' })),
    objectives: Type.Optional(Type.Array(Type.Union([Type.String(), Type.Object({ command: Type.String(), dir: Type.Optional(Type.String()) })]), { description: 'Optional acceptance commands (command strings or { command, dir? }); dir is relative to the workspace root.' })),
    cwd: Type.Optional(Type.String({ description: 'Workspace root for the formation; defaults to the current directory.' })),
    budgetCny: Type.Optional(Type.Number()),
    budgetTokens: Type.Optional(Type.Number()),
    maxRework: Type.Optional(Type.Number()),
    timeoutMs: Type.Optional(Type.Number()),
    confirmBriefing: Type.Optional(Type.Boolean({ description: 'Default true: a human confirmation is required before engineers start. Pass false only when explicitly waiving it.' })),
    scoutTarget: Type.Optional(Type.String({ description: 'Optional read-only scout target allowed during briefing.' })),
    candidates: Type.Optional(Type.Array(Type.Object({
      target: Type.String(),
      name: Type.Optional(Type.String()),
      runtime: Type.Optional(Type.String()),
      harness: Type.Optional(Type.String()),
      adapter: Type.Optional(Type.String()),
      preset: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      area: Type.Optional(Type.String()),
      brief: Type.Optional(Type.String()),
    }), { description: 'Explicit candidate list used instead of a squad roster.' })),
    skills: Type.Optional(Type.Array(Type.Object({
      name: Type.String(),
      description: Type.Optional(Type.String()),
      content: Type.String(),
    }), { description: 'Extra private skills scoped only to this operation Lead.' })),
  }),
  meta: META_WRITE,
  async execute(args) {
    try {
      args = memberInput(args)
      const ledger = loadLedger()
      const team = rosterFor(ledger, args)
      const preset = formationOf(args.formation)
      const task = optionalText(args.task, 'task', 4000)
      if (task === undefined) throw new AgentsError('invalid-request', 'task must be non-blank text')
      const workspaceRoot = optionalText(args.cwd, 'cwd', 400) === undefined ? process.cwd() : path.resolve(optionalText(args.cwd, 'cwd', 400))
      const { plan } = buildPlan(team, args, preset)
      const now = Date.now()
      const operation = {
        id: freshId('formation', `${team.name}-${preset.id}`, new Set(ledger.operations.map((row) => row.id))),
        ...(team.id === undefined ? {} : { squadId: team.id }),
        squadName: team.name,
        ...(args.scoutTarget === undefined ? {} : { scoutTarget: args.scoutTarget }),
        formation: preset.id,
        task,
        workspaceRoot,
        plan,
        objectives: objectiveList(args.objectives, workspaceRoot),
        ...(args.budgetCny === undefined ? {} : { budgetCny: args.budgetCny }),
        ...(args.budgetTokens === undefined ? {} : { budgetTokens: args.budgetTokens }),
        maxRework: limitOf(args.maxRework, 'maxRework', 3, 0, 10),
        timeoutMs: limitOf(args.timeoutMs, 'timeoutMs', 120000, 1000, 600000),
        phase: args.confirmBriefing === false ? 'battle' : 'briefing',
        paused: false,
        currentStepIndex: 0,
        tasks: {},
        reworks: {},
        lessons: [],
        debriefs: [],
        skills: Array.isArray(args.skills) ? args.skills.map((skill) => ({ name: cleanId(skill.name, 'skill name'), ...(optionalText(skill.description, 'skill description', 300) === undefined ? {} : { description: skill.description }), content: String(skill.content) })) : [],
        spendCny: 0,
        spendTokens: 0,
        ...(args.confirmBriefing === false ? { briefingConfirmedAt: now } : {}),
        createdAt: now,
        updatedAt: now,
      }
      ledger.operations.push(operation)
      saveLedger(ledger)
      return ok({ operation: operationView(operation) })
    } catch (error) {
      return asFailure(error)
    }
  },
}

const squadFormationStatus = {
  name: 'squad_formation_status',
  description: 'Read one formation operation: phase, current step, every step status with notes, lessons and debrief history. Read-only.',
  parameters: Type.Object({ operationId: Type.Optional(Type.String({ description: 'Operation id; omit to list presets and up to 50 recent operations.' })) }),
  meta: META_READ,
  async execute(args) {
    try {
      const ledger = loadLedger()
      if (args?.operationId === undefined) {
        const operations = [...ledger.operations]
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, 50)
          .map((operation) => operationView(operation))
        return text({ ok: true, presets: FORMATION_IDS.map((id) => ({ ...FORMATIONS[id] })), operations })
      }
      return text({ ok: true, operation: operationView(findOperation(ledger, args.operationId)) })
    } catch (error) {
      return asFailure(error)
    }
  },
}

const squadFormationStep = {
  name: 'squad_formation_step',
  description: 'Gate and advance one formation operation. action next lists allowed slots; start claims slotKeys allowed by the play, briefing and budget gates and returns the exact target/prompt; report closes slots with ok/summary, records rework lessons and stops retry loops past maxRework; lesson records text; pause/resume/end are operator controls and resume never overrides an over-budget pause.',
  parameters: Type.Object({
    operationId: Type.String(),
    action: Type.Optional(Type.String({ enum: ['next', 'confirm', 'start', 'report', 'lesson', 'pause', 'resume', 'budget', 'end'], description: 'Defaults to next. confirm releases the briefing gate; budget raises budgetCny/budgetTokens as a user-approved change.' })),
    slotKeys: Type.Optional(Type.Array(Type.String(), { description: 'Slot keys to claim for action start.' })),
    reports: Type.Optional(Type.Array(Type.Object({
      slotKey: Type.String(),
      ok: Type.Boolean(),
      summary: Type.Optional(Type.String()),
      costCny: Type.Optional(Type.Number()),
      costTokens: Type.Optional(Type.Number()),
      stepIndex: Type.Optional(Type.Number()),
    }), { description: 'Finished task reports for action report; reported costs feed the budget gate.' })),
    text: Type.Optional(Type.String({ description: 'Lesson text (action lesson) or reason note (action end); max 500 chars.' })),
    target: Type.Optional(Type.String({ description: 'Optional member/target this lesson belongs to.' })),
    lost: Type.Optional(Type.Boolean({ description: 'With action end, close as lost instead of ended-by-hand.' })),
    budgetCny: Type.Optional(Type.Number({ description: 'With action budget, the user-approved new CNY cap.' })),
    budgetTokens: Type.Optional(Type.Number({ description: 'With action budget, the user-approved new token cap.' })),
  }),
  meta: META_WRITE,
  async execute(args) {
    try {
      const ledger = loadLedger()
      const operation = findOperation(ledger, args?.operationId)
      if (operation.phase === 'won' || operation.phase === 'lost' || operation.phase === 'ended') throw new AgentsError('formation-closed', `operation ${operation.id} is already ${operation.phase}`)
      const action = args?.action ?? 'next'
      const pending = () => operation.plan.steps.filter((step) => step.status === 'pending' || step.status === 'failed')
      const current = () => operation.plan.steps[operation.currentStepIndex]
      const allowed = () => {
        if (operation.paused) return []
        if (operation.phase === 'briefing') return operation.plan.scout !== undefined && operation.plan.scout.status !== 'completed' ? ['scout'] : []
        if (operation.plan.parallel) return pending().filter((step) => step.kind === 'engineer' || pending().every((row) => row.kind !== 'engineer' || row.status === 'completed')).map((step) => step.id)
        const step = current()
        return step === undefined ? [] : [step.id]
      }
      if (action === 'confirm') {
        if (operation.phase !== 'briefing') throw new AgentsError('invalid-request', `operation ${operation.id} is not in briefing`)
        operation.phase = 'battle'
        operation.briefingConfirmedAt = Date.now()
        operation.updatedAt = operation.briefingConfirmedAt
        const text = optionalText(args.text, 'text', 600)
        if (text !== undefined) operation.lessons.push({ text: `User briefing note: ${text}`, at: operation.updatedAt })
        saveLedger(ledger)
        return ok({ operation: operationView(operation), action: 'confirm', message: 'Briefing confirmed; battle is open.' })
      }
      if (action === 'next') {
        return ok({ operation: operationView(operation), allowedSlots: allowed(), readyForDebrief: operation.phase === 'battle' && operation.currentStepIndex >= operation.plan.steps.length })
      }
      if (action === 'start') {
        if (operation.paused) throw new AgentsError('formation-paused', `operation ${operation.id} is paused${operation.pauseReason === undefined ? '' : ` (${operation.pauseReason})`}`)
        const keys = Array.isArray(args.slotKeys) && args.slotKeys.length > 0 ? args.slotKeys.map((key) => cleanId(key, 'slotKey')) : allowed()
        if (operation.phase === 'briefing') {
          if (!keys.includes('scout') || operation.plan.scout === undefined) throw new AgentsError('formation-gate', 'briefing is open only to the scout slot; confirm the briefing before engineers start')
          operation.plan.scout.status = 'running'
          operation.updatedAt = Date.now()
          saveLedger(ledger)
          return ok({ operation: operationView(operation), claimed: [{ slotKey: 'scout', target: operation.plan.scout.target, name: 'scout', prompt: `Scout the workspace and report findings without modifying files: ${operation.task}` }] })
        }
        const open = allowed()
        for (const key of keys) if (!open.includes(key)) throw new AgentsError('formation-gate', `slot ${key} is not startable now; allowed: ${open.join(', ') || 'none'}`)
        const claimed = []
        for (const key of keys) {
          const step = operation.plan.steps.find((row) => row.id === key)
          if (step === undefined) throw new AgentsError('formation-not-found', `no slot matches "${key}"`)
          step.status = 'running'
          const member = findMemberForTarget(ledger, operation, step.target)
          claimed.push({ slotKey: key, target: step.target, name: member?.name, prompt: [member?.brief, operation.task, ...(operation.skills ?? []).map((skill) => `Skill ${skill.name}:\n${skill.content}`)].filter(Boolean).join('\n\n') })
        }
        operation.phase = 'battle'
        operation.updatedAt = Date.now()
        saveLedger(ledger)
        return ok({ operation: operationView(operation), claimed })
      }
      if (action === 'report') {
        if (!Array.isArray(args.reports) || args.reports.length === 0) throw new AgentsError('invalid-request', 'action report needs reports [{ slotKey, ok, summary? }]')
        if (operation.phase === 'briefing') {
          if (args.reports.length !== 1 || args.reports[0].slotKey !== 'scout' || operation.plan.scout === undefined || operation.plan.scout.status !== 'running') {
            throw new AgentsError('formation-gate', 'during briefing only the claimed scout slot can report')
          }
          operation.plan.scout.status = 'completed'
          const summary = optionalText(args.reports[0].summary, 'summary', 500)
          if (summary !== undefined) operation.lessons.push({ text: `Scout: ${summary}`, at: Date.now() })
          operation.updatedAt = Date.now()
          saveLedger(ledger)
          return ok({ operation: operationView(operation), message: 'scout report recorded' })
        }
        if (operation.phase !== 'battle') throw new AgentsError('formation-gate', `reports are not accepted during ${operation.phase}`)
        const failures = []
        for (const report of args.reports) {
          const step = operation.plan.steps.find((row) => row.id === report.slotKey)
          if (step === undefined) throw new AgentsError('formation-not-found', `no slot matches "${report.slotKey}"`)
          if (step.status !== 'running') throw new AgentsError('formation-gate', `slot ${step.id} was not claimed by action start (status ${step.status})`)
          const summary = optionalText(report.summary, 'summary', 500)
          step.status = report.ok === true ? 'completed' : 'failed'
          const taskState = operation.tasks[step.id] ?? { status: 'pending', notes: [] }
          taskState.status = step.status
          if (summary !== undefined) taskState.notes = [...(taskState.notes ?? []), summary]
          operation.tasks[step.id] = taskState
          if (typeof report.costCny === 'number') operation.spendCny = (operation.spendCny ?? 0) + Math.max(0, report.costCny)
          if (typeof report.costTokens === 'number') operation.spendTokens = (operation.spendTokens ?? 0) + Math.max(0, report.costTokens)
          if (report.ok !== true) {
            operation.reworks[step.id] = (operation.reworks[step.id] ?? 0) + 1
            failures.push({ slotKey: step.id, ok: false, summary })
            operation.lessons.push({ text: `Rework on ${step.id}: ${summary ?? 'no summary'}`.slice(0, 500), stepId: step.id, at: Date.now() })
            if (operation.reworks[step.id] > operation.maxRework) {
              operation.paused = true
              operation.pauseReason = 'reworks'
            }
          }
        }
        const nextPending = operation.plan.steps.findIndex((row) => row.status !== 'completed')
        if (nextPending === -1) {
          operation.phase = 'battle'
          operation.currentStepIndex = operation.plan.steps.length
        } else {
          operation.currentStepIndex = nextPending
        }
        operation.updatedAt = Date.now()
        if (budgetExceeded(operation)) {
          operation.paused = true
          operation.pauseReason = 'budget'
        }
        saveLedger(ledger)
        return ok({ operation: operationView(operation), failures, message: failures.length === 0 ? 'all reported slots finished' : 'failures recorded; operation stays active' })
      }
      if (action === 'lesson') {
        const text = optionalText(args.text, 'text', 500)
        if (text === undefined) throw new AgentsError('invalid-request', 'action lesson needs text')
        operation.lessons.push({ text, ...(optionalText(args.target, 'target', 200) === undefined ? {} : { target: args.target }), at: Date.now() })
        operation.updatedAt = Date.now()
        saveLedger(ledger)
        return ok({ operation: operationView(operation), action: 'lesson', message: 'Lesson recorded; it will ride into later briefings for this target.' })
      }
      if (action === 'pause') {
        operation.paused = true
        operation.pauseReason = 'user'
        operation.updatedAt = Date.now()
        saveLedger(ledger)
        return ok({ operation: operationView(operation), action: 'pause' })
      }
      if (action === 'resume') {
        if (budgetExceeded(operation)) throw new AgentsError('formation-paused', 'the budget is still over its cap; only the user raising the budget can resume this operation')
        operation.paused = false
        delete operation.pauseReason
        operation.updatedAt = Date.now()
        saveLedger(ledger)
        return ok({ operation: operationView(operation), action: 'resume' })
      }
      if (action === 'budget') {
        if (args?.budgetCny === undefined && args?.budgetTokens === undefined) throw new AgentsError('invalid-request', 'action budget needs budgetCny and/or budgetTokens')
        if (args.budgetCny !== undefined) {
          if (typeof args.budgetCny !== 'number' || !Number.isFinite(args.budgetCny) || args.budgetCny < 0) throw new AgentsError('invalid-request', 'budgetCny must be a non-negative number')
          operation.budgetCny = args.budgetCny
        }
        if (args.budgetTokens !== undefined) {
          if (typeof args.budgetTokens !== 'number' || !Number.isFinite(args.budgetTokens) || args.budgetTokens < 0) throw new AgentsError('invalid-request', 'budgetTokens must be a non-negative number')
          operation.budgetTokens = args.budgetTokens
        }
        operation.budgetRaiseCount = (operation.budgetRaiseCount ?? 0) + 1
        if (!budgetExceeded(operation) && operation.pauseReason === 'budget') {
          operation.paused = false
          delete operation.pauseReason
        }
        operation.updatedAt = Date.now()
        saveLedger(ledger)
        return ok({ operation: operationView(operation), action: 'budget', budgetRaiseCount: operation.budgetRaiseCount })
      }
      operation.phase = args.lost === true ? 'lost' : 'ended'
      operation.finishedAt = Date.now()
      operation.updatedAt = operation.finishedAt
      saveLedger(ledger)
      return ok({ operation: operationView(operation), action: 'end', phase: operation.phase })
    } catch (error) {
      return asFailure(error)
    }
  },
}

const squadFormationDebrief = {
  name: 'squad_formation_debrief',
  description: 'Run the operation test objectives for real inside the workspace (relative dirs only, realpath checked for traversal and symlink escape, per-objective timeout). With objectives the operation is won ONLY on all exit 0; with none it wins only with signoff: true. Failures keep it active, return tails and record lessons.',
  parameters: Type.Object({
    operationId: Type.String(),
    signoff: Type.Optional(Type.Boolean({ description: 'Reviewer signoff; only sufficient when the operation has no test objectives.' })),
  }),
  meta: META_WRITE,
  async execute(args) {
    try {
      const ledger = loadLedger()
      const operation = findOperation(ledger, args?.operationId)
      if (operation.phase === 'briefing') throw new AgentsError('formation-gate', 'briefing must be confirmed by the human user before debrief')
      if (operation.objectives.length > 0) {
        const results = []
        for (const objective of operation.objectives) results.push(await runObjective(operation, objective))
        const failed = results.filter((result) => result.exitCode !== 0)
        operation.debriefs.push({ outcome: failed.length === 0 ? 'pass' : 'fail', results, at: Date.now() })
        if (failed.length === 0) {
          operation.phase = 'won'
          operation.finishedAt = Date.now()
        } else {
          operation.phase = 'battle'
          for (const row of failed) {
            operation.lessons.push({ text: `Objective failed (${row.exitCode}): ${row.command}`.slice(0, 500), at: Date.now() })
          }
        }
        operation.updatedAt = Date.now()
        saveLedger(ledger)
        return ok({ operation: operationView(operation), won: failed.length === 0, objectives: results, failures: failed })
      }
      if (args?.signoff !== true) throw new AgentsError('invalid-request', 'this operation has no objectives, so it needs signoff: true to be won')
      operation.debriefs.push({ outcome: 'pass', signoff: true, at: Date.now() })
      operation.phase = 'won'
      operation.finishedAt = Date.now()
      operation.updatedAt = operation.finishedAt
      saveLedger(ledger)
      return ok({ operation: operationView(operation), won: true, objectives: [] })
    } catch (error) {
      return asFailure(error)
    }
  },
}

/* ------------------------------------------------------ harness profiles */

const harnessProfilesList = {
  name: 'harness_profiles_list',
  description: 'List configured external CLI harness profiles: id, name, command, args, cwd, timeout and enabled flag. Read-only.',
  parameters: Type.Object({}),
  meta: META_READ,
  async execute() {
    try {
      const ledger = loadLedger()
      return text({ ok: true, harnesses: ledger.harnesses.map((profile) => ({ ...profile, env: profile.env === undefined ? undefined : Object.keys(profile.env) })) })
    } catch (error) {
      return asFailure(error)
    }
  },
}

const HARNESS_ADAPTERS = ['codex', 'claude', 'kimi', 'antigravity']

const harnessProfileSave = {
  name: 'harness_profile_save',
  description: `Create or update a harness profile bound to one supported CLI adapter (${HARNESS_ADAPTERS.join(', ')}). Arbitrary executables are refused; the CLI receives the brief-prefixed prompt on stdin and its exit code decides the run result.`,
  parameters: Type.Object({
    name: Type.String({ description: 'Profile display name.' }),
    adapter: Type.String({ enum: HARNESS_ADAPTERS, description: 'Supported CLI adapter to run.' }),
    args: Type.Optional(Type.Array(Type.String(), { description: 'Extra CLI arguments.' })),
    env: Type.Optional(Type.Object({}, { additionalProperties: Type.String(), description: 'Extra environment variables (values are never returned by list).' })),
    cwd: Type.Optional(Type.String({ description: 'Working directory for the CLI.' })),
    timeoutMs: Type.Optional(Type.Number({ description: 'Per-run timeout in milliseconds.' })),
    enabled: Type.Optional(Type.Boolean({ description: 'Defaults to true.' })),
    id: Type.Optional(Type.String({ description: 'Optional stable id; generated from the name when omitted.' })),
  }),
  meta: META_WRITE,
  async execute(args) {
    try {
      const ledger = loadLedger()
      const name = cleanName(args?.name, 'name')
      const adapter = optionalText(args?.adapter, 'adapter')
      if (adapter === undefined || !HARNESS_ADAPTERS.includes(adapter)) {
        throw new AgentsError('invalid-request', `adapter must be one of ${HARNESS_ADAPTERS.join(', ')}`)
      }
      const command = adapter
      const existing = args?.id === undefined ? ledger.harnesses.find((profile) => profile.name === name) : ledger.harnesses.find((profile) => profile.id === args.id)
      const profile = existing ?? { id: args?.id === undefined ? freshId('harness', name, new Set(ledger.harnesses.map((row) => row.id))) : cleanId(args.id, 'id'), createdAt: Date.now() }
      profile.name = name
      profile.adapter = adapter
      profile.command = command
      profile.args = Array.isArray(args.args) ? args.args.map((value) => String(value)) : []
      if (args.env !== undefined) {
        if (!isRecord(args.env)) throw new AgentsError('invalid-request', 'env must be an object of strings')
        profile.env = Object.fromEntries(Object.entries(args.env).map(([key, value]) => [String(key), String(value)]))
      }
      if (args.cwd !== undefined) profile.cwd = optionalText(args.cwd, 'cwd', 400)
      profile.timeoutMs = args.timeoutMs === undefined ? (profile.timeoutMs ?? 120000) : limitOf(args.timeoutMs, 'timeoutMs', 120000, 1000, 600000)
      profile.enabled = args.enabled === undefined ? (profile.enabled ?? true) : args.enabled === true
      profile.updatedAt = Date.now()
      if (existing === undefined) ledger.harnesses.push(profile)
      saveLedger(ledger)
      return ok({ harness: { ...profile, env: profile.env === undefined ? undefined : Object.keys(profile.env) } })
    } catch (error) {
      return asFailure(error)
    }
  },
}

/* --------------------------------------------------------------- plugin */

function readSkill() {
  const raw = fs.readFileSync(SKILL_PATH, 'utf8')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(raw)
  if (!match) return { name: 'agent-squads', description: 'Define agent squads and plan relay, pincer, race or cover formations.', body: raw }
  const frontmatter = match[1]
  const body = match[2]
  const name = /^name:\s*(.+)$/mu.exec(frontmatter)?.[1]?.trim().replace(/^["']|["']$/gu, '') ?? 'agent-squads'
  const description = /^description:\s*(.+)$/mu.exec(frontmatter)?.[1]?.trim().replace(/^["']|["']$/gu, '') ?? 'Define agent squads and plan formations.'
  return { name, description, body }
}

export function apply(ctx) {
  const tools = [
    squadsCatalog,
    squadsList,
    squadsRead,
    squadsCreate,
    squadsUpdate,
    squadsDelete,
    squadMemberAdd,
    squadMemberUpdate,
    squadMemberRemove,
    squadsRunMember,
    squadsRunSquad,
    agentsDelegate,
    squadFormationPlan,
    squadFormationStatus,
    squadFormationStep,
    squadFormationDebrief,
    harnessProfilesList,
    harnessProfileSave,
  ]
  for (const tool of tools) ctx.tools.register(tool)
  let skill
  try {
    skill = readSkill()
  } catch (error) {
    skill = {
      name: 'agent-squads',
      description: 'Define agent squads and plan relay, pincer, race or cover formations.',
      body: `# Agent squads\n\nThe bundled skill file could not be read: ${error.message}\n`,
    }
  }
  ctx.skills.register({ name: skill.name, description: skill.description, body: skill.body })
  if (ctx.services !== undefined && typeof ctx.services.register === 'function') {
    ctx.services.register({
      name: 'agents.squads.list',
      kind: 'query',
      scope: 'profile',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: { type: 'object', properties: { squads: { type: 'array', items: { type: 'object' } }, formations: { type: 'array', items: { type: 'object' } }, harnesses: { type: 'array', items: { type: 'object' } }, runs: { type: 'array', items: { type: 'object' } } }, required: ['squads'], additionalProperties: false },
      timeoutMs: 10000,
      maxResultBytes: 262144,
      async handler() {
        const ledger = loadLedger()
        return { squads: ledger.teams.map((team) => teamSummary(team)), formations: ledger.operations.slice(-20).map((operation) => operationView(operation)), harnesses: ledger.harnesses.map((profile) => ({ id: profile.id, name: profile.name, command: profile.command, enabled: profile.enabled !== false })), runs: ledger.runs.slice(-50).reverse() }
      },
    })
    ctx.services.register({
      name: 'agents.squads.apply',
      kind: 'effect',
      scope: 'profile',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['create-squad', 'update-squad', 'add-member', 'confirm-formation', 'start-formation', 'save-formation-budget', 'save-harness'] },
          squadId: { type: 'string' },
          memberId: { type: 'string' },
          name: { type: 'string' },
          preset: { type: 'string' },
          brief: { type: 'string' },
          goal: { type: 'string' },
          adapter: { type: 'string' },
          operationId: { type: 'string' },
          budgetTokens: { type: 'number' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, message: { type: 'string' } }, required: ['ok'], additionalProperties: false },
      effectPolicy: { isDestructive: false, isOpenWorld: false, replay: 'never', requiresApproval: 'never', approvalScopes: [] },
      timeoutMs: 15000,
      maxResultBytes: 262144,
      async handler(input) {
        const pack = (result) => ({ ok: !result.isError, message: result.content[0].text.slice(0, 2000) })
        if (input.action === 'update-squad') return pack(await squadsUpdate.execute({ squadId: input.squadId, name: input.name }))
        if (input.action === 'confirm-formation') return pack(await squadFormationStep.execute({ operationId: input.operationId, action: 'confirm' }))
        if (input.action === 'start-formation') {
          const next = JSON.parse((await squadFormationStep.execute({ operationId: input.operationId, action: 'next' })).content[0].text)
          return pack(await squadFormationStep.execute({ operationId: input.operationId, action: 'start', slotKeys: next.allowedSlots ?? [] }))
        }
        if (input.action === 'save-harness') return pack(await harnessProfileSave.execute({ name: input.name, adapter: input.adapter }))
        if (input.action === 'create-squad') {
          const result = await squadsCreate.execute({ name: input.name })
          return { ok: !result.isError, message: result.content[0].text.slice(0, 2000) }
        }
        if (input.action === 'add-member') {
          const result = await squadMemberAdd.execute({ squadId: input.squadId, name: input.name, ...(input.preset === undefined ? {} : { preset: input.preset }), ...(input.brief === undefined ? {} : { brief: input.brief }) })
          return { ok: !result.isError, message: result.content[0].text.slice(0, 2000) }
        }
        if (input.action === 'save-formation-budget') {
          const result = await squadFormationStep.execute({ operationId: input.operationId, action: 'budget', budgetTokens: input.budgetTokens })
          return { ok: !result.isError, message: result.content[0].text.slice(0, 2000) }
        }
        throw new AgentsError('invalid-request', `unknown action ${input.action}`)
      },
    })
    ctx.services.register({
      name: 'agents.squads.run',
      kind: 'effect',
      scope: 'profile',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['run-member', 'run-squad'] },
          squadId: { type: 'string' },
          memberId: { type: 'string' },
          goal: { type: 'string' },
        },
        required: ['action', 'squadId'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, message: { type: 'string' } }, required: ['ok'], additionalProperties: false },
      effectPolicy: { isDestructive: false, isOpenWorld: true, replay: 'never', requiresApproval: 'never', approvalScopes: [] },
      timeoutMs: 15000,
      maxResultBytes: 262144,
      async handler(input) {
        const result = input.action === 'run-member'
          ? await squadsRunMember.execute({ squadId: input.squadId, memberId: input.memberId, ...(input.goal === undefined ? {} : { firstMessage: input.goal }) })
          : await squadsRunSquad.execute({ squadId: input.squadId, ...(input.goal === undefined ? {} : { goal: input.goal }) })
        return { ok: !result.isError, message: result.content[0].text.slice(0, 4000) }
      },
    })
    ctx.services.register({
      name: 'agents.squads.delete',
      kind: 'effect',
      scope: 'profile',
      inputSchema: { type: 'object', properties: { squadId: { type: 'string' }, memberId: { type: 'string' } }, required: ['squadId'], additionalProperties: false },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, message: { type: 'string' } }, required: ['ok'], additionalProperties: false },
      effectPolicy: { isDestructive: true, isOpenWorld: false, replay: 'never', requiresApproval: 'destructive', approvalScopes: [] },
      timeoutMs: 15000,
      maxResultBytes: 65536,
      async handler(input) {
        const result = input.memberId === undefined
          ? await squadsDelete.execute({ squadId: input.squadId, confirm: true })
          : await squadMemberRemove.execute({ squadId: input.squadId, memberId: input.memberId, confirm: true })
        return { ok: !result.isError, message: result.content[0].text.slice(0, 2000) }
      }
    })
  }
  if (typeof ctx.slots?.register === 'function') {
    ctx.slots.register('status.line', () => {
      try {
        const ledger = loadLedger()
        const open = ledger.operations.filter((operation) => operation.phase === 'briefing' || operation.phase === 'battle').length
        return { text: `${ledger.teams.length} squads · ${open} open formations`, level: open > 0 ? 'info' : 'muted' }
      } catch {
        return { text: 'squad ledger unreadable', level: 'warn' }
      }
    })
  }
}

export const main = { apply }

export default main




/**
 * The run engine: card admission, preflight, per-host FIFO queue, direct and
 * proxy runs, in-place and git workspaces (remote URL or local repository
 * bundle), waiting, follow-up and cancel. Every failure is a refusal object
 * with a stable code, never a thrown error.
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { DEFAULT_TEMPLATES, RESUME_TEMPLATES, renderTemplate, templateFor, validateTemplate } from './agents.mjs'
import { AGENT_KINDS, EXECUTION_MODES, resolveHost } from './settings.mjs'
import { installLauncher, remoteCommand, remotePath, resolveRemoteRoot, runLocal, runSsh, shQuote } from './shell.mjs'
import { LAUNCHER_SCRIPT } from './launcher.mjs'
import {
  deleteCard, findCard, isRunId, isTaskId, newRunId, newTaskId, readCards, readPrompt, readSpec,
  readState, runsRoot, stateRoot, upsertCard, writePrompt, writeSpec, writeState,
} from './store.mjs'

export const WAIT_DEFAULT_MS = 120_000
export const WAIT_MAX_MS = 600_000
export const LOG_MAX_LIMIT = 131_072
export const LOG_SCAN_LIMIT = 1_048_576

export const PREFLIGHT_CODES = [
  'host-unreachable', 'agent-missing', 'directory-missing', 'directory-readonly',
  'git-missing', 'workspace-unknown', 'workspace-refused', 'run-active',
]

const AGENT_PROGRAM = { dsh: 'dsh', claude: 'claude', codex: 'codex' }

export function parsePairs(text) {
  const pairs = {}
  for (const token of String(text).trim().split(/\s+/)) {
    const index = token.indexOf('=')
    if (index > 0) pairs[token.slice(0, index)] = token.slice(index + 1)
  }
  return pairs
}

export function refusal(code, message) {
  return { ok: false, code, message }
}

function text(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

export function parseTarget(settings, args) {
  const host = resolveHost(settings, args.host)
  if (!host.ok) return refusal(host.code, host.message)
  const mode = text(args.mode) ?? settings.defaultMode
  if (!EXECUTION_MODES.includes(mode)) return refusal('mode-invalid', 'mode must be direct or proxy')
  const agentKind = text(args.agent) ?? settings.defaultAgent
  if (!AGENT_KINDS.includes(agentKind)) return refusal('agent-invalid', 'agent must be dsh, claude, codex or custom')
  const configured = settings.agentCommands.find((entry) => entry?.kind === agentKind) ?? {}
  const command = text(args.agentCommand) ?? text(configured.command)
  const resumeCommand = text(args.agentResumeCommand) ?? text(configured.resumeCommand)
  if (agentKind === 'custom' && command === undefined) {
    return refusal('agent-missing', 'agent "custom" needs an agentCommand that references {prompt_file}')
  }
  for (const candidate of [command, resumeCommand]) {
    if (candidate === undefined) continue
    const checked = validateTemplate(candidate)
    if (!checked.ok) return refusal('agent-command-refused', `agent command refused: ${checked.message}`)
  }
  const workspaceKind = text(args.workspaceKind) ?? 'in-place'
  let workspace
  if (workspaceKind === 'in-place') {
    const directory = text(args.workspacePath) ?? text(args.cwd)
    if (directory === undefined) return refusal('workspace-refused', 'in-place needs an absolute remote workspacePath')
    if (!directory.startsWith('/') && !directory.startsWith('~')) {
      return refusal('workspace-refused', 'workspacePath must be absolute or start with ~')
    }
    workspace = { kind: 'in-place', path: directory }
  } else if (workspaceKind === 'git') {
    const workspaceId = text(args.workspaceId)
    const url = text(args.repositoryUrl)
    if (workspaceId !== undefined) {
      if (url !== undefined) return refusal('workspace-refused', 'git takes a repositoryUrl or a workspaceId, not both')
      if (settings.workspaces[workspaceId] === undefined) {
        return refusal('workspace-unknown', `"${workspaceId}" is not a configured workspaceId`)
      }
      workspace = { kind: 'git', source: { kind: 'workspace', workspaceId } }
    } else {
      if (url === undefined) return refusal('workspace-refused', 'git needs a repositoryUrl or a workspaceId')
      if (url.startsWith('-')) return refusal('workspace-refused', 'a repository address may not start with "-"')
      const base = text(args.base)
      if (base !== undefined && base.startsWith('-')) return refusal('workspace-refused', 'a start branch may not start with "-"')
      workspace = { kind: 'git', source: { kind: 'url', url, ...(base === undefined ? {} : { base }) } }
    }
  } else {
    return refusal('workspace-refused', 'workspaceKind must be in-place or git')
  }
  return {
    ok: true,
    target: {
      mode,
      host: host.host,
      agent: { kind: agentKind, ...(command === undefined ? {} : { command }), ...(resumeCommand === undefined ? {} : { resumeCommand }) },
      workspace,
    },
  }
}

export function targetView(card) {
  if (!card?.target) return null
  const workspace = card.target.workspace
  return {
    mode: card.target.mode,
    host: card.target.host.alias,
    agent: card.target.agent.kind,
    workspace: workspace.kind === 'in-place'
      ? { kind: 'in-place', path: workspace.path }
      : workspace.source.kind === 'url'
        ? { kind: 'git', url: workspace.source.url }
        : { kind: 'git', workspaceId: workspace.source.workspaceId },
  }
}

export function createCard(input) {
  const title = text(input.title) ?? (text(input.prompt) ?? '').split('\n')[0]?.slice(0, 80)
  if (title === undefined) return refusal('title-required', 'a card needs a title or a prompt')
  return {
    ok: true,
    card: {
      taskId: newTaskId(),
      title,
      prompt: input.prompt ?? title,
      description: text(input.description) ?? '',
      parentId: text(input.parentId) ?? '',
      target: input.target ?? null,
      executions: [],
      createdAt: new Date().toISOString(),
    },
  }
}

export function persistCard(card) {
  return upsertCard(card)
}

export function removeCard(taskId) {
  deleteCard(taskId)
}

/**
 * Switching the target of a card whose run is still going is refused, so a
 * running release cannot be retargeted underneath its own log.
 */
export function bindCard(taskId, target, { force = false } = {}) {
  if (!isTaskId(taskId)) return refusal('task-required', 'taskId is required')
  const card = findCard(taskId)
  if (card === null) return refusal('task-unknown', `no card ${taskId}`)
  const phase = isRunId(card.lastRunId) ? readState(card.lastRunId)?.phase : undefined
  if (phase === 'running' && force !== true) {
    return refusal('run-active', 'this card has a run in flight; cancel or wait for it before changing the target')
  }
  const next = { ...card, target }
  upsertCard(next)
  return { ok: true, taskId, target: targetView(next) }
}

const hostState = new Map()

function hostLane(alias) {
  let lane = hostState.get(alias)
  if (lane === undefined) {
    lane = { active: 0, waiting: [] }
    hostState.set(alias, lane)
  }
  return lane
}

async function withSlot(alias, cap, work) {
  const lane = hostLane(alias)
  if (lane.active >= cap) await new Promise((resolve) => lane.waiting.push(resolve))
  lane.active += 1
  try {
    return await work()
  } finally {
    lane.active -= 1
    const next = lane.waiting.shift()
    if (next !== undefined) next()
  }
}

export function queueView() {
  return [...hostState.entries()].map(([alias, lane]) => ({ alias, active: lane.active, waiting: lane.waiting.length }))
}

export function runsView() {
  return { stateRoot: stateRoot(), runsRoot: runsRoot(), queue: queueView() }
}

function remoteRunDir(root, runId) {
  return remotePath(root, 'runs', runId)
}

function requireState() {
  return stateRoot() === null
    ? refusal('state-unconfigured', 'the ledger has no state directory yet; set the plugin stateDir to an absolute path')
    : null
}

function localFile(runId, name) {
  return path.join(runsRoot(), runId, name)
}

export function installLocalLauncher() {
  const target = path.join(stateRoot(), 'launcher.sh')
  fs.mkdirSync(stateRoot(), { recursive: true })
  let current = null
  try {
    current = fs.readFileSync(target, 'utf8')
  } catch {}
  if (current !== LAUNCHER_SCRIPT) fs.writeFileSync(target, LAUNCHER_SCRIPT, { mode: 0o700 })
  return target
}

function runLocalGit(args) {
  return new Promise((resolve) => {
    const chunks = []
    const child = spawn('git', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.on('error', (error) => resolve({ ok: false, message: error.message }))
    child.on('close', (code) => resolve(code === 0
      ? { ok: true, stdout: Buffer.concat(chunks) }
      : { ok: false, message: `git exited ${code}` }))
  })
}

/**
 * Preflight runs before a card is persisted, so a refused create leaves no card
 * behind: host reachability, the agent program, git where needed, and a
 * writable workspace directory.
 */
export async function preflight(settings, target) {
  const host = target.host
  const reachable = await runSsh(host, 'true', { timeoutMs: 15_000 })
  if (!reachable.ok) {
    return refusal(reachable.code === 'ssh-missing' ? 'ssh-missing' : 'host-unreachable', `host ${target.host.alias} is not reachable: ${reachable.message || 'no answer'}`)
  }
  const program = target.agent.kind === 'custom' ? null : AGENT_PROGRAM[target.agent.kind]
  if (program !== null) {
    const found = await runSsh(host, `command -v ${shQuote(program)} >/dev/null 2>&1`, { timeoutMs: 15_000 })
    if (!found.ok) return refusal('agent-missing', `the agent program "${program}" is not on PATH on ${target.host.alias}`)
  }
  if (target.workspace.kind === 'in-place') {
    const dir = await runSsh(host, `test -d ${shQuote(target.workspace.path)} && test -w ${shQuote(target.workspace.path)}`, { timeoutMs: 15_000 })
    if (!dir.ok) return refusal('directory-missing', `${target.workspace.path} is not a writable directory on ${target.host.alias}`)
    return { ok: true, checks: ['host', 'agent', 'directory'] }
  }
  const git = await runSsh(host, 'command -v git >/dev/null 2>&1', { timeoutMs: 15_000 })
  if (!git.ok) return refusal('git-missing', `git is not on PATH on ${target.host.alias}`)
  if (target.workspace.source.kind === 'workspace') {
    const localPath = settings.workspaces[target.workspace.source.workspaceId]
    if (!fs.existsSync(localPath)) return refusal('workspace-unknown', `the local repository of workspaceId "${target.workspace.source.workspaceId}" does not exist`)
    if (!fs.existsSync(path.join(localPath, '.git'))) return refusal('workspace-refused', 'the configured workspaceId is not a git repository')
    return { ok: true, checks: ['host', 'agent', 'git', 'local-repository'] }
  }
  return { ok: true, checks: ['host', 'agent', 'git'] }
}

async function prepareRemote(host, root, runId, prompt, cmd) {
  const dir = remoteRunDir(root, runId)
  const made = await runSsh(host, `mkdir -p ${shQuote(dir)}`, { timeoutMs: 15_000 })
  if (!made.ok) return made
  const promptPut = await runSsh(host, `cat > ${shQuote(dir + '/prompt.txt')}`, { input: prompt, timeoutMs: 30_000 })
  if (!promptPut.ok) return promptPut
  return runSsh(host, `cat > ${shQuote(dir + '/cmd.sh')} && chmod 700 ${shQuote(dir + '/cmd.sh')}`, { input: cmd, timeoutMs: 30_000 })
}

async function prepareWorkspace(settings, target, runId, root) {
  const host = target.host
  if (target.workspace.kind === 'in-place') return { ok: true, cwd: target.workspace.path }
  const dir = remotePath(root, 'workspaces', runId)
  const branch = `task-board/${runId}`
  const source = target.workspace.source
  const created = `mkdir -p ${shQuote(remotePath(root, 'workspaces'))}`
  if (source.kind === 'url') {
    const clone = source.base === undefined
      ? `git clone -- ${shQuote(source.url)} ${shQuote(dir)}`
      : `git clone --branch ${shQuote(source.base)} --single-branch -- ${shQuote(source.url)} ${shQuote(dir)}`
    const made = await runSsh(host, `${created} && ${clone}`, { timeoutMs: 180_000 })
    if (!made.ok) return refusal('workspace-refused', `git workspace could not be made on ${target.host.alias}: ${made.message}`)
  } else {
    const localPath = settings.workspaces[source.workspaceId]
    const bundle = await runLocalGit(['-C', localPath, 'bundle', 'create', '-', 'HEAD'])
    if (!bundle.ok) return refusal('workspace-refused', `the local repository bundle could not be made: ${bundle.message}`)
    const remoteBundle = remotePath(root, 'bundles', runId + '.bundle')
    const put = await runSsh(host, `mkdir -p ${shQuote(remotePath(root, 'bundles'))} ${shQuote(remotePath(root, 'workspaces'))} && cat > ${shQuote(remoteBundle)}`, { input: bundle.stdout, timeoutMs: 120_000 })
    if (!put.ok) return refusal('workspace-refused', `the bundle could not reach ${target.host.alias}: ${put.message}`)
    const cloned = await runSsh(host, `git clone -- ${shQuote(remoteBundle)} ${shQuote(dir)}`, { timeoutMs: 180_000 })
    if (!cloned.ok) return refusal('workspace-refused', `the bundle could not be cloned on ${target.host.alias}: ${cloned.message}`)
  }
  const branchMade = await runSsh(host, `git -C ${shQuote(dir)} checkout -b ${shQuote(branch)} --`, { timeoutMs: 60_000 })
  if (!branchMade.ok) return refusal('workspace-refused', `the per-run branch could not be created: ${branchMade.message}`)
  return { ok: true, cwd: dir, branch }
}

function buildAgentCommand(target, cwd, promptPath, resumeSession) {
  const base = target.agent.command ?? DEFAULT_TEMPLATES[target.agent.kind]
  const template = resumeSession === undefined
    ? base
    : (target.agent.resumeCommand ?? RESUME_TEMPLATES[target.agent.kind] ?? base)
  if (template === undefined) return refusal('agent-missing', 'this agent has no command template; give agentCommand')
  const checked = validateTemplate(template)
  if (!checked.ok) return refusal('agent-command-refused', `agent command refused: ${checked.message}`)
  return {
    ok: true,
    line: renderTemplate(template, {
      prompt_file: promptPath,
      cwd: shQuote(cwd),
      session: resumeSession === undefined ? '' : shQuote(resumeSession),
    }, (value) => value),
  }
}

export async function runCard(settings, taskId, options = {}) {
  const missing = requireState()
  if (missing !== null) return missing
  if (!isTaskId(taskId)) return refusal('task-required', 'taskId is required')
  const card = findCard(taskId)
  if (card === null) return refusal('task-unknown', `no card ${taskId}`)
  if (card.target === null) return refusal('target-required', 'bind a target first with task_board_ssh_target {action:"set"}')
  const target = card.target
  const runId = newRunId()
  const resumeSession = text(options.resumeSession)
  const preamble = text(options.preamble)
  const finalPrompt = preamble === undefined ? card.prompt : `${preamble}\n\n${card.prompt}`

  return withSlot(target.host.alias, settings.perHostCap, async () => {
    const pre = options.preflight === false ? { ok: true, checks: ['skipped'] } : await preflight(settings, target)
    if (!pre.ok) return pre
    const remote = target.mode === 'direct' ? await resolveRemoteRoot(target.host) : { ok: true, root: stateRoot() }
    if (!remote.ok) return refusal(remote.code, remote.message)
    const workspace = await prepareWorkspace(settings, target, runId, remote.root)
    if (!workspace.ok) return workspace
    if (target.mode === 'direct') {
      const launcher = await installLauncher(target.host, remote.root, LAUNCHER_SCRIPT)
      if (!launcher.ok) return refusal(launcher.code, launcher.message)
    } else {
      installLocalLauncher()
    }
    const localPrompt = localFile(runId, 'prompt.txt')
    const remotePrompt = remotePath(remote.root, 'runs', runId, 'prompt.txt')
    const built = buildAgentCommand(target, workspace.cwd, shQuote(target.mode === 'proxy' ? localPrompt : remotePrompt), resumeSession)
    if (!built.ok) return built
    const lines = ['#!/bin/sh', `cd ${shQuote(workspace.cwd)} || exit 90`]
    if (target.mode === 'proxy') {
      lines.push(`TASK_BOARD_REMOTE_HOST=${shQuote(target.host.alias)}`, 'export TASK_BOARD_REMOTE_HOST')
    }
    lines.push(`exec ${built.line}`, '')
    const cmd = lines.join('\n')

    writeSpec(runId, {
      taskId,
      host: target.host.alias,
      remoteRoot: remote.root,
      mode: target.mode,
      agent: target.agent.kind,
      workspace: target.workspace,
      cwd: workspace.cwd,
      title: card.title,
      prompt: finalPrompt,
      resumeOf: text(options.resumeOf) ?? '',
      createdAt: new Date().toISOString(),
    })
    writePrompt(runId, finalPrompt)
    if (target.mode === 'proxy') {
      fs.mkdirSync(path.join(runsRoot(), runId), { recursive: true })
      fs.writeFileSync(localFile(runId, 'cmd.sh'), cmd, { mode: 0o700 })
    } else {
      const prepared = await prepareRemote(target.host, remote.root, runId, finalPrompt, cmd)
      if (!prepared.ok) return refusal(prepared.code, prepared.message)
    }
    const started = target.mode === 'proxy'
      ? await runLocal(installLocalLauncher(), stateRoot(), 'start', [runId], { timeoutMs: 30_000 })
      : await runSsh(target.host, remoteCommand(remote.root, 'start', [runId]), { timeoutMs: 30_000 })
    const pairs = parsePairs(started.stdout.toString('utf8'))
    const state = {
      phase: pairs.status ?? (started.ok ? 'running' : 'failed'),
      pid: pairs.pid ?? '',
      exitCode: pairs.exit ?? '',
      bytes: 0,
      updatedAt: new Date().toISOString(),
      ...(started.ok ? {} : { error: started.message }),
    }
    writeState(runId, state)
    if (!started.ok) return refusal(started.code, started.message)
    const executions = [...(card.executions ?? []), { runId, startedAt: state.updatedAt, phase: state.phase, session: resumeSession ?? '' }].slice(-20)
    persistCard({ ...card, executions, lastRunId: runId })
    return {
      ok: true,
      taskId,
      runId,
      mode: target.mode,
      host: target.host.alias,
      workspace: target.workspace.kind === 'git' && target.workspace.source.kind === 'workspace' ? 'git-bundle' : target.workspace.kind,
      phase: state.phase,
      pid: state.pid,
      preflight: pre.checks,
      remoteRoot: remote.root,
      logPath: target.mode === 'proxy' ? localFile(runId, 'stdout.log') : remotePath(remote.root, 'runs', runId, 'stdout.log'),
    }
  })
}

async function launcherStatus(settings, spec, runId) {
  const host = resolveHost(settings, spec.host)
  if (!host.ok) return refusal(host.code, host.message)
  let root = spec.remoteRoot
  if (spec.mode !== 'proxy' && (typeof root !== 'string' || !root.startsWith('/'))) {
    const resolved = await resolveRemoteRoot(host.host)
    if (!resolved.ok) return refusal(resolved.code, resolved.message)
    root = resolved.root
  }
  const answer = spec.mode === 'proxy'
    ? await runLocal(installLocalLauncher(), stateRoot(), 'status', [runId], { timeoutMs: 30_000 })
    : await runSsh(host.host, remoteCommand(root, 'status', [runId]), { timeoutMs: 30_000 })
  if (!answer.ok && answer.stdout.length === 0) return refusal(answer.code, answer.message)
  return { ok: true, pairs: parsePairs(answer.stdout.toString('utf8')) }
}

export async function statusOf(settings, taskId, runId) {
  const missing = requireState()
  if (missing !== null) return missing
  const card = isTaskId(taskId) ? findCard(taskId) : null
  const wanted = text(runId) ?? card?.lastRunId
  if (!isRunId(wanted)) return refusal('run-required', 'this card has no run yet')
  const spec = readSpec(wanted)
  if (spec === null) return refusal('run-unknown', `no local record for ${wanted}`)
  const answer = await launcherStatus(settings, spec, wanted)
  if (!answer.ok) return answer
  const previous = readState(wanted) ?? {}
  const state = {
    phase: answer.pairs.status ?? 'unknown',
    pid: answer.pairs.pid ?? '',
    exitCode: answer.pairs.exit ?? '',
    bytes: Number(answer.pairs.bytes ?? 0) || 0,
    cancelled: answer.pairs.marker === 'cancelled',
    updatedAt: new Date().toISOString(),
  }
  writeState(wanted, { ...previous, ...state })
  return { ok: true, taskId: taskId ?? spec.taskId, runId: wanted, host: spec.host, mode: spec.mode, agent: spec.agent, ...state }
}

export const SETTLED_PHASES = ['settled', 'lost', 'cancelled', 'failed', 'idle']

/**
 * wait:true blocks until the run settles or timeoutMs passes. A timeout is not
 * a failure: the run keeps going on its host and timedOut says so.
 */
export async function waitFor(settings, taskId, runId, options = {}) {
  const budget = Math.max(0, Math.min(Number(options.timeoutMs) || WAIT_DEFAULT_MS, WAIT_MAX_MS))
  const deadline = Date.now() + budget
  const started = Date.now()
  for (;;) {
    const status = await statusOf(settings, taskId, runId)
    if (!status.ok) return status
    if (SETTLED_PHASES.includes(status.phase)) {
      return { ...status, waited: true, timedOut: false, elapsedMs: Date.now() - started }
    }
    if (Date.now() >= deadline) {
      return { ...status, waited: true, timedOut: true, elapsedMs: Date.now() - started }
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(1_000, Math.max(100, deadline - Date.now()))))
  }
}

function readLogPage(settings, spec, runId, offset, limit) {
  if (spec.mode === 'proxy') {
    return runLocal(installLocalLauncher(), stateRoot(), 'tail', [runId, String(offset), String(limit)], { timeoutMs: 40_000 })
  }
  const host = resolveHost(settings, spec.host)
  if (!host.ok) return Promise.resolve(refusal(host.code, host.message))
  const root = spec.remoteRoot
  if (typeof root !== 'string' || !root.startsWith('/')) {
    return resolveRemoteRoot(host.host).then((resolved) => resolved.ok
      ? runSsh(host.host, remoteCommand(resolved.root, 'tail', [runId, String(offset), String(limit)]), { timeoutMs: 40_000 })
      : refusal(resolved.code, resolved.message))
  }
  return runSsh(host.host, remoteCommand(root, 'tail', [runId, String(offset), String(limit)]), { timeoutMs: 40_000 })
}

function filterNoise(raw) {
  const kept = []
  let filtered = 0
  for (const line of raw.split('\n')) {
    if (/"thinking_tokens"|^\s*\[system\]/.test(line)) {
      filtered += 1
      continue
    }
    kept.push(line)
  }
  return { lines: kept, filteredLines: filtered }
}

/**
 * Log paging: tail returns the last N filtered lines, since returns the filtered
 * lines from a cursor, offset/limit returns one raw byte page. statsOnly returns
 * the counts without the text, and maxBytes caps the reply.
 */
export async function logOf(settings, taskId, options = {}) {
  const missing = requireState()
  if (missing !== null) return missing
  const card = isTaskId(taskId) ? findCard(taskId) : null
  const wanted = text(options.runId) ?? card?.lastRunId
  if (!isRunId(wanted)) return refusal('run-required', 'this card has no run yet')
  const spec = readSpec(wanted)
  if (spec === null) return refusal('run-unknown', `no local record for ${wanted}`)
  const filtered = options.filter === true || options.tail !== undefined || options.since !== undefined
  const maxBytes = Math.max(1, Math.min(Number(options.maxBytes) || LOG_MAX_LIMIT, LOG_MAX_LIMIT))
  let offset = Math.max(0, Number(options.offset) || 0)
  let limit = Math.max(1, Math.min(Number(options.limit) || LOG_MAX_LIMIT, LOG_MAX_LIMIT))
  if (filtered) {
    limit = LOG_SCAN_LIMIT
    offset = 0
  }
  const answer = await readLogPage(settings, spec, wanted, offset, limit)
  if (!answer.ok) return answer
  const bytes = answer.stdout
  const raw = bytes.toString('utf8')
  if (!filtered) {
    const clipped = raw.slice(0, maxBytes)
    return {
      ok: true, taskId: taskId ?? spec.taskId, runId: wanted, mode: 'raw',
      offset, nextOffset: offset + bytes.length, bytes: bytes.length, eof: bytes.length < limit,
      text: options.statsOnly === true ? '' : clipped,
      truncated: clipped.length < raw.length,
      stats: { bytes: bytes.length },
    }
  }
  const noise = filterNoise(raw)
  const since = Math.max(0, Number(options.since) || 0)
  const tail = options.tail === undefined ? undefined : Math.max(1, Math.min(Number(options.tail) || 40, 2000))
  const bodyLines = since > 0 ? noise.lines.slice(since, since + 2000) : noise.lines
  const selected = tail === undefined ? bodyLines : noise.lines.slice(-tail)
  const joined = selected.join('\n')
  const clipped = joined.slice(0, maxBytes)
  return {
    ok: true,
    taskId: taskId ?? spec.taskId,
    runId: wanted,
    mode: 'filtered',
    since,
    nextSince: since + bodyLines.length,
    lines: selected.length,
    filteredLines: noise.filteredLines,
    eof: bytes.length < limit,
    text: options.statsOnly === true ? '' : clipped,
    truncated: clipped.length < joined.length,
    stats: { bytes: bytes.length, filteredLines: noise.filteredLines, lines: selected.length },
  }
}

export async function cancelOf(settings, taskId, runId) {
  const missing = requireState()
  if (missing !== null) return missing
  const card = isTaskId(taskId) ? findCard(taskId) : null
  const wanted = text(runId) ?? card?.lastRunId
  if (!isRunId(wanted)) return refusal('run-required', 'this card has no run yet')
  const spec = readSpec(wanted)
  if (spec === null) return refusal('run-unknown', `no local record for ${wanted}`)
  const host = resolveHost(settings, spec.host)
  if (!host.ok) return refusal(host.code, host.message)
  let root = spec.remoteRoot
  if (spec.mode !== 'proxy' && (typeof root !== 'string' || !root.startsWith('/'))) {
    const resolved = await resolveRemoteRoot(host.host)
    if (!resolved.ok) return refusal(resolved.code, resolved.message)
    root = resolved.root
  }
  const answer = spec.mode === 'proxy'
    ? await runLocal(installLocalLauncher(), stateRoot(), 'cancel', [wanted], { timeoutMs: 45_000 })
    : await runSsh(host.host, remoteCommand(root, 'cancel', [wanted]), { timeoutMs: 45_000 })
  if (!answer.ok && answer.stdout.length === 0) return refusal(answer.code, answer.message)
  const pairs = parsePairs(answer.stdout.toString('utf8'))
  const previous = readState(wanted) ?? {}
  const state = { phase: pairs.status ?? 'cancelled', exitCode: pairs.exit ?? '143', cancelled: true, updatedAt: new Date().toISOString() }
  writeState(wanted, { ...previous, ...state })
  return { ok: true, taskId: taskId ?? spec.taskId, runId: wanted, host: spec.host, ...state }
}

export async function followUp(settings, taskId, instruction, kind = 'follow-up') {
  const missing = requireState()
  if (missing !== null) return missing
  if (!isTaskId(taskId)) return refusal('task-required', 'taskId is required')
  const card = findCard(taskId)
  if (card === null) return refusal('task-unknown', `no card ${taskId}`)
  const previousRun = card.lastRunId
  let session
  let summary = ''
  if (isRunId(previousRun)) {
    const log = await logOf(settings, taskId, { runId: previousRun, tail: 80, maxBytes: 65_536 })
    if (log.ok) {
      summary = String(log.text).slice(-4000)
      const match = /"(?:sessionId|session_id|thread_id)"\s*:\s*"([^"]{4,200})"/.exec(summary)
      session = match?.[1]
    }
  }
  const preamble = kind === 'rework'
    ? `The previous run got this wrong; do the work again.\nPrevious output:\n${summary}`
    : `Continue the earlier work on the same card.\nPrevious output:\n${summary}`
  const run = await runCard(settings, taskId, {
    resumeOf: previousRun,
    resumeSession: session,
    preamble: session === undefined ? preamble : undefined,
  })
  if (!run.ok) return run
  return { ...run, resumed: session !== undefined, kind }
}

export function cardPhase(card) {
  if (!isRunId(card?.lastRunId)) return 'idle'
  return readState(card.lastRunId)?.phase ?? 'unknown'
}

export function boardView() {
  return readCards().cards.map((card) => ({
    taskId: card.taskId,
    title: card.title,
    target: targetView(card),
    phase: cardPhase(card),
    lastRunId: card.lastRunId ?? '',
    executions: (card.executions ?? []).length,
  }))
}

export function promptOf(runId) {
  return readPrompt(runId)
}

export { templateFor }

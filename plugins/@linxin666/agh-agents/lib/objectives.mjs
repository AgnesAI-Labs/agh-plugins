import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const TAIL_LIMIT = 8 * 1024

function inside(root, candidate) {
  const relative = path.relative(root, candidate)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/** Resolve one objective directory inside the workspace root; an escape is refused, never clamped. */
export function resolveObjectiveDir(workspaceRoot, dir) {
  if (typeof workspaceRoot !== 'string' || workspaceRoot.trim() === '') {
    throw new Error('objective-outside-workspace: a debrief needs a workspace root (cwd or the squad workspace)')
  }
  const root = fs.realpathSync(workspaceRoot)
  const requested = typeof dir === 'string' && dir.trim() !== '' ? dir.trim() : '.'
  if (path.isAbsolute(requested)) throw new Error(`objective-outside-workspace: "${requested}" is absolute`)
  if (requested.split(/[\\/]+/).includes('..')) throw new Error(`objective-outside-workspace: "${requested}" contains a .. segment`)
  const resolvedPath = path.resolve(root, requested)
  if (!inside(root, resolvedPath)) throw new Error(`objective-outside-workspace: "${requested}" resolves outside ${root}`)
  let real
  try {
    real = fs.realpathSync(resolvedPath)
  } catch {
    throw new Error(`objective-dir-missing: "${requested}" does not exist under the workspace root`)
  }
  if (!inside(root, real)) throw new Error(`objective-outside-workspace: "${requested}" escapes ${root} through a symlink`)
  const stat = fs.statSync(real)
  if (!stat.isDirectory()) throw new Error(`objective-dir-missing: "${requested}" is not a directory`)
  return real
}

function tail(text) {
  const value = String(text ?? '')
  return value.length > TAIL_LIMIT ? value.slice(value.length - TAIL_LIMIT) : value
}

/** Run every objective for real and keep a bounded tail of each output. */
export function runObjectives({ objectives, workspaceRoot, timeoutMs = 120_000, signal }) {
  const results = []
  for (const objective of Array.isArray(objectives) ? objectives : []) {
    let dir
    try {
      dir = resolveObjectiveDir(workspaceRoot, objective.dir)
    } catch (error) {
      results.push({ command: objective.command, dir: objective.dir ?? '.', ok: false, exitCode: null, error: error.message, stdoutTail: '', stderrTail: '' })
      continue
    }
    const started = Date.now()
    const run = spawnSync(objective.command, {
      cwd: dir,
      shell: true,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
      ...(signal === undefined ? {} : { signal }),
      env: { ...process.env },
    })
    results.push({
      command: objective.command,
      dir: objective.dir ?? '.',
      ok: run.status === 0,
      exitCode: run.status,
      timedOut: run.error !== undefined && run.error.code === 'ETIMEDOUT',
      durationMs: Date.now() - started,
      stdoutTail: tail(run.stdout),
      stderrTail: tail(run.stderr),
      ...(run.error === undefined ? {} : { error: run.error.message }),
    })
  }
  return results
}

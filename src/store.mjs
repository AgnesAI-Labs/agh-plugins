/**
 * The local ledger and the card board. Both live under the state directory the
 * deployment hands to the plugin; the ledger never stores log bytes and never
 * stores a credential.
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

let ROOT = null

export function setStateRoot(root) {
  ROOT = typeof root === 'string' && root.trim() !== '' ? path.resolve(root.trim()) : null
}

export function stateRoot() {
  return ROOT
}

export function runsRoot() {
  return ROOT === null ? null : path.join(ROOT, 'runs')
}

export function boardRoot() {
  return ROOT === null ? null : path.join(ROOT, 'board')
}

const RUN_ID = /^r-[a-z0-9]{6,40}$/
const TASK_ID = /^t-[a-z0-9]{6,40}$/

export function newRunId(now = Date.now()) {
  return `r-${now.toString(36)}${randomBytes(3).toString('hex')}`.slice(0, 40)
}

export function newTaskId(now = Date.now()) {
  return `t-${now.toString(36)}${randomBytes(3).toString('hex')}`.slice(0, 40)
}

export function isRunId(value) {
  return typeof value === 'string' && RUN_ID.test(value)
}

export function isTaskId(value) {
  return typeof value === 'string' && TASK_ID.test(value)
}

export function runDir(runId) {
  return path.join(runsRoot(), runId)
}

function writeAtomic(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, text, { mode: 0o600 })
  fs.renameSync(tmp, filePath)
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

export function writeSpec(runId, spec) {
  const clean = {
    runId,
    taskId: spec.taskId ?? '',
    host: spec.host,
    remoteRoot: spec.remoteRoot ?? '',
    mode: spec.mode,
    agent: spec.agent,
    workspace: spec.workspace ?? null,
    cwd: spec.cwd ?? '',
    title: spec.title ?? '',
    promptBytes: Buffer.byteLength(spec.prompt ?? '', 'utf8'),
    resumeOf: spec.resumeOf ?? '',
    createdAt: spec.createdAt,
  }
  writeAtomic(path.join(runDir(runId), 'spec.json'), `${JSON.stringify(clean, null, 2)}\n`)
  return clean
}

export function writePrompt(runId, prompt) {
  fs.mkdirSync(runDir(runId), { recursive: true })
  fs.writeFileSync(path.join(runDir(runId), 'prompt.txt'), prompt, { mode: 0o600 })
}

export function readPrompt(runId) {
  try {
    return fs.readFileSync(path.join(runDir(runId), 'prompt.txt'), 'utf8')
  } catch {
    return ''
  }
}

export function readSpec(runId) {
  return readJson(path.join(runDir(runId), 'spec.json'))
}

export function writeState(runId, state) {
  writeAtomic(path.join(runDir(runId), 'state.json'), `${JSON.stringify(state, null, 2)}\n`)
  return state
}

export function readState(runId) {
  return readJson(path.join(runDir(runId), 'state.json'))
}

export function listRuns(limit = 20) {
  if (runsRoot() === null) return []
  let entries = []
  try {
    entries = fs.readdirSync(runsRoot(), { withFileTypes: true })
  } catch {
    return []
  }
  const rows = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !isRunId(entry.name)) continue
    const spec = readSpec(entry.name)
    const state = readState(entry.name)
    rows.push({
      runId: entry.name,
      taskId: spec?.taskId ?? '',
      host: spec?.host ?? '',
      agent: spec?.agent ?? '',
      phase: state?.phase ?? 'unknown',
      exitCode: state?.exitCode ?? '',
      updatedAt: state?.updatedAt ?? spec?.createdAt ?? '',
    })
  }
  rows.sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))
  return rows.slice(0, Math.max(1, Math.min(Number(limit) || 20, 200)))
}

function cardsFile() {
  return path.join(boardRoot(), 'cards.json')
}

export function readCards() {
  if (boardRoot() === null) return { cards: [] }
  const parsed = readJson(cardsFile())
  if (parsed === null || !Array.isArray(parsed.cards)) return { cards: [] }
  return { cards: parsed.cards.filter((card) => card && isTaskId(card.taskId)) }
}

export function writeCards(board) {
  writeAtomic(cardsFile(), `${JSON.stringify({ cards: board.cards.slice(0, 500) }, null, 2)}\n`)
  return board
}

export function findCard(taskId) {
  return readCards().cards.find((card) => card.taskId === taskId) ?? null
}

export function upsertCard(card) {
  const board = readCards()
  const index = board.cards.findIndex((existing) => existing.taskId === card.taskId)
  if (index >= 0) board.cards[index] = { ...board.cards[index], ...card }
  else board.cards.unshift(card)
  writeCards(board)
  return index >= 0 ? board.cards[index] : card
}

export function deleteCard(taskId) {
  const board = readCards()
  board.cards = board.cards.filter((card) => card.taskId !== taskId)
  writeCards(board)
  return true
}

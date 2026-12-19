import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

// Durable manager state, kept outside every skill file so a snapshot of the state file alone is
// enough to rebuild what the upstream web panel used to show: disabled skills, disabled sources,
// disabled categories, per-skill notes, categories and their membership, custom source folders,
// registered workspaces, skill repositories and install provenance.
//
// AGH community plugins have no web slot surface, so this file is the single source of truth for
// the non-file domain state that the upstream product kept in its host store.

export function aghHome() {
  const configured = typeof process.env.AGH_HOME === 'string' ? process.env.AGH_HOME.trim() : ''
  return configured ? resolve(configured) : join(homedir(), '.agh')
}

export function statePath() {
  return join(aghHome(), 'state', 'skills-manager.json')
}

const EMPTY = Object.freeze({
  disabled: {},
  disabledSources: {},
  disabledCategories: {},
  categories: {},
  notes: {},
  customSources: [],
  workspaces: [],
  repositories: [],
  provenance: {},
  entry: { location: 'settings', sidebar: false },
  installs: {},
})

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function normalize(parsed) {
  const state = clone(EMPTY)
  if (!parsed || typeof parsed !== 'object') return state
  for (const key of ['disabled', 'disabledSources', 'disabledCategories', 'categories', 'notes', 'provenance', 'installs']) {
    if (parsed[key] && typeof parsed[key] === 'object' && !Array.isArray(parsed[key])) state[key] = parsed[key]
  }
  for (const key of ['customSources', 'workspaces', 'repositories']) {
    if (Array.isArray(parsed[key])) state[key] = parsed[key]
  }
  if (parsed.entry && typeof parsed.entry === 'object') state.entry = { ...state.entry, ...parsed.entry }
  return state
}

export function readState() {
  const file = statePath()
  if (!existsSync(file)) return clone(EMPTY)
  try {
    return normalize(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return clone(EMPTY)
  }
}

export function writeState(next) {
  const file = statePath()
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  const payload = { version: 2, updatedAt: new Date().toISOString(), ...next }
  writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  renameSync(temp, file)
  return file
}

export function updateState(mutator) {
  const state = readState()
  const result = mutator(state)
  const file = writeState(state)
  return { state, result, file }
}

export function stateKey(scope, name) {
  return `${scope}:${name}`
}

export function isSkillEnabled(state, scope, name) {
  return state.disabled[stateKey(scope, name)] !== true
}

export function isSourceEnabled(state, rootPath) {
  return state.disabledSources[rootPath] !== true
}

export function isCategoryEnabled(state, category) {
  return state.disabledCategories[category] !== true
}

export function noteFor(state, scope, name) {
  return state.notes[stateKey(scope, name)] || ''
}

export function trashBase() {
  return join(aghHome(), 'trash', 'skills-manager')
}

export function backupsBase() {
  return join(aghHome(), 'backups', 'skills-manager')
}

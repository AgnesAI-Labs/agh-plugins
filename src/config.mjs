// Plugin settings: the configuration row the host passes to apply(), plus the
// repository overlay the configuration tool may store, plus credential
// resolution. The token value never leaves this module.

import { sanitizeProxySettings } from './github.mjs'

export const DEFAULT_INCLUSION_LABEL = 'dsh'
export const DEFAULT_MANAGED_LABEL_PREFIX = 'dsh:'
export const DEFAULT_PR_PHASE_LABEL = 'dsh:phase:pr'
export const DEFAULT_BASE_BRANCH = 'main'
export const DEFAULT_TOKEN_ENV = 'GITHUB_TOKEN'
export const DEFAULT_BASE_URL = 'https://api.github.com'
export const MAX_REPOSITORIES = 50
export const REPOSITORY_STORE_KEY = 'github.repositories'

const SEGMENT = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/

/** Accept HTTPS deep links, scp-style SSH remotes, and bare owner/repository text. */
export function parseRepositoryInput(input) {
  let text = typeof input === 'string' ? input.trim() : ''
  if (text === '') return undefined
  text = text.replace(/^git\+/, '')
  let path
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text) || text.startsWith('//')) {
    try {
      path = new URL(text.startsWith('//') ? 'https:' + text : text).pathname
    } catch {
      return undefined
    }
  } else {
    const scp = /^(?:[^/@\s]+@)?[^/:\s]+:(.+)$/.exec(text)
    path = scp === null ? text : scp[1]
  }
  path = path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '')
  const segments = path.split('/').filter((part) => part !== '')
  if (segments.length < 2) return undefined
  const owner = segments[0]
  const repository = segments[1]
  if (!SEGMENT.test(owner) || !SEGMENT.test(repository)) return undefined
  return { owner, repository }
}

function text(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

function normalizeStateLabels(raw, prefix) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    backlog: text(source.backlog, prefix + 'state:backlog'),
    todo: text(source.todo, prefix + 'state:todo'),
    running: text(source.running, prefix + 'state:running'),
    done: text(source.done, prefix + 'state:done'),
    failed: text(source.failed, prefix + 'state:failed'),
  }
}

/** Normalize one repository entry; an entry without owner and name is refused, never skipped. */
export function normalizeRepository(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('a repository entry must be an object with owner and repository')
  }
  const parsed = raw.repository !== undefined && raw.owner === undefined
    ? parseRepositoryInput(String(raw.repository))
    : undefined
  const owner = text(raw.owner, parsed?.owner ?? '')
  const repository = text(parsed?.repository ?? raw.repository, parsed?.repository ?? '')
  if (!SEGMENT.test(owner) || !SEGMENT.test(repository)) {
    throw new Error('repository entry "' + String(raw.owner ?? raw.repository ?? '') + '" must name both owner and repository')
  }
  const prefix = text(raw.managedLabelPrefix, DEFAULT_MANAGED_LABEL_PREFIX)
  const poll = Number(raw.pollingIntervalMs)
  return {
    owner,
    repository,
    inclusionLabel: typeof raw.inclusionLabel === 'string' ? raw.inclusionLabel.trim() : DEFAULT_INCLUSION_LABEL,
    assignee: typeof raw.assignee === 'string' ? raw.assignee.trim() : '',
    includeUnassigned: raw.includeUnassigned === true,
    managedLabelPrefix: prefix,
    stateLabels: normalizeStateLabels(raw.stateLabels, prefix),
    prPhaseLabel: text(raw.prPhaseLabel, DEFAULT_PR_PHASE_LABEL),
    pollingIntervalMs: Number.isFinite(poll) && poll >= 0 ? Math.trunc(poll) : 60_000,
    prCreationEnabled: raw.prCreationEnabled === true,
    draftPrPolicy: raw.draftPrPolicy === 'ready' ? 'ready' : 'draft',
    closeIssueOnMerge: raw.closeIssueOnMerge === true,
    baseBranch: text(raw.baseBranch, DEFAULT_BASE_BRANCH),
    analysisModel: typeof raw.analysisModel === 'string' ? raw.analysisModel.trim() : '',
  }
}

function entriesFrom(config) {
  if (!Array.isArray(config?.repositories)) return []
  const entries = []
  for (const raw of config.repositories) {
    if (typeof raw === 'string') {
      const parsed = parseRepositoryInput(raw)
      if (parsed === undefined) throw new Error('repository "' + raw + '" is not an owner/repository value')
      entries.push(normalizeRepository(parsed))
      continue
    }
    entries.push(normalizeRepository(raw))
  }
  return entries
}

function readStoredRepositories(ctx) {
  const store = ctx?.store
  if (typeof store?.get !== 'function') return []
  const raw = store.get(REPOSITORY_STORE_KEY)
  if (!Array.isArray(raw)) return []
  const entries = []
  for (const item of raw) {
    try {
      entries.push(normalizeRepository(item))
    } catch {
      // A damaged overlay entry must not block the plugin; it is reported by the config tool.
    }
  }
  return entries
}

function keyOf(entry) {
  return (entry.owner + '/' + entry.repository).toLowerCase()
}

/** Configured repositories win over overlay entries with the same owner/repository. */
export function repositoriesOf(ctx, config) {
  let configured = []
  let problem = null
  try {
    configured = entriesFrom(config)
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error)
  }
  const merged = new Map()
  for (const entry of readStoredRepositories(ctx)) merged.set(keyOf(entry), entry)
  for (const entry of configured) merged.set(keyOf(entry), entry)
  const list = [...merged.values()].slice(0, MAX_REPOSITORIES)
  return { list, problem, configuredCount: configured.length, overlayCount: readStoredRepositories(ctx).length }
}

export function writeStoredRepositories(ctx, entries) {
  const store = ctx?.store
  if (typeof store?.set !== 'function') {
    throw new Error('this host exposes no plugin store, so the repository list cannot be persisted; declare repositories in the plugin configuration row instead')
  }
  store.set(REPOSITORY_STORE_KEY, entries)
}

export function readStoredRepositoryEntries(ctx) {
  return readStoredRepositories(ctx)
}

export function credentialStatus(config) {
  const envName = text(config?.tokenEnv, DEFAULT_TOKEN_ENV)
  const primary = typeof process.env[envName] === 'string' ? process.env[envName].trim() : ''
  if (primary !== '') return { configured: true, source: 'environment variable ' + envName, envName, token: primary }
  const fallback = typeof process.env.GH_TOKEN === 'string' ? process.env.GH_TOKEN.trim() : ''
  if (fallback !== '') return { configured: true, source: 'environment variable GH_TOKEN', envName, token: fallback }
  return { configured: false, source: 'none', envName, token: undefined }
}

export function proxySettingsOf(config) {
  return sanitizeProxySettings({ mode: config?.proxyMode, url: config?.proxyUrl }) ?? { mode: 'auto', url: '' }
}

export function baseUrlOf(config) {
  const raw = text(config?.baseUrl, DEFAULT_BASE_URL)
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return DEFAULT_BASE_URL
    return url.toString().replace(/\/+$/, '')
  } catch {
    return DEFAULT_BASE_URL
  }
}

export function timeoutOf(config) {
  const raw = Number(config?.requestTimeoutMs)
  if (!Number.isFinite(raw) || raw <= 0) return 30_000
  return Math.min(Math.max(Math.trunc(raw), 1_000), 120_000)
}

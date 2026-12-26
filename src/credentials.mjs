import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** Environment override: a file or a directory holding the desktop app's auth files. */
export const AUTH_FILE_ENV = 'WORKBUDDY_AUTH_FILE'
/** The live sign-in the desktop app itself uses. */
export const LIVE_FILENAMES = ['workbuddy-desktop.info', 'workbuddy-desktop-ai.info']
const STATE_FILES = new Set(['accounts.json', 'settings.json', 'ignored.json', 'preferred.json'])

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * Platform defaults for the desktop app's credential directory.
 * Windows probes Local before Roaming; a redirected profile still resolves
 * through the environment variable.
 */
export function defaultAuthDirs(platform = process.platform, home = homedir(), env = process.env) {
  if (platform === 'darwin') {
    return [join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth')]
  }
  if (platform === 'win32') {
    const local = nonEmpty(env.LOCALAPPDATA) ?? join(home, 'AppData', 'Local')
    const roaming = nonEmpty(env.APPDATA) ?? join(home, 'AppData', 'Roaming')
    return [
      join(local, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
      join(roaming, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
    ]
  }
  if (platform === 'linux') {
    const config = nonEmpty(env.XDG_CONFIG_HOME) ?? join(home, '.config')
    return [join(config, 'CodeBuddyExtension', 'Data', 'Public', 'auth')]
  }
  return []
}

/** Every directory the pool should scan, in probe order. */
export function candidateAuthDirs(env = process.env) {
  const dirs = []
  const override = nonEmpty(env[AUTH_FILE_ENV])
  if (override !== undefined) {
    dirs.push(resolve(override.toLowerCase().endsWith('.info') ? join(override, '..') : override))
  }
  dirs.push(...defaultAuthDirs())
  const seen = new Set()
  return dirs.filter((dir) => (seen.has(dir) ? false : seen.add(dir)))
}

/** Normalize an expiry that may arrive in seconds or milliseconds. */
export function expiryToMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return value > 1e12 ? value : value * 1000
}

function textField(value) {
  if (typeof value === 'string') return { value: value, encrypted: false, unreadable: false }
  if (value && typeof value === 'object') {
    // The desktop app encrypts token/nickname fields into a `$wbEncrypted` envelope.
    // Without the app's at-rest key the field cannot be opened; that is not "signed out".
    return { value: '', encrypted: true, unreadable: true }
  }
  return { value: '', encrypted: false, unreadable: false }
}

function optionalString(value) {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Stable account id: the billing identity (uin) survives re-login. */
export function accountId(credential) {
  const stable = credential.uin ?? credential.uid ?? credential.nickname ?? 'unknown'
  return createHash('sha256').update(`workbuddy\0${stable}`).digest('hex').slice(0, 16)
}

/** Human label; same-nickname accounts are told apart by a uid prefix. */
export function accountLabel(credential) {
  const name = credential.nickname ?? 'WorkBuddy'
  const discriminator = (credential.uid ?? credential.uin ?? '').slice(0, 8)
  return discriminator === '' ? name : `${name}#${discriminator}`
}

/**
 * One credential file, or a reason it could not be used.
 * Never throws for a single bad file: one unreadable file must not empty the pool.
 */
export function parseCredential(text, sourcePath) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { error: 'malformed_json' }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { error: 'unexpected_document' }
  }
  const document = /** @type {Record<string, unknown>} */ (parsed)
  const auth =
    typeof document.auth === 'object' && document.auth !== null
      ? /** @type {Record<string, unknown>} */ (document.auth)
      : document
  const identity =
    typeof document.account === 'object' && document.account !== null
      ? /** @type {Record<string, unknown>} */ (document.account)
      : document

  const access = textField(auth.accessToken)
  if (access.unreadable) return { error: 'encrypted_credential' }
  if (access.value === '') return { error: 'no_access_token' }

  const refreshExpiresAtMs = expiryToMs(auth.refreshExpiresAt)
  if (refreshExpiresAtMs > 0 && refreshExpiresAtMs < Date.now()) return { error: 'refresh_expired' }

  const refresh = textField(auth.refreshToken)
  const nicknameField = textField(identity.nickname)

  const credential = {
    accessToken: access.value,
    refreshToken: refresh.value,
    expiresAtMs: expiryToMs(auth.expiresAt),
    refreshExpiresAtMs,
    lastRefreshAtMs: expiryToMs(auth.lastRefreshTime),
    domain: typeof auth.domain === 'string' ? auth.domain : '',
    sourcePath,
    ...(nicknameField.value !== '' ? { nickname: nicknameField.value } : {}),
    ...optionalString(identity.uin) !== undefined ? { uin: optionalString(identity.uin) } : {},
    ...optionalString(identity.uid) !== undefined ? { uid: optionalString(identity.uid) } : {},
    ...optionalString(identity.enterpriseId) !== undefined
      ? { enterpriseId: optionalString(identity.enterpriseId) }
      : {},
  }
  if (refresh.value === '' && refresh.unreadable) credential.refreshUnreadable = true
  credential.accountId = accountId(credential)
  credential.label = accountLabel(credential)
  return { credential }
}

/** Credential files in one directory, freshest name first, plus the ones skipped. */
export function scanDirectory(dir) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return { dir, present: false, files: [], skipped: [] }
  }
  const names = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.info') && !STATE_FILES.has(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
  const files = []
  const skipped = []
  for (const name of names) {
    const full = join(dir, name)
    let text
    try {
      text = readFileSync(full, 'utf8')
    } catch {
      skipped.push({ path: full, reason: 'unreadable_file' })
      continue
    }
    const result = parseCredential(text, full)
    if (result.error) skipped.push({ path: full, reason: result.error })
    else files.push({ path: full, live: LIVE_FILENAMES.includes(name), credential: result.credential })
  }
  return { dir, present: true, files, skipped }
}

/** Live sign-ins first; within a group the freshest refresh wins. */
export function sortDiscovered(files) {
  return [...files].sort((a, b) => {
    if (a.live !== b.live) return a.live ? -1 : 1
    return (b.credential.lastRefreshAtMs || 0) - (a.credential.lastRefreshAtMs || 0)
  })
}

/** Scan every candidate directory and return one flat, ordered list. */
export function discoverAccounts(env = process.env) {
  const dirs = candidateAuthDirs(env)
  const scans = dirs.map((dir) => scanDirectory(dir))
  const files = []
  const skipped = []
  const seen = new Set()
  for (const scan of scans) {
    for (const row of sortDiscovered(scan.files)) {
      const id = row.credential.accountId
      if (seen.has(id)) continue
      seen.add(id)
      files.push(row)
    }
    skipped.push(...scan.skipped)
  }
  return { dirs: scans, accounts: files, skipped }
}

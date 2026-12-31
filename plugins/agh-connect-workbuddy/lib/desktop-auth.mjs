/**
 * Desktop-login adoption, following `src/auth.ts` `defaultDesktopAuthDirs`.
 *
 * The signed-in WorkBuddy desktop client leaves a small JSON document with the
 * live access token in its own application-data directory:
 *   macOS    ~/.workbuddy/auth, ~/Library/Application Support/CodeBuddyExtension/Data/Public/auth
 *   Windows  %LOCALAPPDATA%|%APPDATA%/CodeBuddyExtension/Data/Public/auth
 *   Linux    $XDG_CONFIG_HOME|~/.config and $XDG_DATA_HOME|~/.local/share
 *            CodeBuddyExtension/Data/Public/auth
 *   file     workbuddy-desktop.info, workbuddy-desktop-ai.info, and timestamped backups
 *
 * Only the token is read; nothing is written back, the file is never copied, and
 * the token is never printed. A caller with no token in the environment or the
 * plugin store therefore still works on a machine where the desktop client is
 * signed in.
 */

import { readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function desktopAuthDirs() {
  const home = homedir()
  const dirs = []
  if (process.platform === 'darwin') {
    dirs.push(join(home, '.workbuddy', 'auth'))
    dirs.push(join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth'))
  } else if (process.platform === 'win32') {
    for (const root of [process.env.LOCALAPPDATA, process.env.APPDATA]) {
      if (typeof root === 'string' && root !== '') dirs.push(join(root, 'CodeBuddyExtension', 'Data', 'Public', 'auth'))
    }
  } else {
    const config = process.env.XDG_CONFIG_HOME || join(home, '.config')
    const data = process.env.XDG_DATA_HOME || join(home, '.local', 'share')
    dirs.push(join(config, 'CodeBuddyExtension', 'Data', 'Public', 'auth'))
    dirs.push(join(data, 'CodeBuddyExtension', 'Data', 'Public', 'auth'))
    dirs.push(join(home, '.workbuddy', 'auth'))
  }
  return dirs
}

/** Auth files in probe order, timestamped backups included. */
export function desktopAuthCandidates() {
  const names = ['workbuddy-desktop.info', 'workbuddy-desktop-ai.info']
  const out = []
  for (const dir of desktopAuthDirs()) {
    for (const name of names) out.push(join(dir, name))
    try {
      for (const name of readdirSync(dir)) {
        if (/^workbuddy-desktop(?:-ai)?\.[^/]+\.info$/u.test(name)) out.push(join(dir, name))
      }
    } catch {
      // directory absent on this machine
    }
  }
  return out
}

function tokenOf(value) {
  if (!value || typeof value !== 'object') return null
  for (const scope of [value, value.credential, value.auth, value.data, value.account]) {
    if (!scope || typeof scope !== 'object') continue
    for (const key of ['accessToken', 'access_token', 'token']) {
      if (typeof scope[key] === 'string' && scope[key] !== '') return scope[key]
    }
  }
  return null
}

function expiryOf(value) {
  if (!value || typeof value !== 'object') return null
  for (const scope of [value, value.credential, value.auth, value.data]) {
    if (!scope || typeof scope !== 'object') continue
    for (const key of ['expiresAt', 'expireAt', 'expires_at']) {
      const raw = scope[key]
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw < 1e12 ? raw * 1000 : raw
      if (typeof raw === 'string') {
        const parsed = Date.parse(raw)
        if (Number.isFinite(parsed)) return parsed
      }
    }
  }
  return null
}

/**
 * Adopt the desktop credential for a region when it is still valid.
 * Returns `{ token, file, expiresAt }` or null; never throws.
 */
export function adoptDesktopCredential(region, nowMs = Date.now()) {
  for (const candidate of desktopAuthCandidates()) {
    let parsed
    try {
      parsed = JSON.parse(readFileSync(candidate, 'utf8'))
    } catch {
      continue
    }
    const token = tokenOf(parsed)
    if (!token) continue
    const regionHint = typeof parsed.region === 'string' ? parsed.region.toLowerCase() : ''
    if (regionHint !== '' && regionHint !== region) continue
    const expiresAt = expiryOf(parsed)
    if (expiresAt !== null && expiresAt <= nowMs) continue
    return { token, file: candidate, expiresAt }
  }
  return null
}

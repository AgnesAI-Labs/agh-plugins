import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** AES-256-GCM secret store kept beside the host registry (0600 file, 0700 directory). */
export function secretsPath() {
  const override = process.env.AGH_SSH_SECRETS
  if (typeof override === 'string' && override.trim() !== '') return path.resolve(override.trim())
  const configHome = process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME !== ''
    ? process.env.XDG_CONFIG_HOME
    : path.join(os.homedir(), '.config')
  return path.join(configHome, 'agh-ssh', 'secrets.json')
}

function masterKeyPath() {
  return path.join(path.dirname(secretsPath()), 'master.key')
}

/**
 * Master key: an explicit base64 AGH_SSH_MASTER_KEY wins; otherwise a 32-byte key file is
 * created once with mode 0600. The key never leaves this process.
 */
function masterKey() {
  const fromEnv = process.env.AGH_SSH_MASTER_KEY
  if (typeof fromEnv === 'string' && fromEnv.length >= 32) {
    const bytes = Buffer.from(fromEnv, 'base64')
    if (bytes.length === 32) return bytes
    throw new Error('AGH_SSH_MASTER_KEY must be 32 bytes encoded as base64')
  }
  const file = masterKeyPath()
  try {
    const bytes = fs.readFileSync(file)
    if (bytes.length === 32) return bytes
    throw new Error(`master key file ${file} is not 32 bytes`)
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const bytes = randomBytes(32)
    fs.writeFileSync(file, bytes, { mode: 0o600 })
    return bytes
  }
}

function readAll() {
  try {
    const parsed = JSON.parse(fs.readFileSync(secretsPath(), 'utf8'))
    if (!parsed || typeof parsed !== 'object' || typeof parsed.entries !== 'object' || parsed.entries === null) return {}
    return parsed.entries
  } catch (error) {
    if (error && error.code === 'ENOENT') return {}
    throw new Error(`secret store ${secretsPath()} is unreadable: ${error?.message ?? error}`)
  }
}

function writeAll(entries) {
  const file = secretsPath()
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries }, null, 2) + '\n', { mode: 0o600 })
  fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, file)
}

function encrypt(plain) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', masterKey(), iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') }
}

function decrypt(record) {
  const decipher = createDecipheriv('aes-256-gcm', masterKey(), Buffer.from(record.iv, 'base64'))
  decipher.setAuthTag(Buffer.from(record.tag, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(record.data, 'base64')), decipher.final()]).toString('utf8')
}

export function setSecret(name, value) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(name)) throw new Error('secret name must match [A-Za-z0-9._-]{1,64}')
  if (typeof value !== 'string' || value === '') throw new Error('secret value is required')
  const entries = readAll()
  entries[name] = { ...encrypt(value), updatedAt: Date.now() }
  writeAll(entries)
  return name
}

export function getSecret(name) {
  const record = readAll()[name]
  if (!record) return undefined
  return decrypt(record)
}

export function deleteSecret(name) {
  const entries = readAll()
  if (!(name in entries)) return false
  delete entries[name]
  writeAll(entries)
  return true
}

export function listSecrets() {
  return Object.entries(readAll())
    .map(([name, record]) => ({ name, updatedAt: Number(record.updatedAt) || 0 }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

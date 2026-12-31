/**
 * Credential transfer (export/import), following `src/transfer.ts`.
 *
 * The bundle is a JSON document holding this package's own token files for one
 * or both regions. It is written with mode 0600 inside the package store, and
 * neither export nor import ever prints a token value: the reply lists account
 * ids and the bundle path only.
 */

import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function bundlePath(home, name = 'transfer') {
  return join(home, 'agh-connect-workbuddy', `${name}.json`)
}

function tokensDir(home) {
  return join(home, 'agh-connect-workbuddy', 'tokens')
}

export function exportTokens(home, regions) {
  const accounts = []
  const bundle = { version: 1, exportedAt: new Date().toISOString(), tokens: {} }
  for (const region of regions) {
    let names = []
    try {
      names = readdirSync(tokensDir(home)).filter((name) => name.startsWith(region) && name.endsWith('.json'))
    } catch {
      names = []
    }
    for (const name of names) {
      try {
        const parsed = JSON.parse(readFileSync(join(tokensDir(home), name), 'utf8'))
        if (typeof parsed.accessToken !== 'string' || parsed.accessToken === '') continue
        bundle.tokens[name] = { accessToken: parsed.accessToken, accountId: parsed.accountId ?? null }
        accounts.push(`${region}:${(parsed.accountId ?? name).slice(0, 8)}`)
      } catch {
        // skip unreadable entry
      }
    }
  }
  if (accounts.length === 0) return { ok: false, text: '没有可导出的本插件凭据。' }
  const path = bundlePath(home)
  const temporary = `${path}.tmp-${process.pid}`
  try {
    mkdirSync(join(home, 'agh-connect-workbuddy'), { recursive: true, mode: 0o700 })
    writeFileSync(temporary, `${JSON.stringify(bundle, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporary, path)
    chmodSync(path, 0o600)
  } catch (cause) {
    return { ok: false, text: `写入迁移包失败：${cause.message}` }
  }
  return { ok: true, path, accounts }
}

export function importTokens(home, sourcePath) {
  let bundle
  try {
    bundle = JSON.parse(readFileSync(sourcePath, 'utf8'))
  } catch (cause) {
    return { ok: false, text: `读取迁移包失败：${cause.message}` }
  }
  if (!bundle || bundle.version !== 1 || !bundle.tokens || typeof bundle.tokens !== 'object') {
    return { ok: false, text: '迁移包格式不对：需要 { version: 1, tokens: {...} }。' }
  }
  const written = []
  const dir = tokensDir(home)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  } catch (cause) {
    return { ok: false, text: `创建 token 目录失败：${cause.message}` }
  }
  for (const [name, entry] of Object.entries(bundle.tokens)) {
    if (!/^(cn|global)(\.[0-9a-f]{24})?\.json$/u.test(name)) continue
    if (!entry || typeof entry.accessToken !== 'string' || entry.accessToken === '') continue
    const path = join(dir, name)
    const temporary = `${path}.tmp-${process.pid}`
    try {
      writeFileSync(temporary, `${JSON.stringify({ accessToken: entry.accessToken, accountId: entry.accountId ?? null }, null, 2)}\n`, { mode: 0o600 })
      renameSync(temporary, path)
      chmodSync(path, 0o600)
      written.push(name)
    } catch {
      // skip write failure, report the successful ones
    }
  }
  return written.length > 0
    ? { ok: true, written }
    : { ok: false, text: '迁移包里没有可导入的凭据（文件名或字段不匹配）。' }
}

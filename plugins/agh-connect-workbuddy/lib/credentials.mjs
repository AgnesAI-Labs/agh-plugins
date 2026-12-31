// WorkBuddy 登录态发现。
//
// 上游插件把「凭据读取」做成了多平台、多目录、可加密的一整套逻辑
// （源仓库 src/auth.ts / src/at-rest.ts）。这里只保留 AGH 能负责的那半段：
// 按平台默认顺序找到登录态文件、解析出明文字段、把无法解密的字段如实报告成
// 限制，而不是猜一个 token 出来。
//
// 不写入任何文件，不向任何上游发送凭据。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 与上游一致的文件名（桌面端 5.13.0 之后的主位置是 <home>/.workbuddy/auth/）。 */
export const AUTH_FILENAMES = ['workbuddy-desktop.info', 'workbuddy-desktop-ai.info']

/** 插件自己写在 harness home 里的分区副本，只作最后回退（可读、非活文件）。 */
export const OWN_AUTH_FILENAMES = ['.workbuddy-auth.cn.json', '.workbuddy-auth.global.json', '.workbuddy-auth.json']

/** 一组候选目录：先看新版主目录，再看旧的 Application Support / XDG 副本。 */
export function defaultAuthDirs(platform = process.platform, home = os.homedir(), env = process.env) {
  const join = path.posix.join
  const nonEmpty = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined)
  if (platform === 'darwin') {
    return [
      join(home, '.workbuddy', 'auth'),
      join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
    ]
  }
  if (platform === 'win32') {
    const local = nonEmpty(env['LOCALAPPDATA']) ?? path.win32.join(home, 'AppData', 'Local')
    const roaming = nonEmpty(env['APPDATA']) ?? path.win32.join(home, 'AppData', 'Roaming')
    return [
      path.win32.join(home, '.workbuddy', 'auth'),
      path.win32.join(local, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
      path.win32.join(roaming, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
    ]
  }
  const config = nonEmpty(env['XDG_CONFIG_HOME']) ?? join(home, '.config')
  const data = nonEmpty(env['XDG_DATA_HOME']) ?? join(home, '.local', 'share')
  return [
    join(config, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
    join(data, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
  ]
}

/** 记录一次探测：每个平台目录 × 每个活文件名，再回退 harness home 的插件副本。 */
export function probeAuthDirs({ platform = process.platform, home = os.homedir(), env = process.env, override } = {}) {
  if (override) {
    const exists = fileExists(override)
    return { probed: [{ dir: path.dirname(override), file: override, exists }], file: exists ? override : null }
  }
  const probed = []
  for (const dir of defaultAuthDirs(platform, home, env)) {
    for (const name of AUTH_FILENAMES) {
      const file = path.join(dir, name)
      probed.push({ dir, file, exists: fileExists(file) })
    }
  }
  for (const name of OWN_AUTH_FILENAMES) {
    const file = path.resolve(home, name)
    probed.push({ dir: home, file, exists: fileExists(file) })
  }
  const hit = probed.find((item) => item.exists)
  return { probed, file: hit ? hit.file : null }
}

function fileExists(file) {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

/** 加密字段包装（Windows DPAPI / safeStorage 的 envelope），只识别，不解密。 */
export function isEncryptedField(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const keys = Object.keys(value).sort()
  return keys.length === 2 && keys[0] === '$wbEncrypted' && keys[1] === 'envelope'
    && value['$wbEncrypted'] === 1 && typeof value['envelope'] === 'string'
}

function expiryToMs(value) {
  if (typeof value !== 'number' || value <= 0) return 0
  return value > 1e12 ? value : value * 1000
}

/**
 * 解析登录态文档，返回 { credential } 或 { error }。
 *
 * 文档有两种形状：`{ auth: {...}, account: {...} }` 与扁平字段，两者上游都接受，
 * 这里保持同样的兼容。缺 accessToken 或字段被加密时返回具体原因，不回传半份凭据。
 */
export function parseAuthDocument(text, filePath = '') {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { error: { kind: 'unreadable', detail: '登录态文件不是合法 JSON（可能已损坏，请重新登录桌面端）' } }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { error: { kind: 'unreadable', detail: '登录态文件的顶层不是对象' } }
  }
  const document = parsed
  const hasNested = typeof document['auth'] === 'object' && document['auth'] !== null
  const auth = hasNested ? document['auth'] : document
  const identity = hasNested && typeof document['account'] === 'object' && document['account'] !== null
    ? document['account']
    : document

  const encrypted = ['accessToken', 'refreshToken'].some((key) => isEncryptedField(auth[key]))
  if (encrypted) {
    return {
      error: {
        kind: 'encrypted',
        detail: '登录态字段是桌面端加密信封（$wbEncrypted），本插件不解密。请在 WorkBuddy 桌面端保持登录，或用 WORKBUDDY_AUTH_FILE 指向一份明文登录态。',
      },
    }
  }
  const accessToken = typeof auth['accessToken'] === 'string' ? auth['accessToken'] : ''
  if (accessToken === '') {
    return { error: { kind: 'no_token', detail: '登录态文件里没有 accessToken，请先在桌面端完成登录' } }
  }
  const pick = (value) => (typeof value === 'string' && value !== '' ? value : undefined)
  return {
    credential: {
      accessToken,
      refreshToken: typeof auth['refreshToken'] === 'string' ? auth['refreshToken'] : '',
      expiresAtMs: expiryToMs(auth['expiresAt']),
      domain: pick(auth['domain']) ?? '',
      uid: pick(identity['uid']) ?? '',
      enterpriseId: pick(identity['enterpriseId']),
      nickname: pick(identity['nickname']) ?? pick(identity['displayName']),
      filePath,
    },
  }
}

/** 读一次登录态：指定文件优先，其次按平台目录顺序。 */
export function loadCredential({ authFile, platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  const override = authFile || (typeof env['WORKBUDDY_AUTH_FILE'] === 'string' && env['WORKBUDDY_AUTH_FILE'].trim() !== ''
    ? env['WORKBUDDY_AUTH_FILE'].trim()
    : undefined)
  const { probed, file } = probeAuthDirs({ platform, home, env, override })
  if (!file) {
    return { error: { kind: 'missing', detail: '没有找到 WorkBuddy 登录态文件', probed }, probed }
  }
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    return { error: { kind: 'unreadable', detail: `登录态文件读不出来：${error?.code ?? error?.message ?? String(error)}`, probed }, probed }
  }
  const parsed = parseAuthDocument(text, file)
  return { ...parsed, probed }
}

/** 区域：域名为国际版后缀时走国际版网关，其余按国内版处理。 */
export function regionOf(domain) {
  const lowered = String(domain ?? '').toLowerCase()
  return lowered === 'workbuddy.ai' || lowered.endsWith('.workbuddy.ai') ? 'global' : 'cn'
}

/** 只用于展示的脱敏账号标识；不输出 token、不输出完整 uid。 */
export function describeCredential(credential) {
  const region = regionOf(credential.domain)
  const tail = credential.uid.length > 4 ? credential.uid.slice(-4) : ''
  const name = credential.nickname ?? (credential.uid !== '' ? `uid…${tail}` : '未命名账号')
  return `${name} · ${region === 'global' ? '国际版' : '国内版'}${credential.domain ? ` · ${credential.domain}` : ''}`
}

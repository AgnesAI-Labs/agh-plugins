import { readFile, stat, writeFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readOilCredits, readOilImagePreference, readOilToken } from './oil-api.mjs'
import { resolveImageGenScript } from './image.mjs'

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const bundledManifestPath = path.join(pluginRoot, 'skills', 'oil-ui.manifest.json')
const VERSIONS_URL = 'https://ui.oiloil.org/api/store/versions'
const CHECK_INTERVAL_MS = 600_000
const FETCH_TIMEOUT_MS = 8_000

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}

async function exists(file) {
  try {
    await stat(file)
    return true
  } catch {
    return false
  }
}

function candidateRoots(cwd) {
  const roots = []
  if (process.env.AGH_HOME) roots.push(process.env.AGH_HOME)
  roots.push(path.join(homedir(), '.agh'))
  if (cwd) {
    roots.push(path.join(cwd, '.agh'))
    roots.push(cwd)
  }
  return [...new Set(roots)]
}

async function findFilesystemSkill(cwd, name) {
  for (const root of candidateRoots(cwd)) {
    for (const dir of [path.join(root, 'skills', name), path.join(root, name)]) {
      if (await exists(path.join(dir, 'SKILL.md'))) return dir
    }
  }
  return null
}

function semverTuple(v) {
  return String(v ?? '')
    .trim()
    .replace(/^v/, '')
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0)
}

function isNewerVersion(latest, current) {
  const [la, lb, lc] = semverTuple(latest)
  const [ca, cb, cc] = semverTuple(current)
  if (la !== ca) return la > ca
  if (lb !== cb) return lb > cb
  return lc > cc
}

function stateRootDir() {
  return process.env.XDG_STATE_HOME?.trim() || path.join(homedir(), '.local', 'state')
}

const updateCache = new Map()

/** 真实调用公开 versions API（带磁盘缓存与退避），与上游 checkSkillUpdate 的契约一致。 */
async function checkSkillUpdate(name, currentVersion, performUpdate) {
  if (process.env.OIL_NO_UPDATE_CHECK === '1' && !performUpdate) {
    return { latestVersion: null, updateAvailable: false, lastError: null, updateNotice: null }
  }
  const cachePath = path.join(stateRootDir(), 'oil', `${name}-update.json`)
  let cache = updateCache.get(cachePath)
  if (!cache) {
    const raw = (await readJson(cachePath)) ?? {}
    cache = {
      attemptedAt: Number(raw.attemptedAt ?? raw.checkedAt ?? 0) || 0,
      latest: typeof raw.latest === 'string' ? raw.latest : null,
      lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
      failures: Math.max(0, Number(raw.failures) || 0),
    }
    updateCache.set(cachePath, cache)
  }
  const nowMs = Date.now()
  const interval = cache.failures
    ? Math.min(CHECK_INTERVAL_MS, 30_000 * 2 ** Math.min(cache.failures - 1, 5))
    : CHECK_INTERVAL_MS
  if (performUpdate || nowMs - cache.attemptedAt * 1000 >= interval) {
    const next = { ...cache, attemptedAt: Math.floor(nowMs / 1000), failures: cache.failures + 1 }
    try {
      const res = await fetch(VERSIONS_URL, {
        headers: { 'User-Agent': 'agh-oil-ui-update-check/1.0' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (res.ok) {
        const payload = await res.json()
        const entry = payload?.skills?.[name]
        const version =
          typeof entry?.latest === 'string' && entry.latest.trim()
            ? entry.latest
            : typeof entry?.version === 'string' && entry.version.trim()
              ? entry.version
              : undefined
        if (version) {
          next.latest = version.trim()
          next.lastError = null
          next.failures = 0
        } else {
          next.lastError = `versions 响应缺少 ${name} 的最新版本`
        }
      } else {
        next.lastError = `HTTP ${res.status}`
      }
    } catch (error) {
      next.lastError = error instanceof Error ? error.message.replace(/\s+/g, ' ').trim().slice(0, 160) : String(error)
    }
    updateCache.set(cachePath, next)
    cache = next
    await mkdir(path.dirname(cachePath), { recursive: true, mode: 0o700 }).catch(() => {})
    await writeFile(cachePath, JSON.stringify(next), { encoding: 'utf8', mode: 0o600 }).catch(() => {})
  }
  const latest = cache.latest && isNewerVersion(currentVersion, cache.latest) ? currentVersion : cache.latest
  const updateAvailable = Boolean(latest && isNewerVersion(latest, currentVersion))
  const updateNotice = updateAvailable
    ? `[${name}] 有新版本：${currentVersion} → ${latest}。内置 Skill 随插件更新；filesystem 安装版用 oil-cli 更新，不要改写插件安装目录。`
    : null
  return { latestVersion: latest, updateAvailable, lastError: cache.lastError, updateNotice }
}

/** 校验宿主实际胜出的 Skill 定义是否与其原始安装文件一致。 */
async function matchesNativeSkill(visible) {
  if (!visible || visible.invocation?.modelInvocable === false) return false
  if (visible.resourceBase?.kind !== 'directory' || (visible.name !== 'oil-ui' && visible.name !== 'oil-ui-pro')) {
    return false
  }
  try {
    const raw = await readFile(path.join(visible.resourceBase.path, 'SKILL.md'), 'utf8')
    if (typeof visible.content !== 'string') return false
    const body = raw.replace(/^---[\s\S]*?---(?:\r?\n|$)/, '')
    return visible.content.trim() === body.trim()
  } catch {
    return false
  }
}

export async function skillStatus({ cwd = process.cwd(), update = false, visible = null } = {}) {
  const bundled = (await readJson(bundledManifestPath)) ?? {}
  const bundledVersion = typeof bundled.version === 'string' ? bundled.version : 'unknown'
  const proDir = await findFilesystemSkill(cwd, 'oil-ui-pro')
  const liteDir = await findFilesystemSkill(cwd, 'oil-ui')
  const script = await resolveImageGenScript({ cwd })
  const preference = await readOilImagePreference()
  const token = await readOilToken()

  // 宿主状态优先：只有宿主实际胜出的定义才算生效，不伪造 ready。
  const matched = await matchesNativeSkill(visible)
  const effectiveName = visible?.name ?? (proDir ? 'oil-ui-pro' : 'oil-ui')
  const edition = effectiveName === 'oil-ui-pro' ? 'pro' : 'lite'
  const activeVersion = String(visible?.metadata?.version ?? bundledVersion)
  const skillLoadState = matched
    ? 'ready'
    : !visible || visible.invocation?.modelInvocable === false
      ? 'unavailable'
      : 'overridden'
  const skillLoadWarning = matched
    ? null
    : !visible
      ? '当前作用域未能加载 Oil UI Skill。'
      : visible.invocation?.modelInvocable === false
        ? `当前 Skill 由 ${visible.provider} 发布，但已禁止模型调用。`
        : `当前 Skill 由 ${visible.provider} 发布，其正文、资源目录、版本或入口路径与实际安装不一致。`

  const updateInfo = await checkSkillUpdate(effectiveName, activeVersion, Boolean(update && matched))

  let oilBalance = null
  let oilBalanceError = null
  let oilLoggedIn = Boolean(token)
  if (token) {
    try {
      oilBalance = await readOilCredits(token)
    } catch (error) {
      if (error && typeof error.status === 'number' && error.status === 401) oilLoggedIn = false
      oilBalanceError = '无法查询 oiloil 余额'
    }
  }
  const imageSource =
    script && oilLoggedIn && preference === 'oiloil' ? 'oiloil' : script ? 'image-gen' : oilLoggedIn ? 'oiloil' : 'none'

  return {
    ok: true,
    host: 'agh',
    skillReady: matched,
    nativeSkillReady: matched,
    skillLoadState,
    skillLoadWarning,
    effective: visible
      ? { name: visible.name, version: activeVersion, path: visible.path ?? null, provider: visible.provider ?? null }
      : null,
    edition,
    activeSkillName: effectiveName,
    activeVersion,
    latestVersion: updateInfo.latestVersion,
    updateAvailable: updateInfo.updateAvailable,
    updateNotice: updateInfo.updateNotice,
    updateCheckError: updateInfo.lastError,
    bundledSkillVersion: bundledVersion,
    bundledSkillSource: typeof bundled.source?.repository === 'string' ? bundled.source.repository : null,
    bundledSkillCommit: typeof bundled.source?.commit === 'string' ? bundled.source.commit : null,
    proInstalled: Boolean(proDir),
    proSourcePath: proDir,
    filesystemLitePath: liteDir,
    imageGenAvailable: Boolean(script),
    imageGenScriptPath: script,
    imagePreference: preference,
    imageSource,
    oilLoggedIn,
    oilBalance,
    oilBalanceError,
    notes: [
      proDir ? 'Pro 原文由 filesystem Provider 发布，本插件只读取生效定义。' : '未检测到本地 Pro 安装。',
      script ? null : '未检测到本机 image-gen 脚本；可使用 oiloil 生图或改用其他方式。',
      '内置 Skill 是插件资产，更新插件才会更新；不要改写插件安装目录。',
    ].filter(Boolean),
  }
}

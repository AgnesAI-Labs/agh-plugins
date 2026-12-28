// AGH 社区插件：把本机登录的 Trae 接入 AGH。
//
// 上游是一个宿主 bundle 插件：它把本机登录的 Trae 注册成宿主的模型供应商
// （trae / trae-enterprise / trae-global），再配一张设置卡片、一个侧边栏
// 整页、输入框积分读数与模型选择器徽标。转换到 AGH 后：
//   - providers：三个供应商注册为 AGH model adapter，直连 Trae 网关的
//     OpenAI 风格 SSE 通道，并按上游协议带上 x-app-version-code
//     （4.19.26 起企业租户池与 CN 消费池同为 20261124，SG 仍为 20260716；
//     4.20.0 起 CN 消费池主对话改走加密的 create_agent_task / agent-v3 通道）；
//   - tools：trae_accounts / trae_usage / trae_checkin / trae_draw_image /
//     trae_connect_status，覆盖本机凭据发现、积分与订阅读数、签到与生图；
//   - services / projections / slots + client/agnes.client.json：把用量读数
//     与签到入口交给浏览器页，客户端不接触 Token；
//   - 每日自动签到默认关闭，显式开启后错峰执行，按本地日期重置。
// 上游网关域名、请求路径、请求体字段与 Authorization 头保持原样；
// 所有失败都以 { content: [{ type: 'text', text }], isError: true } 返回可读的
// 修复步骤，绝不抛出未捕获异常。

import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const here = path.dirname(fileURLToPath(import.meta.url))
const SKILL_BODY = readFileSync(path.join(here, 'SKILL.md'), 'utf8')

/** 已验证的区域网关（上游 src/region.ts 的 REGION_GATEWAYS）。 */
const REGION_GATEWAYS = {
  cn: { chat: 'https://trae-api-cn.mchost.guru', pay: 'https://api.trae.cn', origin: 'https://www.trae.cn' },
  ai: { chat: 'https://coresg-normal.trae.ai', pay: 'https://growsg-normal.trae.ai', origin: 'https://www.trae.ai' },
}

/**
 * 企业（租户）聊天网关：与 `cn` 同一份凭据、同一套模型名册，但请求打到这里
 * 才计费到租户池（上游 src/region.ts TRAE_ENTERPRISE_HOST）。线上实测还要求
 * 每次请求带 `session_id`，且被拒时返回 HTTP 200 + 首帧 `event:error`。
 */
const TRAE_ENTERPRISE_HOST = 'https://console.enterprise.trae.cn'

/** 当前唯一可用的聊天通道（上游 src/solo.ts）。raw_chat 通道上游仍禁用。 */
const TRAE_SOLO_CHAT_PATH = '/api/agent/v3/llm_utils_chat'
// 4.20.0：CN 消费池的主对话从 llm_utils_chat 移到 create_agent_task，
// 请求体按 x-request-pin 派生密钥做 AES-256-GCM 加密（上游 src/agent-v3.ts）。
const TRAE_AGENT_V3_CREATE_PATH = '/api/agent/v3/create_agent_task'
const TRAE_AGENT_V3_DEFAULT_BASE_KEY_HEX = '6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955'
const TRAE_AGENT_V3_FALLBACK_VERSION = '3.4.38'
const TRAE_SOLO_MODELS_PATH = '/api/ide/v1/get_detail_param'

/**
 * 聊天 function 的优先级（上游 src/model-order.ts TRAE_CHANNEL_PRIORITY）。
 * 名册按 function 分片，同一 config 由**第一个**列出它的 function 拥有：
 * chat_v3 必须排在最后，只在空档补位；solo_agent_remote 必须在内（Doubao-Seed-Code
 * 等模型只由它提供）。
 */
const TRAE_DIRECTORY_FUNCTIONS = {
  cn: ['solo_work_remote', 'solo_work_lite', 'solo_agent_remote', 'chat_v3', 'solo_coder'],
  ai: ['solo_work_remote', 'solo_work_lite', 'solo_agent_remote', 'chat_v3'],
}
/** 默认聊天 function（上游 TRAE_SOLO_FUNCTION，不是 solo_work_remote）。 */
const TRAE_DEFAULT_FUNCTION = 'solo_work_lite'
const TRAE_ROSTER_TTL_DEFAULT_MINUTES = 30

/** 文生图端点与常量（上游 src/image-gen-trae.ts）。 */
const TRAE_TOOL_TEXT_TO_IMAGE_PATH = '/api/ide/v1/tool_text_to_image'
const TRAE_RESOURCE_URL_PATH = '/api/ide/v1/get_resource_url'
const TRAE_IMAGE_MODEL = 'seedream_5'
const TRAE_IMAGE_DIR = 'trae-images'
const TRAE_IMAGE_TIMEOUT_MS = 180_000
const TRAE_IMAGE_SIZE_PRESETS = ['2k', '3k', '4k', 'square', 'square_hd', 'landscape', 'portrait']
const TRAE_IMAGE_MIN_PIXELS = 3_686_400
const TRAE_IMAGE_MAX_PIXELS = 16_777_216

const DEFAULT_TIMEOUT_MS = 30_000
const USER_AGENT = 'Mozilla/5.0'
const PLUGIN_VERSION = '4.20.0'

/**
 * Trae 网关按 `x-app-version-code` / `x-ide-version-code` 返回不同模型名册
 * （上游 src/protocol.ts）。4.20.0 起 CN 消费池主对话改走 agent-v3 的 create_agent_task。4.19.26 起企业租户池与 CN 消费池都用实测的
 * `20261124`；只有尚无实测的 SG 国际版保留 `20260716`。
 */
const TRAE_VERSION_CODE_CN = '20261124'
const TRAE_VERSION_CODE_SG = '20260716'

function versionCodeOf(panel) {
  return panel.region === 'ai' ? TRAE_VERSION_CODE_SG : TRAE_VERSION_CODE_CN
}

const APP_NAMES = {
  cn: { darwin: ['Trae CN'], win32: ['Trae CN', 'trae-cn'], linux: ['trae-cn', 'Trae CN', 'trae', 'Trae'] },
  sg: { darwin: ['Trae'], win32: ['Trae'], linux: ['trae', 'Trae'] },
  solo: { darwin: ['TRAE SOLO CN'], win32: ['TRAE SOLO CN', 'trae-solo-cn'], linux: ['trae-solo-cn', 'TRAE SOLO CN'] },
  'solo-sg': { darwin: ['TRAE SOLO'], win32: ['TRAE SOLO'], linux: ['trae-solo', 'TRAE SOLO'] },
}

const CLI_HOMES = [
  { dir: '.trae-cn', edition: 'cn' },
  { dir: '.trae', edition: 'sg' },
]

/** 宿主下发的插件配置（与 TRAE_* 环境变量同名），如 apply(ctx, config) 的第二参数。 */
const pluginConfig = Object.create(null)

/**
 * 桌面版 storage.json 里的登录密文键（上游 src/decrypt.ts TRAE_AUTH_STORAGE_KEY）。
 * 值由桌面应用自己加密：`[6 字节头][32 字节随机量][AES-128-CBC 密文]`，
 * 密钥与 IV 来自 `sha512(sha512(random) || salt)`，明文是 `sha512(body) || body`。
 * 两套 salt 都是上游已公开的静态字节，所以本插件能像上游一样自动发现
 * 桌面版登录，而不是要求用户再手工喂 Token。
 */
const TRAE_AUTH_STORAGE_KEY = 'iCubeAuthInfo://icube.cloudide'
const TRAE_STORAGE_SALT_A = Uint8Array.from([82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251, 124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203, 84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78, 8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37])
const TRAE_STORAGE_SALT_B = Uint8Array.from([31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95, 96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239, 160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97, 23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125])
const TRAE_STORAGE_SALT_C = Uint8Array.from([191, 192, 216, 250, 122, 246, 220, 97, 31, 254, 98, 27, 8, 72, 71, 176, 135, 99, 96, 18, 127, 101, 203, 104, 211, 102, 191, 125, 37, 72, 150, 156, 51, 229, 121, 35, 17, 153, 141, 177, 110, 131, 150, 128, 172, 255, 254, 6, 18, 140, 55, 62, 236, 249, 135, 64, 135, 12, 117, 4, 89, 149, 168, 209])
const TRAE_STORAGE_SALT_D = Uint8Array.from([246, 204, 26, 232, 232, 70, 129, 109, 223, 146, 169, 242, 23, 241, 105, 145, 50, 196, 165, 42, 254, 120, 3, 54, 244, 207, 209, 85, 53, 6, 138, 106, 175, 148, 31, 204, 186, 186, 165, 182, 87, 142, 49, 10, 39, 110, 26, 154, 86, 56, 173, 125, 18, 64, 198, 225, 99, 99, 83, 82, 191, 134, 76, 170])

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function stringSchema() {
  return { [Kind]: 'String', type: 'string' }
}

function boolSchema() {
  return { [Kind]: 'Boolean', type: 'boolean' }
}

function objectSchema(properties, required = []) {
  return {
    [Kind]: 'Object',
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  }
}

function ok(text) {
  return { content: [{ type: 'text', text }] }
}

function fail(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function asNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return undefined
}

/** 上游把秒与毫秒两种时间戳都发过；这里统一到毫秒，0 视为未提供。 */
function epochToMs(value) {
  const n = asNumber(value)
  if (n === undefined || n <= 0) return 0
  return n < 1e12 ? n * 1000 : n
}

function readJsonFile(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// 配置与凭据发现
// ---------------------------------------------------------------------------

function readPluginConfig(ctx, config) {
  const sources = [config]
  if (ctx !== null && typeof ctx === 'object') {
    try {
      sources.push(ctx.config)
    } catch {
      // 宿主未暴露 config 时按未配置处理。
    }
  }
  for (const source of sources) {
    if (source === null || typeof source !== 'object') continue
    for (const [key, value] of Object.entries(source)) {
      if (typeof value === 'string' && value.trim() !== '') pluginConfig[key] = value.trim()
      // 上游的设置项是布尔与数字（autoCheckin、refreshIntervalMinutes、
      // imageOptIn…），只拷字符串会让 `autoCheckin: true` 永远读不到。
      else if (typeof value === 'boolean' || typeof value === 'number') pluginConfig[key] = value
    }
  }
}

function configValue(key) {
  const fromEnv = nonEmpty(process.env[key])
  if (fromEnv !== undefined) return fromEnv
  return nonEmpty(pluginConfig[key])
}

/**
 * 读一个布尔开关：环境变量优先（`true`/`1`/`yes`/`on`），其次宿主下发的
 * configSchema 值（可能是布尔也可能是字符串）；两者都没给时返回 undefined，
 * 由调用方套用上游的默认值（而不是把未配置当成 false）。
 */
function configBool(key) {
  const raw = process.env[key] ?? pluginConfig[key]
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'string') {
    const value = raw.trim().toLowerCase()
    if (value === 'true' || value === '1' || value === 'yes' || value === 'on') return true
    if (value === 'false' || value === '0' || value === 'no' || value === 'off') return false
  }
  return undefined
}

/** 刷新间隔（分钟）：configSchema refreshIntervalMinutes，默认 30，下限 1。 */
function refreshIntervalMinutes() {
  const configured = asNumber(configValue('refreshIntervalMinutes'))
  if (configured === undefined || !Number.isFinite(configured) || configured < 1) return TRAE_ROSTER_TTL_DEFAULT_MINUTES
  return configured
}

/**
 * 文生图是**显式 opt-in**（上游 drawImageEnabled，默认关闭：每张约 8.8 积分）。
 * false/未配置时连工具都不注册，模型拿不到可调用的入口，因此不可能误花积分。
 */
function imageOptInEnabled() {
  return configBool('imageOptIn') === true
}

function xorBytes(a, b) {
  return Buffer.from(a.map((value, index) => value ^ (b[index] ?? 0)))
}

function storageEncryptionType(header) {
  if (header.equals(Buffer.from([0x74, 0x63, 0x05, 0x10, 0x00, 0x00]))) return 'aes'
  if (header.equals(Buffer.from([18, 57, 32, 32, 2, 3]))) return 'aes-private'
  throw new Error('不认识的 Trae 凭据密文头')
}

/**
 * 解开桌面版 `storage.json` 里的 `iCubeAuthInfo://icube.cloudide`
 * （上游 src/decrypt.ts decryptTraeStorageValue，逐字节同构）。
 * 只做本地解密：用到的 salt 是上游已公开的静态常量，不涉及逆向或绕过登录。
 */
function decryptTraeStorageValue(encoded) {
  const buffer = Buffer.from(String(encoded).trim(), 'base64')
  if (buffer.length <= 102) throw new Error('Trae 凭据密文太短')
  const type = storageEncryptionType(buffer.subarray(0, 6))
  const random = buffer.subarray(6, 38)
  const encrypted = buffer.subarray(38)
  const salt = type === 'aes-private'
    ? xorBytes(TRAE_STORAGE_SALT_C, TRAE_STORAGE_SALT_D)
    : xorBytes(TRAE_STORAGE_SALT_A, TRAE_STORAGE_SALT_B)
  const first = createHash('sha512').update(random).digest()
  const derived = createHash('sha512').update(Buffer.concat([first, salt])).digest()
  const decipher = createDecipheriv('aes-128-cbc', derived.subarray(0, 16), derived.subarray(16, 32))
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()])
  if (decrypted.length < 64) throw new Error('Trae 凭据明文太短')
  const expected = decrypted.subarray(0, 64)
  const plaintext = decrypted.subarray(64)
  if (!expected.equals(createHash('sha512').update(plaintext).digest())) throw new Error('Trae 凭据完整性校验失败')
  return plaintext.toString('utf8')
}

/** 解析一份桌面版凭据值：已经是明文 JSON 的直接读，否则先解密。 */
function parseTraeAuthPayload(value) {
  const trimmed = String(value ?? '').trim()
  if (trimmed === '') return undefined
  const plaintext = trimmed.startsWith('{') ? trimmed : decryptTraeStorageValue(trimmed)
  const parsed = JSON.parse(plaintext)
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
}

/** 桌面版读不到设备号时，允许用 TRAE_DEVICE_ID 显式覆盖。 */
function deviceIdOf(account) {
  return nonEmpty(account?.deviceId) ?? configValue('TRAE_DEVICE_ID')
}

/** 平台默认的 Trae 用户数据根目录。 */
function appRoots(platform, home, env) {
  if (platform === 'darwin') return [path.join(home, 'Library', 'Application Support')]
  if (platform === 'win32') {
    return [env.APPDATA, path.join(home, 'AppData', 'Roaming')].filter(
      (value, index, all) => typeof value === 'string' && value !== '' && all.indexOf(value) === index,
    )
  }
  if (platform === 'linux') return [nonEmpty(env.XDG_CONFIG_HOME) ?? path.join(home, '.config')]
  return []
}

/**
 * 上游 `userRegion` 声明的区域。CLI 的 JWT 没有该声明，只能按安装版本兜底；
 * 美国区（US）识别但不接入，避免把 US 凭据当新加坡区发出去。
 */
function regionOfUserRegion(value) {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    for (const key of ['region', '_aiRegion']) {
      const region = regionOfUserRegion(value[key])
      if (region !== undefined) return region
    }
    return undefined
  }
  const raw = nonEmpty(value)?.toLowerCase()
  if (raw === undefined) return undefined
  if (raw === 'cn') return 'cn'
  if (raw === 'sg' || raw === 'ai' || raw === 'intl') return 'ai'
  if (raw === 'us') return 'us'
  return undefined
}

function regionOfEdition(edition) {
  return edition === 'sg' || edition === 'solo-sg' ? 'ai' : 'cn'
}

/** 解出 JWT 的 payload（只读声明，不校验签名）。 */
function jwtClaims(token) {
  const parts = token.split('.')
  if (parts.length < 2) return {}
  try {
    const raw = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    const parsed = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null ? parsed : {}
  } catch {
    return {}
  }
}

/** 从 storage.json 里取出本机设备 id（x-device-id）与 machineId。 */
function identityOfStorage(storage) {
  if (typeof storage !== 'object' || storage === null) return {}
  const deviceEntries = []
  for (const key of Object.keys(storage)) {
    if (!key.startsWith('iCubeAuthInfo://icube-dc:')) continue
    deviceEntries.push({ key, deviceId: key.slice('iCubeAuthInfo://icube-dc:'.length) })
  }
  const deviceId =
    nonEmpty(storage['telemetry.devDeviceId']) ?? (deviceEntries.length === 1 ? deviceEntries[0].deviceId : undefined)
  const machineId = nonEmpty(storage['telemetry.machineId'])
  return {
    ...deviceId === undefined ? {} : { deviceId },
    ...machineId === undefined ? {} : { machineId },
  }
}

/**
 * 本机所有可读的 Trae 登录。
 *
 * 四种来源：显式环境变量、插件自身的 `.trae-auth*.json`（明文，上游
 * TRAE_AUTH_FILENAME）、CLI 写入的裸 JWT，以及**桌面版 storage.json**（上游
 * 同样的静态 salt 方案解密 `iCubeAuthInfo://icube.cloudide`，因此默认安装路径
 * 上的登录会被自动发现，无需用户再手工提供 Token）。
 */
function discoverAccounts(options = {}) {
  const platform = options.platform ?? process.platform
  const home = options.home ?? os.homedir()
  const env = options.env ?? process.env
  const accounts = []
  const notes = []
  const seen = new Set()

  const push = (record) => {
    const token = nonEmpty(record.accessToken)
    if (token === undefined) return
    const region = record.region ?? 'cn'
    const key = `${region}:${token.slice(-12)}`
    if (seen.has(key)) return
    seen.add(key)
    accounts.push({
      id: accounts.length + 1,
      edition: record.edition ?? region,
      region,
      source: record.source,
      path: record.path,
      accessToken: token,
      refreshToken: record.refreshToken,
      userId: record.userId ?? '',
      accountName: record.accountName,
      expiresAtMs: record.expiresAtMs ?? 0,
      deviceId: record.deviceId,
    })
  }

  const envToken = configValue('TRAE_ACCESS_TOKEN')
  if (envToken !== undefined) {
    const declared = regionOfUserRegion(configValue('TRAE_REGION'))
    push({
      accessToken: envToken,
      region: declared === 'us' ? 'us' : declared ?? 'cn',
      edition: 'env',
      source: 'env',
      path: 'TRAE_ACCESS_TOKEN',
    })
  }

  // 插件自身的明文凭据文件，以及测试/多账号场景下的 TRAE_HOME。
  const authDirs = [nonEmpty(configValue('TRAE_HOME')) ?? home, home]
  for (const dir of authDirs) {
    let entries = []
    try {
      entries = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of entries) {
      if (!/^\.trae-auth.*\.json$/.test(name)) continue
      const file = path.join(dir, name)
      const raw = readJsonFile(file)
      if (raw === undefined) continue
      const records = Array.isArray(raw) ? raw : Array.isArray(raw?.accounts) ? raw.accounts : [raw]
      for (const record of records) {
        if (typeof record !== 'object' || record === null) continue
        const declared = regionOfUserRegion(record.userRegion)
        const edition = name.includes('solo') ? 'solo' : 'cn'
        push({
          accessToken: record.token ?? record.accessToken,
          refreshToken: record.refreshToken,
          userId: record.userId,
          accountName: record.account?.username,
          expiresAtMs: epochToMs(record.expiredAt ?? record.expiresAt),
          region: declared ?? regionOfEdition(edition),
          edition,
          source: 'auth-file',
          path: file,
        })
      }
    }
  }

  // CLI 写入的裸 JWT。
  for (const cli of CLI_HOMES) {
    const file = path.join(home, cli.dir, 'trae-jwt-token')
    let token
    try {
      token = readFileSync(file, 'utf8').trim()
    } catch {
      continue
    }
    if (token === '') continue
    const claims = jwtClaims(token)
    const declared = regionOfUserRegion(claims.userRegion ?? claims.region)
    push({
      accessToken: token,
      region: declared ?? regionOfEdition(cli.edition),
      edition: cli.edition,
      source: 'cli',
      path: file,
      userId: typeof claims.user_id === 'string' ? claims.user_id : undefined,
      expiresAtMs: epochToMs(claims.exp),
    })
  }

  // 桌面版：解开 storage.json 里的 iCubeAuthInfo 密文（上游 decrypt.ts），
  // 解不开时如实记录原因，并把可读的设备标识留给签到用。
  const deviceIds = new Map()
  for (const edition of Object.keys(APP_NAMES)) {
    for (const root of appRoots(platform, home, env)) {
      for (const appName of APP_NAMES[edition][platform] ?? []) {
        const file = path.join(root, appName, 'User', 'globalStorage', 'storage.json')
        if (!existsSync(file)) continue
        const storage = readJsonFile(file)
        const identity = identityOfStorage(storage)
        if (identity.deviceId !== undefined) deviceIds.set(edition, identity.deviceId)
        const sealed = typeof storage === 'object' && storage !== null ? storage[TRAE_AUTH_STORAGE_KEY] : undefined
        if (typeof sealed !== 'string' || sealed.trim() === '') {
          notes.push({ edition, path: file, state: 'no-auth-value', deviceId: identity.deviceId })
          continue
        }
        let payload
        try {
          payload = parseTraeAuthPayload(sealed)
        } catch (error) {
          notes.push({ edition, path: file, state: 'undecryptable', reason: error?.message ?? String(error), deviceId: identity.deviceId })
          continue
        }
        const token = nonEmpty(payload?.['token']) ?? nonEmpty(payload?.['accessToken'])
        if (token === undefined) {
          notes.push({ edition, path: file, state: 'no-token', deviceId: identity.deviceId })
          continue
        }
        const declared = regionOfUserRegion(payload?.['userRegion'])
        const account = payload?.['account'] !== null && typeof payload?.['account'] === 'object' ? payload['account'] : undefined
        push({
          accessToken: token,
          refreshToken: nonEmpty(payload?.['refreshToken']),
          userId: nonEmpty(payload?.['userId']),
          accountName: nonEmpty(account?.['username']),
          expiresAtMs: epochToMs(payload?.['expiredAt'] ?? payload?.['expiresAt']),
          region: declared ?? regionOfEdition(edition),
          edition,
          source: 'desktop',
          path: file,
          deviceId: identity.deviceId,
        })
        notes.push({ edition, path: file, state: 'decrypted', deviceId: identity.deviceId })
      }
    }
  }
  for (const account of accounts) {
    if (account.deviceId !== undefined) continue
    const direct = deviceIds.get(account.edition)
    if (direct !== undefined) account.deviceId = direct
  }
  return { accounts, notes }
}

function chooseAccount(accounts, selector) {
  if (accounts.length === 0) return undefined
  if (selector === undefined) {
    // 默认取账号池里的第一个：刚出池（401/4011）的账号排到后面。
    return accounts.find((account) => !accountCooling(account)) ?? accounts[0]
  }
  const index = Number(selector)
  if (Number.isInteger(index) && index >= 1 && index <= accounts.length) return accounts[index - 1]
  const byId = accounts.find((account) => account.userId === selector || account.path === selector)
  return byId
}

function describeAccounts(result) {
  const lines = []
  if (result.accounts.length === 0) {
    lines.push('没有找到可读的 Trae 登录凭据。')
    lines.push('可以：1) 在 Trae 桌面版登录后重跑（默认安装路径会自动读取）；2) 用 Trae CLI 登录（写入 ~/.trae-cn/trae-jwt-token）；3) 设置 TRAE_ACCESS_TOKEN 环境变量（可加 TRAE_REGION=cn|sg）。')
  } else {
    lines.push(`找到 ${result.accounts.length} 个可读的 Trae 登录：`)
    for (const account of result.accounts) {
      const expires = account.expiresAtMs > 0 ? new Date(account.expiresAtMs).toISOString() : '未知'
      const region = account.region === 'us' ? 'us（暂不支持）' : account.region === 'ai' ? '国际版' : '国内版'
      lines.push(
        `  #${account.id} ${region} · 来源 ${account.source} · 区域 ${account.region}` +
          `${account.userId ? ` · userId ${account.userId}` : ''} · Token 到期 ${expires}` +
          `${account.deviceId ? ` · x-device-id ${account.deviceId.slice(0, 12)}…` : ' · 无 x-device-id'}`,
      )
    }
  }
  if (result.notes.length > 0) {
    lines.push('')
    lines.push('桌面版安装（storage.json）：')
    for (const note of result.notes) {
      const state = note.state === 'decrypted'
        ? '已自动解出登录'
        : note.state === 'no-auth-value'
          ? '该安装未写入登录值'
          : note.state === 'no-token'
            ? '凭据里没有 Token 字段'
            : `解密失败（${note.reason ?? '未知原因'}）`
      lines.push(`  ${note.edition} · ${note.path} · ${state}${note.deviceId ? ' · 设备标识可读' : ''}`)
    }
    lines.push('桌面版登录值用 Trae 自己的静态 salt 方案在本地解密（与上游同一算法），不会发送到除 Trae 网关以外的任何地方。')
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// 上游请求
// ---------------------------------------------------------------------------

function authHeaders(account) {
  const gateway = REGION_GATEWAYS[account.region]
  return {
    'Authorization': `Cloud-IDE-JWT ${account.accessToken}`,
    'Content-Type': 'application/json',
    'User-Agent': USER_AGENT,
    'Origin': gateway.origin,
    'Referer': `${gateway.origin}/`,
  }
}

async function postJson(account, apiPath, body, extraHeaders = {}) {
  const gateway = REGION_GATEWAYS[account.region]
  const url = `${gateway.pay}${apiPath}`
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...authHeaders(account), ...extraHeaders },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  })
  const text = await response.text()
  if (!response.ok) {
    const error = new Error(`Trae 接口 ${apiPath} 返回 HTTP ${response.status}：${text.slice(0, 300)}`)
    error.httpStatus = response.status
    throw error
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`Trae 接口 ${apiPath} 返回了非 JSON 内容：${text.slice(0, 200)}`)
  }
}

// ---------------------------------------------------------------------------
// 文生图（上游 src/image-tool.ts 的 trae_draw_image）
// ---------------------------------------------------------------------------

/** 尺寸合法性：预设名，或 宽x高 且总像素落在 Ark 的区间内。 */
function isTraeImageSize(value) {
  if (TRAE_IMAGE_SIZE_PRESETS.includes(value)) return true
  const match = /^([0-9]{3,5})x([0-9]{3,5})$/.exec(value)
  if (match === null) return false
  const pixels = Number(match[1]) * Number(match[2])
  return pixels >= TRAE_IMAGE_MIN_PIXELS && pixels <= TRAE_IMAGE_MAX_PIXELS
}

function chatBaseOf(account) {
  return REGION_GATEWAYS[account.region]?.chat
}

/** 文生图网关的请求头：同一份凭据，但打的是 chat 网关而不是 pay 网关。 */
function chatHeaders(account) {
  const gateway = REGION_GATEWAYS[account.region]
  return {
    'Authorization': `Cloud-IDE-JWT ${account.accessToken}`,
    'Content-Type': 'application/json',
    'User-Agent': USER_AGENT,
    'Origin': gateway.origin,
    'Referer': `${gateway.origin}/`,
  }
}

async function postChatJson(account, apiPath, body, timeoutMs) {
  const response = await fetch(`${chatBaseOf(account)}${apiPath}`, {
    method: 'POST',
    headers: chatHeaders(account),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  if (!response.ok) {
    const error = new Error(`Trae 接口 ${apiPath} 返回 HTTP ${response.status}：${text.slice(0, 300)}`)
    error.httpStatus = response.status
    throw error
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`Trae 接口 ${apiPath} 返回了非 JSON 内容：${text.slice(0, 200)}`)
  }
}

/** 应答里图片 key 的字段池（实测就是 uri，其余是 Rust 端结构体字段）。 */
const TRAE_IMAGE_URL_FIELDS = ['uri', 'tos_uri', 'display_url', 'url']

function findImageKey(node, depth = 0) {
  if (depth > 3 || node === null || typeof node !== 'object') return undefined
  const record = node
  for (const field of TRAE_IMAGE_URL_FIELDS) {
    const value = record[field]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  for (const value of Object.values(record)) {
    const found = findImageKey(value, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

function imageExtensionOf(mimeType) {
  if (mimeType.includes('png')) return 'png'
  if (mimeType.includes('webp')) return 'webp'
  if (mimeType.includes('gif')) return 'gif'
  return 'jpg'
}

function unreachableHint(account, error) {
  const status = error?.httpStatus
  if (status === 401 || status === 403) {
    return `Trae 拒绝了这个凭据（HTTP ${status}）。Token 可能已过期：在 Trae 里重新登录，或用 TRAE_ACCESS_TOKEN 提供新 Token。（区域：${account.region}）`
  }
  const cause = error?.cause?.code ?? error?.cause?.message ?? error?.message ?? String(error)
  return `无法访问 Trae ${account.region} 网关（${REGION_GATEWAYS[account.region].pay}）：${cause}。请检查本机网络与代理后重试。`
}

function parseUsageSnapshot(payload) {
  const summaryRaw = payload['usage_summary'] ?? {}
  const trial = payload['trial_status'] ?? {}
  const packs = []
  for (const raw of Array.isArray(payload['user_entitlement_pack_list']) ? payload['user_entitlement_pack_list'] : []) {
    if (typeof raw !== 'object' || raw === null) continue
    const base = raw['entitlement_base_info'] ?? {}
    const quota = base['quota'] ?? {}
    const usage = raw['usage'] ?? {}
    const packageQuota = base['product_extra']?.package_extra?.quota ?? {}
    packs.push({
      displayDesc: typeof raw['display_desc'] === 'string' ? raw['display_desc'] : '',
      entitlementId: typeof base['entitlement_id'] === 'string' ? base['entitlement_id'] : '',
      endTimeMs: epochToMs(base['end_time']),
      creditsLimit: asNumber(packageQuota['credits_limit']) ?? asNumber(quota['credits_limit']),
      consumedCredits: asNumber(usage['credits_amount']),
    })
  }
  return {
    isCreditsBilling: payload['is_credits_billing'] === true,
    isDollarUsageBilling: payload['is_dollar_usage_billing'] === true,
    isPayFreshman: payload['is_pay_freshman'] === true,
    inTrial: trial['is_in_trial'] === true,
    trialEndTimeMs: epochToMs(trial['trial_end_time']),
    summary: {
      totalAmount: asNumber(summaryRaw['total_amount']) ?? 0,
      consumedAmount: asNumber(summaryRaw['consumed_amount']) ?? 0,
      consumptionRatio: asNumber(summaryRaw['consumption_ratio']) ?? 0,
    },
    packs: packs.sort((a, b) => a.endTimeMs - b.endTimeMs),
  }
}

function parsePayStatus(payload) {
  const trial = typeof payload['trial_status'] === 'object' && payload['trial_status'] !== null ? payload['trial_status'] : {}
  return {
    hasPackage: payload['has_package'] === true,
    inTrial: trial['is_in_trial'] === true,
    trialEndTimeMs: epochToMs(trial['trial_end_time']),
    isDollarUsageBilling: payload['is_dollar_usage_billing'] === true,
    payIdentityStr: nonEmpty(payload['user_pay_identity_str']),
  }
}

function describeUsage(account, data) {
  const lines = [`Trae ${account.region === 'ai' ? '国际版' : '国内版'}账号 #${account.id}${account.userId ? `（${account.userId}）` : ''}`]
  if (account.region === 'ai') {
    lines.push(`订阅：${data.hasPackage ? '已订阅套餐' : '无套餐'}`)
    lines.push(`试用：${data.inTrial ? `试用中，结束于 ${new Date(data.trialEndTimeMs).toISOString()}` : '不在试用'}`)
    if (data.payIdentityStr !== undefined) lines.push(`套餐标识：${data.payIdentityStr}`)
    return lines.join('\n')
  }
  lines.push(`总额度：${data.summary.totalAmount} · 已消耗：${data.summary.consumedAmount} · 消耗比例：${data.summary.consumptionRatio}`)
  if (data.inTrial) lines.push(`试用中，结束于 ${new Date(data.trialEndTimeMs).toISOString()}`)
  if (data.packs.length === 0) {
    lines.push('没有逐包明细。')
  } else {
    lines.push('积分包（按到期时间从近到远）：')
    for (const pack of data.packs) {
      const end = pack.endTimeMs > 0 ? new Date(pack.endTimeMs).toISOString() : '无到期时间'
      const left = pack.creditsLimit !== undefined && pack.consumedCredits !== undefined ? pack.creditsLimit - pack.consumedCredits : undefined
      lines.push(`  ${pack.displayDesc || pack.entitlementId || '(未命名包)'} · 到期 ${end}` + (left === undefined ? '' : ` · 剩余 ${left}`))
    }
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// 模型供应商面：trae / trae-enterprise / trae-global
// ---------------------------------------------------------------------------

/** 上游 TRAE_PANELS 对应的三个模型供应商。 */
const TRAE_PROVIDERS = [
  { provider: 'trae-enterprise', displayName: 'Trae Enterprise（租户）', region: 'cn', enterprise: true, configKey: 'enterpriseEnabled' },
  { provider: 'trae', displayName: 'Trae（国内版）', region: 'cn', enterprise: false, configKey: 'cnEnabled' },
  { provider: 'trae-global', displayName: 'Trae Global（国际版）', region: 'ai', enterprise: false, configKey: 'aiEnabled' },
]

/**
 * 一个面板（供应商）当前是否启用（上游 src/index.ts regionEnabled 的同构规则）：
 *   - opt-out 语义：只有显式 `false` 才算关闭；
 *   - 企业租户面板是唯一例外：默认关闭（消费级账号用不了那个池，不该给它一个
 *     首次调用就失败的路由），需要显式打开；
 *   - 单一真相源是 `runtimeSettings.regions`（由 configSchema 的 cnEnabled /
 *     aiEnabled / enterpriseEnabled 在 apply 时播种，之后由设置卡片页切换），
 *     所以关掉的供应商会真的从模型选择器里撤下，而不是只翻显示状态。
 */
function panelEnabled(panel) {
  if (panel.enterprise === true) return runtimeSettings.regions.enterprise === true
  return panel.region === 'ai' ? runtimeSettings.regions.ai !== false : runtimeSettings.regions.cn !== false
}

/** 把 configSchema / 环境变量里的开关播种到运行期设置（运行后以卡片为准）。 */
function applyConfiguredToggles() {
  const cn = configBool('cnEnabled')
  if (cn !== undefined) runtimeSettings.regions.cn = cn
  const ai = configBool('aiEnabled')
  if (ai !== undefined) runtimeSettings.regions.ai = ai
  // 上游：企业面板默认关闭，只有显式 true 才开。
  const enterprise = configBool('enterpriseEnabled')
  runtimeSettings.regions.enterprise = enterprise === true
  const autoCheckin = configBool('autoCheckin')
  if (autoCheckin !== undefined) runtimeSettings.autoCheckin = autoCheckin
  const composerPoints = configBool('composerPoints')
  if (composerPoints !== undefined) runtimeSettings.composerPoints = composerPoints
}

/** 插件向宿主声明自己能提供的能力面，供 trae_connect_status 如实回报。 */
const surfaceReport = []

/**
 * 一个 Trae 模型适配器声明。
 *
 * 上游用 `@earendil-works/pi-ai` 的 openAI-completions 适配器打 Trae 网关；
 * AGH 的等价契约是 `defineModelAdapter({ id, version, wireApi, capabilities, create })`，
 * 实例必须提供 routes()、models(route)、stream(route, request, options) 与
 * dispose()（见 AGH SDK 的 model-adapter 合同与 examples/community/dag-loop-adapter）。
 * 这里直连 Trae 唯一的活动聊天通道：`POST {chat}/api/agent/v3/llm_utils_chat`
 * （企业租户池的主机为 https://console.enterprise.trae.cn），
 * `Authorization: Cloud-IDE-JWT <accessToken>`，按带事件名的 SSE 增量产出。
 * 模型名册来自 `POST /api/ide/v1/get_detail_param`，名册里的 function 在调用时回放。
 * 适配器声明能力：文本流式对话与本地工具调用循环；图片输入暂不宣称。
 */
function traeModelAdapter(panel) {
  return {
    id: panel.provider,
    version: PLUGIN_VERSION,
    wireApi: 'trae-openai-chat',
    capabilities: { imageInput: false, tools: true, streaming: true },
    create(config) {
      const lifetime = new AbortController()
      const routes = structuredClone((config?.routes ?? []).filter((route) => route.api === panel.provider))
      return {
        id: panel.provider,
        routes: () => {
          // 关闭的供应商不再对外提供路由：模型选择器里真的看不到它
          // （上游关掉面板 = 供应商从选择器里撤下，而不是只翻显示状态）。
          if (!panelEnabled(panel)) return []
          const roster = rosterOf(panel)
          const declared = routes.map(({ keyless: _keyless, ...decl }) => structuredClone(decl))
          if (roster.length === 0) return declared
          const models = roster.map((row) => ({
            id: row.id,
            name: row.name,
            ...row.contextWindow === undefined ? {} : { contextWindow: row.contextWindow },
            ...row.maxTokens === undefined ? {} : { maxTokens: row.maxTokens },
            input: ['text'],
          }))
          return declared.length === 0
            ? [{ route: panel.provider, api: panel.provider, models }]
            : declared.map((decl) => ({ ...decl, models }))
        },
        models: (name) => {
          if (!panelEnabled(panel)) return []
          const roster = rosterOf(panel)
          if (roster.length > 0) {
            return roster.map((row) => ({
              id: row.id,
              name: row.name,
              ...row.contextWindow === undefined ? {} : { contextWindow: row.contextWindow },
              ...row.maxTokens === undefined ? {} : { maxTokens: row.maxTokens },
              input: ['text'],
            }))
          }
          return structuredClone(routes.find((route) => route.route === name)?.models ?? [])
        },
        async *stream(routeName, request, options) {
          const signal = options?.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal
          signal.throwIfAborted()
          if (!panelEnabled(panel)) {
            throw new Error(`${panel.displayName} 已在插件设置里关闭（${panel.configKey}）：打开后才会接受请求。`)
          }
          const roster = rosterOf(panel)
          const known = roster.some((row) => row.id === request.model)
          if (!known && !routes.some((route) => route.route === routeName && route.models.some((model) => model.id === request.model))) {
            throw new Error(`Trae 没有公开该模型：${String(request.model)}（名册未命中，且宿主未声明该路由/模型）`)
          }
          const pool = poolFor(panel)
          if (pool.length === 0) {
            throw new Error(`没有可用的 Trae ${panel.displayName} 登录凭据：请先在本机 Trae 桌面版登录（插件会自动读取），或设置 TRAE_ACCESS_TOKEN。`)
          }
          const entry = roster.find((row) => row.id === request.model)
          yield* streamWithPool(pool, panel, request, entry, signal)
        },
        dispose() {
          lifetime.abort()
        },
      }
    },
  }
}

/**
 * 区域账号池（上游 src/account-pool.ts / account-pool-run.ts 的最小同构）：
 *   - 刚因账号级失败（401/403、4011、1001）出池的账号进 10 分钟冷却，排在后面；
 *   - 全池都在冷却时仍然允许尝试（上游：rate-limited 只是「暂时出池」，
 *     把它当成永久不可用等于把好账号扔了）；
 *   - 顺序按账号序号稳定，同一轮内不会反复打同一个失效凭据。
 * 多账号用户因此获得了上游的「自动选择 + 账号级失败重试」。
 */
const accountCooldowns = new Map()
const ACCOUNT_COOLDOWN_MS = 10 * 60_000

function accountKey(account) {
  return `${account.region}:${String(account.userId || account.accessToken).slice(-24)}`
}

function accountCooling(account) {
  const until = accountCooldowns.get(accountKey(account))
  return until !== undefined && until > Date.now()
}

function markAccountFailure(account, error) {
  accountCooldowns.set(accountKey(account), Date.now() + ACCOUNT_COOLDOWN_MS)
  if (error !== undefined) lastPoolFailure = { at: Date.now(), account: account.id, reason: error.message }
}

/** 最近一次出池原因，只给 trae_connect_status 诊断用（不含 Token）。 */
let lastPoolFailure = null
function poolFor(panel) {
  const { accounts } = discoverAccounts()
  const own = accounts.filter((account) => account.region === panel.region && account.region !== 'us')
  const ready = own.filter((account) => !accountCooling(account))
  return ready.length > 0 ? ready : own
}

/** 注册时惰性取凭据：设置里换了账号，下一次请求就用新凭据。 */
function pickRegionAccount(panel) {
  return poolFor(panel)[0]
}

/** 聊天网关：企业租户池走自己的主机，其余走区域网关。 */
function chatBaseFor(panel, account) {
  if (panel.enterprise === true) return TRAE_ENTERPRISE_HOST
  return REGION_GATEWAYS[account.region].chat
}

/** 聊天请求头：带上上游的版本标头（名册与计费都按它区分）。 */
function soloHeaders(account, panel) {
  const gateway = REGION_GATEWAYS[account.region]
  const code = versionCodeOf({ region: panel.region })
  return {
    'Authorization': `Cloud-IDE-JWT ${account.accessToken}`,
    'Content-Type': 'application/json',
    'User-Agent': USER_AGENT,
    'Origin': gateway.origin,
    'Referer': `${gateway.origin}/`,
    'x-app-version-code': code,
    'x-ide-version-code': code,
    'x-ide-version-type': 'stable',
  }
}

/**
 * 区域静态 fallback 名册（上游 src/catalog.ts FALLBACK_TRAE_MODELS / _AI）。
 * 每一行都带正整数 contextWindow：宿主拒绝没有上下文长度的模型，
 * 一行坏数据就会把整个供应商弄成不可用；而这里恰好是「拿不到实时名册」时
 * 真正被用到的那一份。
 */
const TRAE_FALLBACK_MODELS_CN = [
  { id: 'DeepSeek-V4-Flash-Official', name: 'DeepSeek-V4-Flash', contextWindow: 200_000 },
  { id: 'DeepSeek-V4-Pro-Official', name: 'DeepSeek-V4-Pro', contextWindow: 200_000 },
  { id: 'glm-5.2', name: 'GLM-5.2', contextWindow: 200_000 },
  { id: 'kimi-k2.6', name: 'Kimi-K2.6', contextWindow: 200_000 },
]
const TRAE_FALLBACK_MODELS_AI = [
  { id: 'gemini-3.1-pro', name: 'Gemini-3.1-Pro-Preview', contextWindow: 200_000 },
  { id: 'gemini-3-flash-solo', name: 'Gemini-3-Flash-Preview', contextWindow: 200_000 },
  { id: 'minimax-m3', name: 'MiniMax-M3', contextWindow: 200_000 },
  { id: 'minimax-m2.7', name: 'MiniMax-M2.7', contextWindow: 200_000 },
  { id: 'kimi-k2.5', name: 'Kimi-K2.5', contextWindow: 200_000 },
  { id: 'gpt-5.4', name: 'GPT-5.4', contextWindow: 272_000 },
  { id: 'gpt-5.2', name: 'GPT-5.2', contextWindow: 272_000 },
]

function fallbackRoster(panel) {
  return (panel.region === 'ai' ? TRAE_FALLBACK_MODELS_AI : TRAE_FALLBACK_MODELS_CN).map((row) => ({ ...row }))
}

/** 名册持久化位置：AGH_HOME/trae，或 ~/.agh-connect-trae（可用 TRAE_STATE_DIR 覆盖）。 */
function catalogStateFile() {
  const explicit = nonEmpty(configValue('TRAE_STATE_DIR'))
  const agHome = nonEmpty(process.env.AGH_HOME)
  const base = explicit ?? (agHome !== undefined ? path.join(agHome, 'trae') : path.join(os.homedir(), '.agh-connect-trae'))
  return path.join(base, 'last-catalog.json')
}

/** 最后一份成功抓到的名册（上游 lastCatalog）：重启、离线、未登录时也有模型可选。 */
function persistedRoster(provider) {
  const document = readJsonFile(catalogStateFile())
  const entry = document !== undefined && typeof document === 'object' ? document[provider] : undefined
  if (entry === null || typeof entry !== 'object' || !Array.isArray(entry.rows)) return []
  return entry.rows.filter((row) => row !== null && typeof row === 'object' && typeof row.id === 'string' && row.id !== '')
}

function persistRoster(provider, rows) {
  try {
    const file = catalogStateFile()
    const document = readJsonFile(file)
    const next = document !== undefined && typeof document === 'object' && !Array.isArray(document) ? { ...document } : {}
    next[provider] = { at: Date.now(), rows }
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`)
  } catch {
    // 写不进去（只读盘点、权限）不影响本次运行，下一进程会退回静态名册。
  }
}

/** 名册缓存（按 provider），TTL 内复用，避免每次 models() 都打网关。 */
const rosterCache = new Map()

function rosterTtlMs() {
  return refreshIntervalMinutes() * 60_000
}

/**
 * 该供应商当前的名册：内存（未过期）→ 持久化的上一份 → 过期的内存 → 区域静态名册。
 * 四层保证 models() 永不返回空列表（上游 persisted lastCatalog + FALLBACK_TRAE_MODELS）。
 */
function rosterOf(panel) {
  const cached = rosterCache.get(panel.provider)
  if (cached !== undefined && Array.isArray(cached.rows) && Date.now() - cached.at < rosterTtlMs() && cached.rows.length > 0) {
    return cached.rows
  }
  const persisted = persistedRoster(panel.provider)
  if (persisted.length > 0) return persisted
  if (cached !== undefined && Array.isArray(cached.rows) && cached.rows.length > 0) return cached.rows
  return fallbackRoster(panel)
}

/** 名册是否来自实时抓取（false 表示正在用持久化/静态名单），供工具如实回报。 */
function rosterIsLive(panel) {
  const cached = rosterCache.get(panel.provider)
  return cached !== undefined && Array.isArray(cached.rows) && cached.rows.length > 0 && Date.now() - cached.at < rosterTtlMs()
}

/**
 * 拉取该账号可用模型名册（上游 src/solo.ts fetchModels）：对每个 function 各发一次
 * get_detail_param，按 config_name 取并集，第一个列出它的 function 拥有调用权。
 * 只保留真正可对话的行，排除账号自带的自定义模型。
 */
async function refreshRoster(panel, account) {
  const base = chatBaseFor(panel, account)
  const cached = rosterCache.get(panel.provider)
  if (cached !== undefined && Array.isArray(cached.rows) && cached.rows.length > 0 && Date.now() - cached.at < rosterTtlMs()) return cached.rows
  const byId = new Map()
  const functions = TRAE_DIRECTORY_FUNCTIONS[account.region] ?? TRAE_DIRECTORY_FUNCTIONS.cn
  for (const directoryFunction of functions) {
    let list = []
    try {
      const response = await fetch(`${base}${TRAE_SOLO_MODELS_PATH}`, {
        method: 'POST',
        headers: { ...soloHeaders(account, panel), Accept: 'application/json' },
        body: JSON.stringify({ function: directoryFunction, config_names: null, need_prompt: false, current_config_info: null, poly_prompt: true, mode_type: null, agent_type: null }),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      })
      if (!response.ok) continue
      const document = await response.json()
      list = Array.isArray(document?.config_info_list) ? document.config_info_list : []
    } catch {
      continue
    }
    for (const raw of list) {
      if (raw === null || typeof raw !== 'object') continue
      const id = typeof raw['config_name'] === 'string' ? raw['config_name'] : ''
      if (id === '' || byId.has(id)) continue
      if (raw['usage'] !== undefined && raw['usage'] !== 'chat_completion') continue
      if (raw['config_source'] === 3) continue
      const display = raw['display_config'] !== null && typeof raw['display_config'] === 'object' ? raw['display_config'] : {}
      const details = Array.isArray(raw['model_detail_list']) ? raw['model_detail_list'] : []
      const detail = details[0] !== null && typeof details[0] === 'object' ? details[0] : {}
      const contextTokens = raw['context_window_tokens'] !== null && typeof raw['context_window_tokens'] === 'object' ? raw['context_window_tokens'] : {}
      const contextWindow = asNumber(detail['prompt_max_tokens']) ?? asNumber(contextTokens['dev'])
      const maxTokens = asNumber(detail['max_tokens'])
      const name = typeof display['display_name'] === 'string' && display['display_name'] !== '' && display['display_name'] !== '-'
        ? display['display_name']
        : id
      byId.set(id, {
        id,
        name,
        function: directoryFunction,
        ...contextWindow === undefined ? {} : { contextWindow },
        ...maxTokens === undefined ? {} : { maxTokens },
      })
    }
  }
  const rows = [...byId.values()]
  if (rows.length > 0) {
    rosterCache.set(panel.provider, { at: Date.now(), rows })
    persistRoster(panel.provider, rows)
  }
  return rows
}

/**
 * 把 JSON Schema 里的 draft-3 写法（属性上的 `required: true`）规范为 draft-4
 * 的父级 `required` 数组（上游 src/raw-chat.ts normalizeTraeToolSchema）。
 * DeepSeek 后端会整批拒绝带布尔的工具声明（4027 invalid JSON Schema）。
 */
function normalizeSchemaNode(value, allowWrap) {
  if (Array.isArray(value)) return value.map((item) => normalizeSchemaNode(item, false))
  if (value === null || typeof value !== 'object') return value
  const source = value
  const result = {}
  for (const [key, entry] of Object.entries(source)) {
    if (key === 'required' && typeof entry === 'boolean') continue
    result[key] = normalizeSchemaNode(entry, key === 'parameters')
  }
  const properties = source['properties']
  if (properties !== null && typeof properties === 'object' && !Array.isArray(properties)) {
    const promoted = []
    if (Array.isArray(source['required'])) {
      for (const name of source['required']) if (typeof name === 'string' && !promoted.includes(name)) promoted.push(name)
    }
    for (const [name, property] of Object.entries(properties)) {
      if (property !== null && typeof property === 'object' && property['required'] === true && !promoted.includes(name)) promoted.push(name)
    }
    if (promoted.length > 0) result['required'] = promoted
  }
  void allowWrap
  return result
}

/** 宿主工具声明 → llm_utils_chat 的 tools（参数像上游那样序列化成字符串）。 */
function toTraeTools(request) {
  const tools = Array.isArray(request.tools) ? request.tools : []
  const normalised = []
  for (const tool of tools) {
    if (tool === null || typeof tool !== 'object') continue
    const name = typeof tool.name === 'string' ? tool.name : ''
    if (name === '') continue
    const parameters = tool.parameters !== null && typeof tool.parameters === 'object'
      ? JSON.stringify(normalizeSchemaNode(tool.parameters, true))
      : JSON.stringify({ type: 'object', properties: {} })
    normalised.push({
      type: 'function',
      function: {
        name,
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters,
      },
    })
  }
  return normalised
}

/** 把 AGH 的 blocks 与工具消息折成 llm_utils_chat 接受的信封消息。 */
function toTraeMessages(request) {
  const messages = []
  if (typeof request.system === 'string' && request.system.trim() !== '') {
    messages.push({ role: 'system', content: [{ type: 'text', text: request.system }] })
  }
  for (const message of request.messages ?? []) {
    if (message === null || typeof message !== 'object') continue
    const blocks = Array.isArray(message.content) ? message.content : []
    const text = blocks
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
    // 工具结果回放：上游要求 tool 消息带 tool_call_id。
    if (message.role === 'tool_result') {
      const toolUseId = typeof message.toolUseId === 'string' ? message.toolUseId : ''
      if (toolUseId === '') continue
      messages.push({ role: 'tool', tool_call_id: toolUseId, content: [{ type: 'text', text }] })
      continue
    }
    if (message.role === 'assistant') {
      const calls = Array.isArray(message.toolCalls) ? message.toolCalls : []
      if (text === '' && calls.length === 0) continue
      const entry = { role: 'assistant', content: text === '' ? [] : [{ type: 'text', text }] }
      if (calls.length > 0) {
        entry.tool_calls = calls.map((call, index) => ({
          id: typeof call?.toolUseId === 'string' && call.toolUseId !== '' ? call.toolUseId : `call_${index}`,
          type: 'function',
          // 上游 4.19 起把 function 改名为 function_call 再送上网关。
          function_call: {
            name: typeof call?.name === 'string' ? call.name : '',
            arguments: JSON.stringify(call?.args ?? {}),
          },
        }))
      }
      messages.push(entry)
      continue
    }
    if (text === '') continue
    // llm_utils_chat 只认 system/assistant/user/tool/function，不认 developer。
    messages.push({ role: message.role === 'developer' ? 'system' : message.role, content: [{ type: 'text', text }] })
  }
  return messages
}

/**
 * agent-v3 请求体加密：8 字节 salt 与前 8 字节基础密钥异或后作 AES-256-GCM 密钥，
 * `x-requested-at`（秒）作 AAD，输出 base64(nonce || ciphertext || tag)。
 * 基础密钥是上游发布的协议常量，不是用户凭据；可用 TRAE_AGENT_V3_BASE_KEY 覆盖。
 */
function agentV3BaseKey() {
  const raw = (process.env['TRAE_AGENT_V3_BASE_KEY'] ?? process.env['TRAE_BASE_KEY'] ?? TRAE_AGENT_V3_DEFAULT_BASE_KEY_HEX).trim()
  if (!/^[a-f0-9]{64}$/i.test(raw)) throw new Error('TRAE_AGENT_V3_BASE_KEY 必须是 32 字节十六进制密钥。')
  return Buffer.from(raw, 'hex')
}

function encryptAgentV3Body(plaintext) {
  const salt = randomBytes(8)
  const nonce = randomBytes(12)
  const requestedAt = String(Math.floor(Date.now() / 1000))
  const key = agentV3BaseKey()
  for (let index = 0; index < 8; index += 1) key[index] = key[index] ^ salt[index]
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(requestedAt, 'utf8'))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return { body: Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64'), pin: salt.toString('hex'), requestedAt }
}

function requestHasImage(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  for (const message of messages) {
    const content = message?.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      const type = typeof part?.type === 'string' ? part.type : ''
      if (/image/i.test(type)) return true
    }
  }
  return false
}

/** CN 消费池的 agent-v3 主对话请求（create_agent_task）。 */
function agentV3Request(account, request) {
  const model = String(request?.model ?? '')
  const messages = Array.isArray(request?.messages) ? request.messages : []
  const texts = []
  const systems = []
  for (const message of messages) {
    const content = message?.content
    const text = Array.isArray(content)
      ? content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('')
      : typeof content === 'string' ? content : ''
    if (text.trim() === '') continue
    if (message.role === 'system' || message.role === 'developer') systems.push(text)
    else texts.push(text)
  }
  const prompt = texts.length > 0 ? texts.join('\n\n') : 'hello'
  const systemPrompt = systems.join('\n\n')
  const basis = `agent-v3-first|${account.userId ?? ''}|${prompt.slice(0, 4000)}`
  const rawId = createHash('sha256').update(basis, 'utf8').digest().subarray(0, 16)
  rawId[6] = (rawId[6] & 0x0f) | 0x40
  rawId[8] = (rawId[8] & 0x3f) | 0x80
  const hexId = rawId.toString('hex')
  const conversationId = `${hexId.slice(0, 8)}-${hexId.slice(8, 12)}-${hexId.slice(12, 16)}-${hexId.slice(16, 20)}-${hexId.slice(20, 32)}`
  const query = JSON.stringify([{ type: 'text', data: { content: prompt } }])
  const body = {
    agent_id: null,
    tunnel_id: null,
    is_custom_model: false,
    provider: '',
    conversation_id: conversationId,
    session_id: randomBytes(12).toString('hex'),
    user_id: String(account.userId ?? ''),
    device_id: String(account.deviceId ?? ''),
    ide_version: String(account.appVersion ?? TRAE_AGENT_V3_FALLBACK_VERSION),
    plugin_channel: 'stable_cn',
    agent_type: 'solo_agent',
    function: 'solo_agent',
    config_name: model,
    model_name: model,
    config_source: 1,
    agent_version: 'v3',
    mode_type: 2,
    is_solo_mode: true,
    session_type: 'side_chat',
    permission_profile_id: 'auto_approval',
    extra: { auth_token: String(account.accessToken ?? ''), user_scope: 'marscode' },
    query,
    user_input: { id: randomBytes(12).toString('hex'), messages: [{ type: 'text', text_content: prompt }], query },
    history_id_list: [],
    missing_history: null,
    available_tool_list: toTraeTools(request).map((tool) => tool?.function?.name).filter((name) => typeof name === 'string'),
    request_seq: 1,
    queue_id: null,
    custom_agent_list: [],
    custom_subagent_info: {},
    extra_config: { disable_parallel_agent: true, enable_todo_list: true, enable_core_memory: false },
    skill_list: [],
    skill_list_changed: false,
    access_type: 0,
    is_remote_req: false,
    mcp_folder_base_path: '',
    enable_decouple_model_extra_config: true,
    history_message_limit: 600,
    raw_rules: systemPrompt === '' ? [] : [{ file_path: 'SYSTEM_INSTRUCTIONS.md', content: systemPrompt, rule_type: 'always_apply' }],
  }
  if (typeof request?.reasoning_effort === 'string' && request.reasoning_effort !== '') body.reasoning_effort_level = request.reasoning_effort
  const encrypted = encryptAgentV3Body(JSON.stringify(body))
  const gateway = REGION_GATEWAYS[account.region]
  const version = String(account.appVersion ?? TRAE_AGENT_V3_FALLBACK_VERSION)
  const requestId = randomUUID()
  const traceId = requestId.replaceAll('-', '').slice(0, 32)
  return {
    url: `${chatBaseOf(account)}${TRAE_AGENT_V3_CREATE_PATH}`,
    body: encrypted.body,
    headers: {
      ...soloHeaders(account, { region: 'cn' }),
      'Accept': 'text/event-stream',
      'User-Agent': 'TraeClient/TTNet',
      'x-plugin-channel': 'stable_cn',
      'Package-Type': 'stable_cn',
      'x-app-version': version,
      'x-ide-version': version,
      'App-Version': version,
      'X-User-Region': 'CN',
      'X-Harness': '1',
      'X-Bridge-Transport': 'aha',
      'X-Agent-Host-Type': '0',
      'X-Lgw-Req-Sdk-Type': '3',
      'Traceparent': `00-${traceId}-${traceId.slice(0, 16)}-01`,
      'X-Request-Pin': encrypted.pin,
      'X-Requested-At': encrypted.requestedAt,
      'X-Requested-At-Ms': String(Date.now()),
      'Origin': gateway.origin,
      'Referer': `${gateway.origin}/`,
    },
  }
}

/** 403 + 4011/access_rejected 是路由拒绝，不是登录失效：映射为软限流。 */
function classifyChatFailure(status, body) {
  let code
  try { code = JSON.parse(body)?.code } catch { /* 非 JSON 拒绝页 */ }
  if (status === 403 && (code === 4011 || code === '4011' || /access_rejected/i.test(body))) {
    const error = new Error('Trae 网关拒绝了本次请求（HTTP 403 · 4011 access_rejected）：按软限流处理，稍后重试或换号，不要判定登录失效。')
    error.softRate = true
    return error
  }
  if (code === 1001 || code === '1001') {
    const error = new Error('Trae 网关返回 1001：凭据未通过认证，请刷新 Token 或换号。')
    error.authentication = true
    return error
  }
  return new Error(`Trae 网关拒绝请求：HTTP ${status}${body ? ` · ${body.slice(0, 200)}` : ''}`)
}

/** 这是「账号级」失败吗？只有账号级失败才值得换下一个账号重试。 */
function isAccountLevelFailure(error) {
  if (error === null || typeof error !== 'object') return false
  if (error.authentication === true || error.softRate === true || error.accountLevel === true) return true
  const message = typeof error.message === 'string' ? error.message : ''
  return /access_rejected|4011|1001|1005|凭据未通过认证/.test(message)
}

/**
 * 账号池重试：按 pool 顺序尝试，仅在**还没吐出任何增量**且属于账号级失败时换号。
 * 已经输出过的流不能重放（宿主会把两段文本拼在一起），这一点与上游一致。
 */
async function* streamWithPool(pool, panel, request, entry, signal) {
  let lastError
  for (let index = 0; index < pool.length; index += 1) {
    const account = pool[index]
    let emitted = false
    try {
      for await (const event of streamTraeChat(account, panel, request, entry, signal)) {
        emitted = true
        yield event
      }
      return
    } catch (error) {
      const retryable = !emitted && index < pool.length - 1 && isAccountLevelFailure(error)
      if (!retryable) throw error
      markAccountFailure(account, error)
      lastError = error
    }
  }
  if (lastError !== undefined) throw lastError
}

/**
 * 流式对话：CN 消费池走 `POST /api/agent/v3/create_agent_task`（4.20.0 起，请求体加密），
 * 企业版与国际化仍走 `POST /api/agent/v3/llm_utils_chat`。
 * 应答是带事件名的 SSE：`event:output` 的 `data.response` 是文本增量，
 * `event:done` 结束，`event:token_usage` 带用量。企业网关被拒时返回 HTTP 200，
 * 首帧就是 `event:error`（code 4001），所以错误必须从帧里读，而不是只看状态码。
 */
async function* streamTraeChat(account, panel, request, entry, signal) {
  const useAgentV3 = panel.region === 'cn' && panel.enterprise !== true
  if (useAgentV3 && requestHasImage(request)) {
    throw new Error('CN agent-v3 通道暂不支持带图请求（图片上传管道未接入）：请移除图片，或改用企业版/国际化供应商。')
  }
  const model = request.model
  const toolList = toTraeTools(request)
  const envelope = {
    messages: toTraeMessages(request),
    model,
    config_name: model,
    // 模型只能通过列出它的 function 调用（glm-5.3 只属于 solo_work_remote）。
    function: entry?.function ?? TRAE_DEFAULT_FUNCTION,
    stream: true,
    // 企业网关强制要求；消费网关同样接受（上游 #111 实测）。
    session_id: randomUUID(),
    // 宿主声明的工具：上游 prepareSoloBody 只在有 tools 时带上。
    ...toolList.length > 0 ? { tools: toolList } : {},
  }
  const agentV3 = useAgentV3 ? agentV3Request(account, request) : null
  const url = agentV3 !== null ? agentV3.url : `${chatBaseFor(panel, account)}${TRAE_SOLO_CHAT_PATH}`
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: agentV3 !== null ? agentV3.headers : { ...soloHeaders(account, panel), accept: 'text/event-stream' },
    body: agentV3 !== null ? agentV3.body : JSON.stringify(envelope),
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw classifyChatFailure(response.status, body)
  }
  if (!response.body) throw new Error('Trae 网关没有返回流式响应体。')
  const decoder = new TextDecoder()
  let buffer = ''
  let eventName = ''
  let dataLines = []
  let sawContent = false
  let sawToolCall = false
  let finished = false
  let finishedReason = ''
  const toolDrafts = new Map()

  const flushToolCalls = function* () {
    let complete = 0
    for (const [index, draft] of toolDrafts) {
      if (draft.name === '') continue
      let args = {}
      if (draft.arguments.trim() !== '') {
        try {
          args = JSON.parse(draft.arguments)
        } catch {
          continue
        }
      }
      complete += 1
      yield {
        type: 'toolcall_end',
        call: {
          toolUseId: draft.id !== '' ? draft.id : `trae-call-${index}`,
          name: draft.name,
          args,
          ordinal: index,
        },
        via: 'native',
      }
    }
    const reason = complete > 0 ? 'toolUse' : finishedReason === 'length' ? 'length' : 'stop'
    yield { type: 'done', reason }
  }

  const dispatch = (emit) => {
    const data = dataLines.join('\n').trim()
    const event = eventName
    eventName = ''
    dataLines = []
    if (data === '') return
    if (data === '[DONE]') {
      finished = true
      finishedReason = 'stop'
      return
    }
    let parsed
    try {
      parsed = JSON.parse(data)
    } catch {
      return
    }
    const record = parsed !== null && typeof parsed === 'object' ? parsed : {}
    const code = asNumber(record['code'])
    if (event === 'error' || (code !== undefined && code !== 0 && record['response'] === undefined && record['finish_reason'] === undefined)) {
      const failure = new Error(`Trae 网关拒绝请求：code ${code ?? '?'}${typeof record['message'] === 'string' ? ` · ${record['message'].slice(0, 200)}` : ''}`)
      if (typeof code === 'number' && (code === 4011 || code === 1001 || code === 1005)) failure.accountLevel = true
      else if (typeof code !== 'number' && /4011|1001|1005|access_rejected/.test(failure.message)) failure.accountLevel = true
      throw failure
    }
    if (event === 'token_usage') return
    if (event === 'done' || typeof record['finish_reason'] === 'string') {
      finished = true
      finishedReason = typeof record['finish_reason'] === 'string' ? record['finish_reason'] : 'stop'
      return
    }
    // 结构化工具调用：`output` 帧里的 OpenAI 风格 tool_calls 增量。
    const calls = Array.isArray(record['tool_calls']) ? record['tool_calls'] : []
    for (const rawCall of calls) {
      if (rawCall === null || typeof rawCall !== 'object') continue
      const index = asNumber(rawCall['index']) ?? 0
      const fn = rawCall['function'] !== null && typeof rawCall['function'] === 'object' ? rawCall['function'] : {}
      const draft = toolDrafts.get(index) ?? { id: '', name: '', arguments: '' }
      if (typeof rawCall['id'] === 'string' && rawCall['id'] !== '') draft.id = rawCall['id']
      if (typeof fn['name'] === 'string' && fn['name'] !== '') draft.name = fn['name']
      if (typeof fn['arguments'] === 'string' && fn['arguments'] !== '') {
        draft.arguments += fn['arguments']
        sawToolCall = true
        emit.push({ type: 'toolcall_delta', delta: fn['arguments'] })
      }
      toolDrafts.set(index, draft)
    }
    const text = typeof record['response'] === 'string' ? record['response'] : (typeof record['content'] === 'string' ? record['content'] : '')
    if (text !== '') {
      sawContent = true
      emit.push({ type: 'text_delta', delta: text })
    }
    if (typeof record['reasoning_content'] === 'string' && record['reasoning_content'] !== '') {
      emit.push({ type: 'reasoning_delta', delta: record['reasoning_content'] })
    }
  }

  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const rawLine of lines) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      if (line === '') {
        const events = []
        dispatch(events)
        for (const emitted of events) yield emitted
        if (finished) {
          yield* flushToolCalls()
          return
        }
        continue
      }
      if (line.startsWith(':')) continue
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim()
        continue
      }
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
    }
  }
  if (dataLines.length > 0) {
    const events = []
    dispatch(events)
    for (const emitted of events) yield emitted
  }
  if (!sawContent && !sawToolCall) throw new Error('Trae 网关的流式应答既没有文本增量也没有工具调用（上游协议可能已变化）。')
  if (!finished) finishedReason = 'stop'
  yield* flushToolCalls()
}

function recordSurface(surface, state, detail) {
  surfaceReport.push(detail === undefined ? { surface, state } : { surface, state, detail })
}

async function registerProviderSurface(ctx) {
  const register = ctx?.providers?.register
  if (typeof register !== 'function') {
    recordSurface('providers', '宿主未提供 providers 面，已跳过', '升级到带 ctx.providers.register 的 AGH 后自动生效')
    return
  }
  let kind
  let defineModelAdapter
  try {
    const runtime = await import('@agnes/plugin-runtime')
    kind = runtime.modelAdapterKind
    defineModelAdapter = runtime.defineModelAdapter
  } catch (error) {
    recordSurface('providers', '宿主未提供 model-adapter 契约，已跳过', error?.message ?? String(error))
    return
  }
  if (kind === undefined || typeof defineModelAdapter !== 'function') {
    recordSurface('providers', '宿主未提供 model-adapter 契约，已跳过', '缺少 modelAdapterKind / defineModelAdapter')
    return
  }
  for (const panel of TRAE_PROVIDERS) {
    try {
      register(kind, defineModelAdapter(traeModelAdapter(panel)))
      const enabled = panelEnabled(panel)
      recordSurface(
        `providers:${panel.provider}`,
        enabled ? '已注册' : '已注册（当前关闭，不暴露路由）',
        `${panel.configKey}=${enabled} · wireApi trae-openai-chat · 网关 ${chatBaseFor(panel, { region: panel.region })}`,
      )
      // 名册预热：取不到（未登录/离线）时 models() 会退到持久化名册与静态 fallback。
      const account = enabled ? pickRegionAccount(panel) : undefined
      if (account !== undefined) {
        void refreshRoster(panel, account).catch(() => undefined)
      }
    } catch (error) {
      recordSurface(`providers:${panel.provider}`, '注册失败', error?.message ?? String(error))
    }
  }
}

// ---------------------------------------------------------------------------
// 客户端 UI 面：设置卡片（slot）与用量投影（projection）
// ---------------------------------------------------------------------------

function buildUsageProjection() {
  let cached = { at: 0, text: '' }
  return {
    name: 'trae-usage',
    description: '把 Trae 积分/订阅用量整理成一段可渲染的读数。',
    async render({ account } = {}) {
      const { accounts } = discoverAccounts()
      const chosen = chooseAccount(accounts, nonEmpty(account))
      if (chosen === undefined) return { text: '未找到可读的 Trae 登录。', level: 'empty' }
      if (chosen.region === 'us') return { text: 'Trae 美国区（US）暂不支持。', level: 'unsupported' }
      if (Date.now() - cached.at < 30_000 && cached.text !== '') return { text: cached.text, level: 'ok' }
      try {
        const payload =
          chosen.region === 'ai'
            ? parsePayStatus(await postJson(chosen, '/trae/api/v1/pay/ide_user_pay_status', {}))
            : parseUsageSnapshot(await postJson(chosen, '/trae/api/v2/pay/web_user_ent_usage', { require_usage: true }))
        const text = describeUsage(chosen, payload)
        cached = { at: Date.now(), text }
        return { text, level: 'ok' }
      } catch (error) {
        return { text: unreachableHint(chosen, error), level: 'error' }
      }
    },
  }
}


/** 运行期设置（上游设置卡片的开关）；apply 时由 configSchema 同名项播种。 */
const runtimeSettings = {
  autoCheckin: false,
  regions: { cn: true, ai: true, enterprise: false },
  composerPoints: true,
}

function autoCheckinEnabled() {
  return (
    pluginConfig['autoCheckin'] === true ||
    pluginConfig['autoCheckin'] === 'true' ||
    configValue('TRAE_AUTO_CHECKIN') === 'true' ||
    runtimeSettings.autoCheckin
  )
}

function settingsSnapshot() {
  return {
    autoCheckin: autoCheckinEnabled(),
    regions: { ...runtimeSettings.regions },
    composerPoints: runtimeSettings.composerPoints,
  }
}

/**
 * 账号池读数（上游 AccountPool / TraeAccountPanel）：只给区域、来源、到期时间
 * 与是否带设备号，**绝不**把 accessToken 交给浏览器。
 */
function accountsSnapshot() {
  const { accounts, notes } = discoverAccounts()
  const rows = accounts.map((account) => ({
    id: account.id,
    region: account.region,
    edition: typeof account.edition === 'string' ? account.edition : '',
    source: account.source,
    label: account.userId !== undefined && account.userId !== '' ? `#${account.id} · ${account.userId}` : `#${account.id}`,
    expiresAtMs: typeof account.expiresAtMs === 'number' ? account.expiresAtMs : null,
    hasDeviceId: account.deviceId !== undefined && account.deviceId !== '',
    enabled: account.region === 'ai' ? runtimeSettings.regions.ai : runtimeSettings.regions.cn,
    cooling: accountCooling(account),
  }))
  return {
    accounts: rows,
    notes: notes.map((note) => ({
      edition: note.edition,
      path: note.path,
      state: note.state,
      deviceIdReadable: note.deviceId !== undefined,
      ...note.reason === undefined ? {} : { reason: note.reason },
    })),
    settings: settingsSnapshot(),
    checkin: autoCheckinState(),
    providers: TRAE_PROVIDERS.map((panel) => ({ provider: panel.provider, displayName: panel.displayName, region: panel.region, enterprise: panel.enterprise === true, enabled: panelEnabled(panel), configKey: panel.configKey })),
  }
}

const usageProjection = buildUsageProjection()

function registerUiSurface(ctx) {
  const serviceRegister = ctx?.services?.register
  if (typeof serviceRegister === 'function') {
    try {
      serviceRegister({
        name: 'trae.usage',
        kind: 'query',
        scope: 'profile',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: {
          type: 'object',
          properties: { text: { type: 'string' }, level: { type: 'string' } },
          required: ['text', 'level'],
          additionalProperties: false,
        },
        timeoutMs: 20_000,
        maxResultBytes: 16_384,
        async handler() {
          return usageProjection.render({})
        },
      })
      serviceRegister({
        name: 'trae.checkin',
        kind: 'effect',
        scope: 'profile',
        inputSchema: {
          type: 'object',
          properties: { claim: { type: 'boolean' } },
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
          additionalProperties: false,
        },
        timeoutMs: 30_000,
        maxResultBytes: 16_384,
        async handler(input) {
          const { accounts } = discoverAccounts()
          const account = accounts.find((candidate) => candidate.region === 'cn')
          if (account === undefined) return { text: '没有可签到的国内版 Trae 账号。' }
          if (input?.claim !== true) return { text: '签到为显式操作：在页面上点「领取今日签到」才会真正领取。' }
          const deviceId = deviceIdOf(account)
          if (deviceId === undefined) return { text: '缺少 x-device-id：请先在本机 Trae 桌面版登录一次，或设置 TRAE_DEVICE_ID。' }
          const payload = await postJson(account, '/trae/api/v2/ug/checkin_credits/claim', {}, { 'x-device-id': deviceId })
          const code = asNumber(payload?.['code']) ?? 0
          if (code === 0) return { text: `签到成功${asNumber(payload?.['credits']) === undefined ? '' : `，本次获得 ${asNumber(payload?.['credits'])} 积分`}。` }
          if (code === 9095) return { text: '本机今日已签到（上游 9095），没有重复发放。' }
          return { text: `签到被上游拒绝：code ${code}。` }
        },
      })

      serviceRegister({
        name: 'trae.accounts',
        kind: 'query',
        scope: 'profile',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: { type: 'object' },
        timeoutMs: 15_000,
        maxResultBytes: 32_768,
        async handler() {
          return accountsSnapshot()
        },
      })
      serviceRegister({
        name: 'trae.settings',
        kind: 'effect',
        scope: 'profile',
        inputSchema: {
          type: 'object',
          properties: {
            autoCheckin: { type: 'boolean' },
            composerPoints: { type: 'boolean' },
            cnEnabled: { type: 'boolean' },
            aiEnabled: { type: 'boolean' },
            enterpriseEnabled: { type: 'boolean' },
          },
          additionalProperties: false,
        },
        outputSchema: { type: 'object' },
        timeoutMs: 5_000,
        maxResultBytes: 8_192,
        async handler(input) {
          const patch = input !== null && typeof input === 'object' ? input : {}
          if (typeof patch.autoCheckin === 'boolean') runtimeSettings.autoCheckin = patch.autoCheckin
          if (typeof patch.composerPoints === 'boolean') runtimeSettings.composerPoints = patch.composerPoints
          if (typeof patch.cnEnabled === 'boolean') runtimeSettings.regions.cn = patch.cnEnabled
          if (typeof patch.aiEnabled === 'boolean') runtimeSettings.regions.ai = patch.aiEnabled
          if (typeof patch.enterpriseEnabled === 'boolean') runtimeSettings.regions.enterprise = patch.enterpriseEnabled
          // 设置只作用于本进程，落盘由宿主配置（configSchema 的 autoCheckin 等）负责。
          return { settings: settingsSnapshot() }
        },
      })
      recordSurface('services:trae.accounts', '已注册')
      recordSurface('services:trae.settings', '已注册')
      recordSurface('services:trae.usage', '已注册')
      recordSurface('services:trae.checkin', '已注册')
    } catch (error) {
      recordSurface('services', '注册失败', error?.message ?? String(error))
    }
  } else {
    recordSurface('services', '宿主未提供 services 面，已跳过')
  }

  const projectionRegister = ctx?.projections?.register
  if (typeof projectionRegister === 'function') {
    try {
      projectionRegister(usageProjection)
      recordSurface('projections:trae-usage', '已注册')
    } catch (error) {
      recordSurface('projections:trae-usage', '注册失败', error?.message ?? String(error))
    }
  } else {
    recordSurface('projections', '宿主未提供 projections 面，已跳过')
  }

  const slotRegister = ctx?.slots?.register
  if (typeof slotRegister === 'function') {
    try {
      slotRegister({
        name: 'trae-usage-card',
        slot: 'settings.cards',
        title: 'Trae 用量与签到',
        description: '显示 Trae 国内版积分与 Work 积分、国际版订阅状态，以及每日签到的领取结果。',
        projection: 'trae-usage',
      })
      slotRegister({
        name: 'trae-composer-points',
        slot: 'conversation.input.right',
        title: 'Trae 积分',
        description: '在输入框旁显示当前 Trae 账号的剩余积分/订阅状态（数据来自 trae.usage 查询）。',
        projection: 'trae-usage',
      })
      recordSurface('slots:trae-composer-points', '已注册')
      recordSurface('slots:trae-usage-card', '已注册')
    } catch (error) {
      recordSurface('slots:trae-usage-card', '注册失败', error?.message ?? String(error))
    }
  } else {
    recordSurface('slots', '宿主未提供 slots 面，已跳过')
  }
}

// ---------------------------------------------------------------------------
// 每日自动签到（上游 src/auto-checkin.ts）
// ---------------------------------------------------------------------------

/** 首次尝试的错开窗口：进程启动后随机落在 0～20 分钟内。 */
const AUTO_CHECKIN_SPREAD_MS = 20 * 60_000
/** 9074「参与用户太多」的基准退避：30s 起步，双倍递增。 */
const AUTO_CHECKIN_BACKOFF_MS = 30_000
/** 退避上限：30 分钟（上游 foldCheckin 的同值）。 */
const AUTO_CHECKIN_MAX_BACKOFF_MS = 30 * 60_000

const autoCheckin = {
  timer: null,
  started: false,
  stopped: false,
  detail: '',
  round: 0,
  day: '',
  failures: 0,
  deviceBlocked: false,
  lastRound: undefined,
}

/** 按本地日期组织进度；领取资格始终以服务器响应为准。 */
function checkinDay(now) {
  const date = new Date(now)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function randomSpread() {
  return Math.floor(Math.random() * (AUTO_CHECKIN_SPREAD_MS + 1))
}

/** 新的一天从下一个本地零点再随机错开 0～20 分钟开始。 */
function delayUntilTomorrow(nowMs) {
  const midnight = new Date(nowMs)
  midnight.setHours(24, 0, 0, 0)
  return midnight.getTime() - nowMs + randomSpread()
}

function autoCheckinState() {
  const enabled = autoCheckin.started
  const detail =
    autoCheckin.detail !== ''
      ? autoCheckin.detail
      : enabled
        ? `今天（${autoCheckin.day}）已尝试 ${autoCheckin.round} 轮${autoCheckin.deviceBlocked ? ' · 本机今日已领取完' : ''}`
        : ''
  return { enabled, deviceBlocked: autoCheckin.deviceBlocked, detail }
}

/**
 * 下一轮延时。
 *
 * - 首轮（round 0）：从现在起 0～20 分钟随机错峰，与上游
 *   stageFirstAttempt(now + 0..20 min) 一致；不会因为已经过了零点而
 *   把当天整个跳过（那是 4.19.25 候选里被发现的行为偏离）。
 * - 重试：30s × 2^failures，上限 30 分钟，额外叠加 0～20% 只增不减的抖动。
 */
function nextDelay(round) {
  if (round === 0) return randomSpread()
  const step = Math.min(
    AUTO_CHECKIN_BACKOFF_MS * 2 ** Math.min(autoCheckin.failures, 6),
    AUTO_CHECKIN_MAX_BACKOFF_MS,
  )
  return step + Math.round(step * 0.2 * Math.random())
}

/** 跨过本地日期时重置当日进度；上游 auto-checkin.ts 同样按 day 重建状态。 */
function resetForDay(day) {
  if (autoCheckin.day === day) return
  autoCheckin.day = day
  autoCheckin.round = 0
  autoCheckin.failures = 0
  autoCheckin.deviceBlocked = false
  autoCheckin.detail = ''
  autoCheckin.lastRound = undefined
}

/** 一轮：所有可签的国内版账号各试一次，按上游 code 记账。 */
async function runCheckinRound() {
  const { accounts } = discoverAccounts()
  const claimable = accounts.filter((account) => account.region === 'cn')
  const outcome = { claimed: 0, already: 0, failed: 0, crowded: 0, deviceBlocked: false }
  for (const account of claimable) {
    const deviceId = deviceIdOf(account)
    if (deviceId === undefined) {
      outcome.failed += 1
      continue
    }
    try {
      const payload = await postJson(account, '/trae/api/v2/ug/checkin_credits/claim', {}, { 'x-device-id': deviceId })
      const code = asNumber(payload?.['code']) ?? 0
      if (code === 0) outcome.claimed += 1
      else if (code === 9095) {
        // 共用整机设备号：9095 说明这台机器今天的名额用完了，当天不再跑。
        outcome.already += 1
        outcome.deviceBlocked = true
      } else if (code === 9074) outcome.crowded += 1
      else outcome.failed += 1
    } catch {
      outcome.failed += 1
    }
  }
  return outcome
}

function scheduleNext(ctx, delayMs) {
  if (autoCheckin.stopped) return
  const timer = setTimeout(async () => {
    if (autoCheckin.stopped) return
    const today = checkinDay(Date.now())
    resetForDay(today)
    const outcome = await runCheckinRound()
    autoCheckin.round += 1
    autoCheckin.failures = outcome.failed > 0 || outcome.crowded > 0 ? autoCheckin.failures + 1 : 0
    // 9095 或 claimed：这台机器今天的名额已经结束，当天不再重试。
    if (outcome.deviceBlocked || outcome.claimed > 0) autoCheckin.deviceBlocked = true
    autoCheckin.lastRound = { claimed: outcome.claimed, already: outcome.already, failed: outcome.failed }
    autoCheckin.detail =
      `上一轮：领取 ${outcome.claimed} · 已领 ${outcome.already} · 失败 ${outcome.failed} · 9074 拥挤 ${outcome.crowded}` +
      (autoCheckin.deviceBlocked ? ' · 本机今日已领完' : '')
    if (autoCheckin.deviceBlocked || outcome.claimed > 0 || (outcome.failed === 0 && outcome.crowded === 0)) {
      // 当天已结束：等到下一个本地零点后的随机窗口，第二天继续。
      scheduleNext(ctx, delayUntilTomorrow(Date.now()))
      return
    }
    scheduleNext(ctx, nextDelay(autoCheckin.round))
  }, delayMs)
  // 不拖住宿主进程退出。
  if (typeof timer.unref === 'function') timer.unref()
  autoCheckin.timer = timer
}

/**
 * 自动签到：默认关闭，必须在插件配置里显式写 autoCheckin: true（或
 * TRAE_AUTO_CHECKIN=true）才会启动，与上游 `autoCheckin: z.boolean().default(false)` 一致。
 */
function startAutoCheckin(ctx) {
  const enabled = autoCheckinEnabled()
  if (!enabled) {
    recordSurface('auto-checkin', '未启用', '默认关闭：需在插件配置里显式开启 autoCheckin')
    return
  }
  const { accounts } = discoverAccounts()
  if (!accounts.some((account) => account.region === 'cn')) {
    recordSurface('auto-checkin', '未启动', '没有可签的国内版账号')
    return
  }
  autoCheckin.started = true
  autoCheckin.stopped = false
  const now = Date.now()
  resetForDay(checkinDay(now))
  scheduleNext(ctx, nextDelay(0))
  recordSurface('auto-checkin', '已启用', `首个尝试在启动后 ${Math.round(AUTO_CHECKIN_SPREAD_MS / 60_000)} 分钟随机窗口内，9074 按 30s×2^n 退避（上限 30 分钟）`)
  try {
    ctx?.effect?.(() => () => {
      autoCheckin.stopped = true
      if (autoCheckin.timer !== null) clearTimeout(autoCheckin.timer)
      autoCheckin.timer = null
    })
  } catch {
    // 宿主没有 effect 时不额外挂生命周期钩子；timer 已 unref。
  }
}

// ---------------------------------------------------------------------------
// 插件主体
// ---------------------------------------------------------------------------

export const name = 'agh-connect-trae'

export function apply(ctx, config) {
  readPluginConfig(ctx, config)
  applyConfiguredToggles()

  ctx.tools.register({
    name: 'trae_accounts',
    description: '列出本机可读的 Trae 登录凭据（国内版 / TRAE SOLO / 国际版），注明区域、来源、Token 到期时间与可用于签到的 x-device-id。只读本地文件，不发起网络请求。',
    parameters: objectSchema({
      includeFiles: { ...boolSchema(), [Optional]: true, description: '是否在结果中附上凭据来源路径（默认 true）。' },
    }),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute(args = {}) {
      try {
        const result = discoverAccounts()
        let text = describeAccounts(result)
        if (args.includeFiles !== false && result.accounts.length > 0) {
          const paths = result.accounts.filter((account) => account.source !== 'env').map((account) => `  #${account.id} ${account.path}`)
          if (paths.length > 0) text += `\n\n凭据文件：\n${paths.join('\n')}`
        }
        return ok(text)
      } catch (error) {
        return fail(`读取 Trae 凭据失败：${error?.message ?? String(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'trae_usage',
    description: '查询 Trae 账号用量：国内版返回通用/Work 积分总额、已消耗与逐包明细（含到期时间），国际版返回订阅与试用状态。只读，不消耗额度。',
    parameters: objectSchema({
      account: { ...stringSchema(), [Optional]: true, description: '账号序号或 userId；省略时用第一个可读账号。' },
    }),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true },
    async execute(args = {}) {
      const { accounts } = discoverAccounts()
      const account = chooseAccount(accounts, nonEmpty(args.account))
      if (account === undefined) return fail(`没有可用的 Trae 凭据。${describeAccounts({ accounts, notes: [] })}`)
      if (account.region === 'us') return fail('该账号是美国区（US），暂不支持：插件不会把 US 凭据当新加坡区发出去。请改用国内版或国际版账号。')
      try {
        if (account.region === 'ai') {
          const payload = await postJson(account, '/trae/api/v1/pay/ide_user_pay_status', {})
          return ok(describeUsage(account, parsePayStatus(payload)))
        }
        const payload = await postJson(account, '/trae/api/v2/pay/web_user_ent_usage', { require_usage: true })
        return ok(describeUsage(account, parseUsageSnapshot(payload)))
      } catch (error) {
        return fail(unreachableHint(account, error))
      }
    },
  })

  ctx.tools.register({
    name: 'trae_checkin',
    description: '读取 Trae 每日签到状态；claim=true 时领取当日奖励。签到按「每台设备每天一次」计，需要 x-device-id，领取会改变账号状态。',
    parameters: objectSchema({
      claim: { ...boolSchema(), [Optional]: true, description: 'true 表示执行领取；省略或 false 只读状态。' },
      account: { ...stringSchema(), [Optional]: true, description: '账号序号或 userId；省略时用第一个可读账号。' },
    }),
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
    async execute(args = {}) {
      const { accounts } = discoverAccounts()
      const account = chooseAccount(accounts, nonEmpty(args.account))
      if (account === undefined) return fail(`没有可用的 Trae 凭据。${describeAccounts({ accounts, notes: [] })}`)
      if (account.region === 'us') return fail('该账号是美国区（US），暂不支持签到。')
      if (account.region !== 'cn') return fail('签到活动只在国内版提供，国际版（订阅制）没有签到入口。')
      const deviceId = deviceIdOf(account)
      const headers = deviceId ? { 'x-device-id': deviceId } : {}
      try {
        if (args.claim === true) {
          if (deviceId === undefined) {
            return fail('缺少 x-device-id：领取签到会被上游以 9004 拒绝。请先在本机 Trae 桌面版登录一次，或设置 TRAE_DEVICE_ID。')
          }
          const payload = await postJson(account, '/trae/api/v2/ug/checkin_credits/claim', {}, headers)
          const code = asNumber(payload['code']) ?? 0
          if (code === 0) {
            const credits = asNumber(payload['credits'])
            return ok(`签到成功${credits === undefined ? '' : `，本次获得 ${credits} 积分`}。`)
          }
          if (code === 9095) return ok('本机今日已签到（上游 9095），没有重复发放。')
          const message = typeof payload['message'] === 'string' ? payload['message'].slice(0, 200) : ''
          return fail(`签到被上游拒绝：code ${code}${message ? ` · ${message}` : ''}。`)
        }
        const payload = await postJson(account, '/trae/api/v2/ug/checkin_credits/status', {}, headers)
        const lines = [
          `签到活动：${payload['enable'] === false ? '未开启' : '已开启'}`,
          `本账号今日：${payload['checked_in'] === true ? '已领取' : '未领取'}`,
          `本机今日：${payload['did_checked_in'] === true ? '已签到（名额已被本机其它账号用掉）' : '未签到'}`,
          `可得积分：${asNumber(payload['credits']) ?? 0}`,
        ]
        return ok(lines.join('\n'))
      } catch (error) {
        return fail(unreachableHint(account, error))
      }
    },
  })

  // 文生图是显式 opt-in（上游 drawImageEnabled 默认关闭，每张约 8.8 积分）：
  // imageOptIn 不为 true 时这个工具**不注册**。只是「执行时拒绝」不够：
  // 工具一旦出现在列表里，模型就会拿它去花用户的积分。
  const imageToolDefinition = {
    name: 'trae_draw_image',
    description: '用 Trae 账号的文生图能力（seedream_5，同步端点）生成一张图，下载到当前工作目录的 trae-images/ 下并返回文件路径。生成会按张消耗 Trae 积分。',
    parameters: objectSchema(
      {
        prompt: { ...stringSchema(), description: '图片描述（必填）。' },
        size: { ...stringSchema(), [Optional]: true, description: `可选尺寸：宽x高（总像素 ${TRAE_IMAGE_MIN_PIXELS}～${TRAE_IMAGE_MAX_PIXELS}），或预设 ${TRAE_IMAGE_SIZE_PRESETS.join('/')}。` },
        account: { ...stringSchema(), [Optional]: true, description: '账号序号或 userId；省略时用第一个可读账号。' },
      },
      ['prompt'],
    ),
    meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
    async execute(args = {}) {
      if (!imageOptInEnabled()) {
        return fail('文生图未启用：在本插件设置里打开 imageOptIn 后才会注册 trae_draw_image（每张图约 8.8 积分）。')
      }
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (prompt === '') return fail('prompt 必须是非空字符串（空 prompt 会在本地拦下，不花积分）。')
      const size = typeof args.size === 'string' ? args.size.trim().toLowerCase() : ''
      if (size !== '' && !isTraeImageSize(size)) {
        return fail(`尺寸「${size}」不被接受：需 宽x高 且总像素 ∈ [${TRAE_IMAGE_MIN_PIXELS},${TRAE_IMAGE_MAX_PIXELS}]，或预设 ${TRAE_IMAGE_SIZE_PRESETS.join('/')}。`)
      }
      const { accounts } = discoverAccounts()
      const account = chooseAccount(accounts, nonEmpty(args.account))
      if (account === undefined) return fail(`没有可用的 Trae 凭据。${describeAccounts({ accounts, notes: [] })}`)
      if (account.region === 'us') return fail('该账号是美国区（US），暂不支持：插件不会把 US 凭据当新加坡区发出去。')
      try {
        const body = size === '' ? { prompt } : { prompt, image_size: size }
        const created = await postChatJson(account, TRAE_TOOL_TEXT_TO_IMAGE_PATH, body, TRAE_IMAGE_TIMEOUT_MS)
        const code = asNumber(created?.['code'])
        if (code !== undefined && code !== 0) {
          const message = typeof created?.['message'] === 'string' ? created['message'].slice(0, 200) : ''
          return fail(`Trae 生图被上游拒绝：code ${code}${message ? ` · ${message}` : ''}（余额不足、风控与参数错误都走这一个字段）。`)
        }
        const key = findImageKey(created)
        if (key === undefined) return fail('Trae 生图应答里没有图片地址（message 可能为空）。图片可能已经生成并计费，请用 trae_usage 核对积分。')
        let signedUrl
        try {
          const resolved = await postChatJson(account, TRAE_RESOURCE_URL_PATH, { uri_list: [key] }, DEFAULT_TIMEOUT_MS)
          const map = resolved?.['url_map']
          signedUrl = typeof map === 'object' && map !== null ? nonEmpty(map[key]) : undefined
        } catch (error) {
          return fail(`图片已生成（key ${key}），但换取下载地址失败：${error?.message ?? String(error)}。积分已扣。`)
        }
        if (signedUrl === undefined) {
          return fail(`图片已生成、积分已扣，但服务端没给出可下载地址（url_map 里没有这个 key）：${key}`)
        }
        const download = await fetch(signedUrl, { signal: AbortSignal.timeout(TRAE_IMAGE_TIMEOUT_MS) })
        if (!download.ok) return fail(`下载图片失败：HTTP ${download.status}（key ${key}）。积分已扣。`)
        const bytes = Buffer.from(await download.arrayBuffer())
        const mimeType = download.headers.get('content-type') ?? 'image/jpeg'
        const dir = path.resolve(process.cwd(), TRAE_IMAGE_DIR)
        mkdirSync(dir, { recursive: true })
        const file = path.join(dir, `trae-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${imageExtensionOf(mimeType)}`)
        writeFileSync(file, bytes)
        const credit = asNumber(created?.['credit'])
        return ok(
          [`已生成 1 张图（模型 ${TRAE_IMAGE_MODEL}）：${file}`, `大小：${bytes.length} 字节 · 类型 ${mimeType}`, `Trae 图片 key：${key}` + (credit === undefined ? '' : ` · 本张消耗 ${credit} 积分`)].join('\n'),
        )
      } catch (error) {
        return fail(unreachableHint(account, error))
      }
    },
  }
  if (imageOptInEnabled()) {
    ctx.tools.register(imageToolDefinition)
  } else {
    recordSurface('tools:trae_draw_image', '未注册（未开启 imageOptIn）', '上游 drawImageEnabled 默认关闭：生图按张扣积分')
  }

  // 供应商面：把 Trae 注册成 trae / trae-enterprise / trae-global 三个模型供应商。
  // 上游在原宿主里用 ctx.llm.registerAdapter + registerConfigurableProviders；
  // AGH 的对应面是 ctx.providers.register(modelAdapterKind, adapter)。
  // 宿主没有 providers 面时只降级、不报错，降级结果由 trae_connect_status 如实回报。
  registerProviderSurface(ctx)

  // 客户端 UI 面：服务端口 + 设置卡片（slot）与用量投影（projection）。
  registerUiSurface(ctx)

  // 每日自动签到：默认关闭，显式开启后在本地零点后随机错开，9074 变长退避。
  startAutoCheckin(ctx)

  ctx.tools.register({
    name: 'trae_connect_status',
    description: '报告本插件向 AGH 宿主实际注册成功的能力面（模型供应商 / 设置卡片 / 用量投影 / 每日自动签到），以及每个供应商的启用状态、名册来源与文生图 opt-in。只读，不发起网络请求。',
    parameters: objectSchema({}),
    meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
    async execute() {
      const lines = ['AGH 能力面注册结果：']
      for (const entry of surfaceReport) lines.push(`  ${entry.surface}：${entry.state}${entry.detail ? ` · ${entry.detail}` : ''}`)
      lines.push('')
      lines.push('模型供应商（设置关闭 = 不暴露路由）：')
      for (const panel of TRAE_PROVIDERS) {
        const roster = rosterOf(panel)
        const mode = rosterIsLive(panel) ? '实时名册' : '持久化/静态名册'
        lines.push(`  ${panel.provider}：${panelEnabled(panel) ? '启用' : `关闭（${panel.configKey}）`} · ${roster.length} 个模型 · ${mode} · ${panel.region === 'ai' ? '国际版' : panel.enterprise === true ? '租户池' : '国内版'}`)
      }
      if (lastPoolFailure !== null) {
        lines.push(`  最近一次账号出池：#${lastPoolFailure.account} · ${lastPoolFailure.reason}`)
      }
      const schedule = autoCheckinState()
      lines.push('')
      lines.push(`文生图（trae_draw_image）：${imageOptInEnabled() ? '已启用（按张扣积分）' : '未启用（imageOptIn 不为 true，工具未注册）'}`)
      lines.push(`每日自动签到：${schedule.enabled ? `启用${schedule.deviceBlocked ? '（本机今日已领完）' : ''}` : '未启用（默认关闭，需显式开启 autoCheckin）'}${schedule.detail ? ` · ${schedule.detail}` : ''}`)
      return ok(lines.join('\n'))
    },
  })

  ctx.skills.register({
    name: 'trae-usage',
    description: '查看本机 Trae 账号的积分与订阅用量，并按设备领取每日签到。',
    body: SKILL_BODY,
  })
}

export const main = { name, apply }

export default { name, apply }

/**
 * agh-plugin-wallpaper-engine-media-bridge — 系统媒体桥的 AGH 原生半边。
 *
 * 源插件的宿主半边是五条 HTTP 路由（`/media-status`、`/audio-spectrum`、`/now-playing`、
 * `/now-playing/artwork`、`/media-control`），浏览器半边是壁纸库/播放页签；两者都挂在
 * 壁纸主包的 web 宿主上。AGH 没有「注册宿主 HTTP 路由」这一面，也没有主包的
 * `wallpaperEngineHost` 服务，因此这里把**媒体数据面**按同一份语义落到工具面：
 *
 *   · `/media-status`   → `media_status`      （后端与两路采集的可用性/提示）
 *   · `/now-playing`    → `now_playing`       （曲目元数据 + 播放态 + 进度）
 *   · `/audio-spectrum` → `audio_spectrum`    （64 段 0-255；`running=false` 即无采集）
 *   · `/media-control`  → `media_control`     （唯一会改变系统状态的通道，白名单动作）
 *
 * 实现沿用源包的**内置回落路径**（`lib/legacy.js`：macOS `media-control`/Swift CoreAudio
 * Process Tap，Linux `playerctl`/ffmpeg monitor，Windows ffmpeg WASAPI），而不是需要下载
 * 产物的 media-bridge 子进程 —— 子进程产物由源包 `provision.js` 从外网取，AGH 插件包里
 * 没有它的下载源。降级语义与源包一致：任一路不可用只改 status/hint，绝不伪造数据。
 *
 * 不变量（与源实现同口径）：
 *   · **懒启动**：第一次被问到数据才启动采集与轮询；没人用就不编译 Swift 工具、不申请音频权限。
 *   · 频谱恒为 64 段；无采集时 `running=false` 且各段为 0（调用方据此不接线）。
 *   · `media_control` 只认白名单动作；后端不支持时如实回 `{ok:false}`，不造成功。
 *   · 失败不甩异常栈：工具返回 `{ content, isError: true }`，文案说清原因与出路。
 */

import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createMediaBridge } from './lib/legacy.js'

/** TypeBox 的 kind 符号：手写 schema 也要带上它，否则宿主演不出参数形状。 */
const Kind = Symbol.for('TypeBox.Kind')

const S = {
  string: (extra = {}) => ({ [Kind]: 'String', type: 'string', ...extra }),
  boolean: () => ({ [Kind]: 'Boolean', type: 'boolean' }),
  object: (properties, required = Object.keys(properties)) => ({
    [Kind]: 'Object',
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  }),
}

const SELF_DIR = dirname(fileURLToPath(import.meta.url))
const SKILL_PATH = join(SELF_DIR, 'skills', 'wallpaper-engine-media-bridge', 'SKILL.md')

/** 白名单动作：与源包 `/media-control` 的 `MEDIA_CONTROL_ACTIONS` 同一套语义。 */
const CONTROL_ACTIONS = ['play', 'pause', 'play-pause', 'next', 'previous']
/** 频谱段数：与源实现（`BANDS`）一致，调用方按 64 段接线。 */
const BANDS = 64

function ok(text, structured) {
  return structured === undefined
    ? { content: [{ type: 'text', text }] }
    : { content: [{ type: 'text', text }], structured }
}

function toolError(error) {
  const message = error instanceof Error ? error.message : String(error)
  return { content: [{ type: 'text', text: message }], isError: true }
}

/** 采集产物的落盘根：只用于 macOS 的 Swift 工具编译产物与封面缓存，作用域限定在系统临时目录。 */
function dataDir() {
  return join(tmpdir(), 'agh-wallpaper-engine-media-bridge')
}

/**
 * 懒启动的后端单例。`start()` 在源实现里是幂等的（重复调用直接返回），
 * 但仍然只在这里调用一次，避免每个工具都走一遍启动判定。
 */
let backend = null
let backendFailed = null

function ensureBackend() {
  if (backendFailed) throw backendFailed
  if (backend) return backend
  try {
    backend = createMediaBridge({
      dataDir: dataDir(),
      cacheBaseDir: () => join(dataDir(), 'cache'),
      // 与源包 playbackMode='background' 的默认一致：没人要频谱就不采集系统音频。
      audio: false,
      log: () => { },
    })
    backend.start()
    return backend
  } catch (error) {
    backendFailed = error instanceof Error ? error : new Error(String(error))
    backend = null
    throw backendFailed
  }
}


/** `execFile` 的 Promise 版：命令不存在 / 超时都收成一个 { err } 结果，不抛。 */
function run(cmd, args, timeout = 4000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout) => {
      resolve({ err, stdout: String(stdout || '') })
    })
  })
}

/**
 * 播放控制：**不经过懒启动**（源包 `/media-control` 明确不触发启动，控制是用户点一下的交互，
 * 不该顺带编译音频 tap 或申请音频权限）。直接下发到系统媒体会话：
 *   · Linux：`playerctl`（MPRIS）
 *   · macOS：`osascript` 驱动 Spotify / Music（与源包 Now Playing 同一批播放器）
 *   · Windows：GSMTC 只在源包的 media-bridge 子进程里，本包如实回不支持
 * 全链路失败不许造成功：调用方拿到 `{ok:false, error}` 才算如实。
 */
async function controlAction(action) {
  if (process.platform === 'linux') {
    const { err, stdout } = await run('playerctl', [action])
    if (err) {
      return { ok: false, error: `playerctl ${action} failed (${err.code || 'error'}): install playerctl and make sure a MPRIS player is running` }
    }
    return { ok: true, backend: 'playerctl', output: stdout.trim() }
  }
  if (process.platform === 'darwin') {
    const verbs = {
      'play': 'play', 'pause': 'pause', 'play-pause': 'playpause',
      next: 'next track', previous: 'previous track',
    }
    const verb = verbs[action]
    const failures = []
    for (const app of ['Spotify', 'Music']) {
      const script = `tell application "${app}" to if it is running then ${verb}` + '\nreturn "ok"'
      const { err, stdout } = await run('osascript', ['-e', script])
      if (!err && stdout.trim() === 'ok') return { ok: true, backend: app, output: 'ok' }
      failures.push(`${app}: ${err ? (err.code || 'error') : 'not running'}`)
    }
    return { ok: false, error: `no controllable player (${failures.join('; ')})` }
  }
  return { ok: false, error: `media control is not available on ${process.platform}; the system media session API is only reachable through the external bridge binary` }
}

/** 工具入口统一兜底：取消照常上抛，其余失败转成可读文本（不抛未捕获异常）。 */
async function guarded(work) {
  try {
    return await work()
  } catch (error) {
    if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) throw error
    return toolError(error)
  }
}

/** 频谱转成数组（源实现返回 `Uint8Array`，宿主 JSON 序列化后不是可读形状）。 */
function spectrumView() {
  const bridge = ensureBackend()
  const status = bridge.status()
  // 源包契约：`running` 镜像**采集状态**，不是"各段有值" —— 正在录但当前静音仍是 running。
  // 频谱是唯一需要采集的入口，因此只有这里按需打开音频（源包 background 模式默认关闭）。
  if (status.audio.status === 'idle' || status.audio.status === 'off') bridge.setAudio(true)
  const after = bridge.status()
  return {
    running: after.audio.status === 'running',
    status: after.audio.status,
    hint: after.audio.hint || '',
    bands: Array.from(bridge.spectrum()),
  }
}

function nowPlayingView() {
  const bridge = ensureBackend()
  const np = bridge.nowPlaying()
  if (!np) return null
  const position = typeof np.position === 'number' ? np.position : null
  const duration = typeof np.duration === 'number' ? np.duration : null
  // 封面只解析一次：`describeArtwork()` 会 stat 缓存文件，重复调用既多一次 IO，
  // 也可能在两次调用之间得到不一致的 hasArtwork / artwork。
  const artwork = resolveArtwork(bridge, np)
  return {
    title: np.title || '',
    artist: np.artist || '',
    album: np.album || '',
    playing: np.playing === true,
    position,
    duration,
    hasArtwork: Boolean(artwork),
    artwork,
  }
}

/**
 * 封面：源包 `/now-playing/artwork` 把缓存图片的字节发给浏览器；工具面无法回二进制，
 * 因此只回「有没有、什么类型、在哪」。`np.thumbnail` 是源实现声明"有封面"的字段
 * （路由的地址），缓存文件由 `legacy.js` 的 `writeArtwork()` 写 `<cache>/artwork/now-playing.<ext>`。
 */
function resolveArtwork(bridge, np) {
  const file = bridge.artworkFile()
  if (!file || !existsSync(file)) return null
  return { mime: bridge.artworkMime() || '', path: file, bytes: null }
}

const tools = [

  {
    name: 'media_status',
    description: 'Report the system media bridge state: which backend is in use and whether audio spectrum / now-playing collection is available, with the hint explaining any degraded state.',
    parameters: S.object({}),
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: true,
    },
    async execute() {
      return guarded(async () => {
        const status = ensureBackend().status()
        const lines = [
          `backend: ${status.backend}`,
          `audio: ${status.audio.status}${status.audio.hint ? ` — ${status.audio.hint}` : ''}`,
          `now-playing: ${status.nowPlaying.status}${status.nowPlaying.hint ? ` — ${status.nowPlaying.hint}` : ''}`,
        ]
        return ok(lines.join('\n'), status)
      })
    },
},

  {
    name: 'now_playing',
    description: 'Read the track currently playing on this machine: title, artist, album, play state, position/duration in seconds, and artwork availability.',
    parameters: S.object({}),
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: true,
    },
    async execute() {
      return guarded(async () => {
        const info = nowPlayingView()
        if (!info) {
          const status = ensureBackend().status()
          return ok(
            `No track is playing (now-playing: ${status.nowPlaying.status}`
              + `${status.nowPlaying.hint ? ` — ${status.nowPlaying.hint}` : ''}).`,
          )
        }
        const lines = [
          `${info.title || '(untitled)'}${info.artist ? ` — ${info.artist}` : ''}`,
          info.album ? `album: ${info.album}` : '',
          `state: ${info.playing ? 'playing' : 'paused'}`,
          info.position !== null && info.duration !== null
            ? `position: ${info.position.toFixed(1)}s / ${info.duration.toFixed(1)}s`
            : '',
          info.artwork ? `artwork: ${info.artwork.mime || 'unknown type'}` : 'artwork: none',
        ].filter(Boolean)
        return ok(lines.join('\n'), info)
      })
    },
},

  {
    name: 'audio_spectrum',
    description: 'Sample the system audio spectrum as 64 bands (0-255). running=false means no capture is active, so callers must not wire an analyzer to it.',
    parameters: S.object({}),
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: true,
    },
    async execute() {
      return guarded(async () => {
        const view = spectrumView()
        // 64 段是调用方契约：无论采集是否在跑，长度恒定，绝不返回短表。
        const padded = view.bands.length === BANDS
          ? view.bands
          : Array.from({ length: BANDS }, (_, i) => view.bands[i] ?? 0)
        const text = view.running
          ? `audio spectrum: 64 bands, peak ${Math.max(...padded)}`
          : `audio spectrum: no capture running (${view.status}${view.hint ? ` — ${view.hint}` : ''}); all bands are 0`
        return ok(text, { running: view.running, status: view.status, hint: view.hint, bands: padded })
      })
    },
},

  {
    name: 'media_control',
    description: 'Send a playback command to the system media session: play, pause, play-pause, next or previous. Uses playerctl on Linux and osascript-driven Spotify/Music on macOS; on platforms without a system media session it reports the exact reason as an error. Never starts media capture.',
    parameters: S.object({ action: S.string({ enum: CONTROL_ACTIONS }) }),
    meta: {
      isReadOnly: false,
      isDestructive: false,
      isConcurrencySafe: false,
      isOpenWorld: true,
    },
    async execute(input) {
      return guarded(async () => {
        const action = String(input?.action || '')
        if (!CONTROL_ACTIONS.includes(action)) {
          return toolError(new Error(`unknown action "${action}"; expected one of ${CONTROL_ACTIONS.join(', ')}`))
        }
        // 控制走系统命令，**不碰 ensureBackend()**：源包 `/media-control` 明确不触发懒启动，
        // 用户按一下暂停不该顺带编译音频 tap 或申请音频权限（也就不该起 now-playing 轮询）。
        const result = await controlAction(action)
        if (!result || result.ok !== true) {
          return toolError(new Error(
            `media control failed for "${action}": ${(result && result.error) || 'unavailable'}`,
          ))
        }
        return ok(`sent ${action} via ${result.backend}`, { ok: true, action, backend: result.backend })
      })
    },
},

]

export const name = 'agh-plugin-wallpaper-engine-media-bridge'
export const inject = ['tools', 'skills']

export const main = {
  name,
  inject,
  apply(ctx) {
    for (const tool of tools) ctx.tools.register(tool)
    if (ctx.skills && typeof ctx.skills.register === 'function') {
      ctx.skills.register({
        name: 'wallpaper-engine-media-bridge',
        description: 'How to read the machine media state (now playing, audio spectrum) and drive playback through the wallpaper engine media bridge tools.',
        body: readFileSync(SKILL_PATH, 'utf8'),
      })
    }
  },
}

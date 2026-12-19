// 本机 mnemon CLI 调用层。
//
// 来源包把长期记忆交给独立的 `mnemon` 可执行文件：记忆引擎是确定性计算
// （存储、图索引、检索、衰减），宿主 LLM 只做判断。插件侧不内嵌任何
// 模型或密钥，只负责以参数数组方式调用本机 CLI，并把结构化 JSON 输出
// 原样带回；CLI 缺失、超时或非零退出时返回可读错误文本。
//
// 这里刻意不使用 shell：所有用户输入都作为独立 argv 传递，避免拼接注入。
import { spawn } from 'node:child_process'
import process from 'node:process'

export const INSTALL_GUIDANCE =
  '未找到 mnemon 可执行文件。请先安装：npm install --global @mnemon-dev/mnemon，'
  + '或从源码构建（go build -o mnemon .）后把 binaryPath 指向其绝对路径，'
  + '并确认当前进程 PATH 可见。安装后用 `mnemon status` 验证。'

const DEFAULT_TIMEOUT_MS = 20_000
const MAX_OUTPUT_CHARS = 200_000

/** 解析配置，异常值回退默认，绝不抛错。 */
export function resolveConfig(input = {}) {
  const source = input && typeof input === 'object' ? input : {}
  const positive = (value, fallback) =>
    Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback
  return {
    binaryPath: typeof source.binaryPath === 'string' && source.binaryPath.trim()
      ? source.binaryPath.trim()
      : 'mnemon',
    dataDir: typeof source.dataDir === 'string' && source.dataDir.trim() ? source.dataDir.trim() : '',
    store: typeof source.store === 'string' && source.store.trim() ? source.store.trim() : '',
    timeoutMs: positive(source.timeoutMs, DEFAULT_TIMEOUT_MS),
  }
}

/**
 * 运行 mnemon 子命令。
 * @returns {Promise<{ok: boolean, code: number|null, stdout: string, stderr: string, error?: string}>}
 */
export function runMnemon(args, options = {}) {
  const config = resolveConfig(options.config)
  const env = { ...process.env }
  if (config.dataDir) env.MNEMON_DATA_DIR = config.dataDir
  if (config.store) env.MNEMON_STORE = config.store
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.trunc(options.timeoutMs)
    : config.timeoutMs

  const argv = Array.isArray(options.globalArgs) ? [...options.globalArgs, ...args] : args

  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false

    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    let child
    try {
      child = spawn(config.binaryPath, argv, {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (err) {
      finish({ ok: false, code: null, stdout: '', stderr: '', error: `启动 mnemon 失败：${err.message}` })
      return
    }

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {}
    }, timeoutMs)

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_OUTPUT_CHARS) {
        stdout += chunk.toString('utf8').slice(0, MAX_OUTPUT_CHARS - stdout.length)
      }
    })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_OUTPUT_CHARS) {
        stderr += chunk.toString('utf8').slice(0, MAX_OUTPUT_CHARS - stderr.length)
      }
    })

    child.on('error', (err) => {
      if (err && err.code === 'ENOENT') {
        // 二进制缺失不是调用失败：调用方据此切换到内置记忆引擎。
        finish({ ok: false, missingBinary: true, code: null, stdout, stderr, error: INSTALL_GUIDANCE })
        return
      }
      finish({ ok: false, code: null, stdout, stderr, error: `调用 mnemon 失败：${err.message}` })
    })

    child.on('close', (code) => {
      if (timedOut) {
        finish({
          ok: false,
          code,
          stdout,
          stderr,
          error: `mnemon 在 ${timeoutMs}ms 内未完成，已终止；可传更大 timeoutMs 重试。`,
        })
        return
      }
      const ok = code === 0
      finish({
        ok,
        code,
        stdout,
        stderr,
        error: ok ? undefined : `mnemon 退出码 ${code}${stderr ? `：${truncate(stderr.trim(), 2000)}` : ''}`,
      })
    })
  })
}

/** 把子进程结果渲染成工具文本；成功优先用 stdout，失败带上可读原因。 */
export function renderResult(result) {
  const body = (result.stdout || '').trim()
  if (result.ok) {
    return { text: body || '(mnemon 未输出内容)', isError: false }
  }
  const detail = result.error || (result.stderr || '').trim() || '未知错误'
  const extra = body ? `\n输出：${body}` : ''
  return { text: `${detail}${extra}`, isError: true }
}

export function truncate(text, max) {
  if (typeof text !== 'string') return ''
  return text.length > max ? `${text.slice(0, max)}…（已截断）` : text
}

/** 解析可选 JSON 输出，失败时返回 null，供工具做友好降级。 */
export function tryParseJson(text) {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

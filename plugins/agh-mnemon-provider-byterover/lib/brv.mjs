// ByteRover brv CLI 调用层：把 source/src/cli.ts 与 source/src/driver.ts 的
// 进程解析、工作目录解析、超时与输出裁剪逻辑等价地搬到 AGH 插件内。
// 本文件不含任何宿主专有概念，只是对本机 brv 可执行文件的调用与解析。
import { spawn } from 'node:child_process'
import { readFileSync, realpathSync, statSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'

export const INSTALL_GUIDANCE =
  '未找到 ByteRover 的 brv 可执行文件。请先安装 byterover-cli（npm install -g byterover-cli），'
  + '或把 cliPath 指向 brv 的绝对路径，并确认当前进程的 PATH / PNPM_HOME 能看到它。'

const CMD_DP0_PREFIX = /^%(?:dp0%\/|~dp0\/?)/i
const MAX_CMD_HOPS = 2
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024

function isFile(path) {
  try {
    return statSync(path).isFile()
  }
  catch {
    return false
  }
}

function pathEntry(env) {
  const hit = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')
  return hit?.[1] ?? ''
}

function envDirectory(env, name) {
  const hit = Object.entries(env).find(([key]) => key.toUpperCase() === name)
  const value = hit?.[1]?.trim().replace(/^"(.*)"$/, '$1')
  return value !== undefined && isAbsolute(value) ? value : undefined
}

function* searchDirectories(env) {
  yield* pathEntry(env).split(';')
  const pnpm = envDirectory(env, 'PNPM_HOME')
  const local = envDirectory(env, 'LOCALAPPDATA') ?? join(homedir(), 'AppData', 'Local')
  const roaming = envDirectory(env, 'APPDATA') ?? join(homedir(), 'AppData', 'Roaming')
  yield* [
    pnpm,
    pnpm === undefined ? undefined : join(pnpm, 'bin'),
    envDirectory(env, 'NVM_SYMLINK'),
    join(local, 'pnpm'),
    join(local, 'pnpm', 'bin'),
    join(roaming, 'npm'),
    join(local, 'Yarn', 'bin'),
  ].filter(value => value !== undefined)
}

function collectLaunchers(command, depth, visited, launchers) {
  let key = command
  try {
    key = realpathSync(command)
  }
  catch {}
  if (visited.has(key)) return
  visited.add(key)
  let shim
  try {
    shim = readFileSync(command, 'utf8')
  }
  catch {
    return
  }
  for (const match of shim.replaceAll('\\', '/').matchAll(/"([^"\r\n]+)"/g)) {
    let target = match[1]
    if (target === undefined) continue
    if (CMD_DP0_PREFIX.test(target)) target = target.replace(CMD_DP0_PREFIX, '')
    else if (!isAbsolute(target)) continue
    if (target.includes('%')) continue
    if (target.endsWith('/bin/run.js')) {
      const launcher = resolve(dirname(command), target)
      try {
        const pkg = JSON.parse(readFileSync(join(dirname(dirname(launcher)), 'package.json'), 'utf8'))
        const bin = pkg.bin?.brv
        if (pkg.name === 'byterover-cli' && typeof bin === 'string'
          && bin.replace(/^\.\//, '') === 'bin/run.js' && isFile(launcher)) {
          launchers.add(realpathSync(launcher))
        }
      }
      catch {}
      continue
    }
    if (depth < MAX_CMD_HOPS && /\.cmd$/i.test(target)) {
      collectLaunchers(resolve(dirname(command), target), depth + 1, visited, launchers)
    }
  }
}

function byteRoverLauncher(command) {
  const launchers = new Set()
  collectLaunchers(command, 0, new Set(), launchers)
  return launchers.size === 1 ? [...launchers][0] : undefined
}

// Windows 上 brv 常以 npm/pnpm/yarn 生成的 .cmd shim 形式存在，
// 这里把 shim 解析成 node + 真实 launcher，避免 shell 注入与转义问题。
export function resolveBrvInvocation(command, args, env, cwd = process.cwd()) {
  if (process.platform !== 'win32') return { command, args: [...args], env }
  let launcher
  // 后台调用不让 brv 自己弹更新提示，也不写自动更新日志。
  const backgroundEnv = {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => !/^(BRV_DISABLE_AUTOUPDATE|NO_UPDATE_NOTIFIER)$/i.test(key))),
    BRV_DISABLE_AUTOUPDATE: '1',
    NO_UPDATE_NOTIFIER: '1',
  }
  if (/^brv(?:\.cmd)?$/i.test(command)) {
    let found
    let deferred
    for (const directory of searchDirectories(env)) {
      if (directory === '') continue
      const root = directory.replace(/^"(.*)"$/, '$1')
      for (const name of /\.cmd$/i.test(command) ? ['brv.cmd'] : ['brv.exe', 'brv.cmd']) {
        const candidate = resolve(cwd, root, name)
        if (!isFile(candidate)) continue
        if (name === 'brv.exe' && envDirectory(env, 'NVM_SYMLINK') !== undefined
          && candidate.toLowerCase().startsWith(envDirectory(env, 'NVM_SYMLINK').toLowerCase())) {
          deferred ??= candidate
          continue
        }
        if (name === 'brv.cmd') {
          launcher = byteRoverLauncher(candidate)
          if (launcher === undefined) continue
        }
        found = candidate
        break
      }
      if (found !== undefined) break
    }
    found ??= deferred
    if (found === undefined) throw new Error(INSTALL_GUIDANCE)
    command = found
  }
  if (!/\.cmd$/i.test(command)) return { command, args: [...args], env: backgroundEnv }
  launcher ??= byteRoverLauncher(resolve(cwd, command))
  if (launcher === undefined) {
    throw new Error(`cliPath 不是可识别的 npm/pnpm/yarn brv.cmd 启动器。${INSTALL_GUIDANCE}`)
  }
  const inherited = Object.fromEntries(Object.entries(backgroundEnv).filter(([key]) => key.toUpperCase() !== 'ELECTRON_RUN_AS_NODE'))
  return { command: process.execPath, args: [launcher, ...args], env: { ...inherited, ELECTRON_RUN_AS_NODE: '1' } }
}

function resolveDirectory(configured, defaultDirectory) {
  const value = String(configured ?? '').trim()
  if (value === '') return defaultDirectory
  return isAbsolute(value) ? value : resolve(defaultDirectory, value)
}

// 与 source 的 discover/run 等价：显式配置优先，其次回落到插件数据目录下的默认知识目录。
export function resolveKnowledgeDirectory({ workingDirectory, defaultDirectory } = {}) {
  const fallback = resolve(projectStateDirectory(), 'byterover', 'default')
  const withDefault = resolveDirectory(defaultDirectory, fallback)
  return resolveDirectory(workingDirectory, withDefault)
}

export function projectStateDirectory() {
  const explicit = process.env.AGH_HOME
  if (typeof explicit === 'string' && explicit.trim() !== '') {
    return resolve(explicit.trim(), 'state')
  }
  const xdg = process.env.XDG_STATE_HOME
  if (typeof xdg === 'string' && xdg.trim() !== '') return resolve(xdg.trim(), 'agh')
  return join(homedir(), '.agh', 'state')
}

function trimToBytes(text, limit) {
  if (limit <= 0) return ''
  if (text.length <= limit) return text
  return text.slice(0, limit)
}

function killTree(child) {
  try {
    child.kill('SIGKILL')
  }
  catch {}
}

// 单次 brv 调用：固定超时、限制输出体积、失败时返回可读文本而不是抛出未捕获异常。
export function runBrv({
  command,
  args,
  cwd,
  env = process.env,
  timeoutMs = 15_000,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  apiKey,
  signal,
}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const childEnv = { ...env }
    const key = String(apiKey ?? '').trim()
    if (key !== '') childEnv.BRV_API_KEY = key
    else delete childEnv.BRV_API_KEY

    let invocation
    try {
      invocation = resolveBrvInvocation(String(command ?? 'brv'), args, childEnv, cwd)
    }
    catch (error) {
      rejectPromise(error)
      return
    }

    let stdout = ''
    let stderr = ''
    let settled = false
    let child
    try {
      child = spawn(invocation.command, invocation.args, {
        cwd,
        env: invocation.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    }
    catch (error) {
      rejectPromise(new Error(`无法启动 brv（${invocation.command}）：${error instanceof Error ? error.message : String(error)}。${INSTALL_GUIDANCE}`))
      return
    }

    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      fn(value)
    }

    const timer = setTimeout(() => {
      killTree(child)
      finish(rejectPromise, new Error(`brv 调用超时（${String(timeoutMs)} ms）：brv ${args.join(' ')}`))
    }, Math.max(1, timeoutMs))

    const onAbort = () => {
      killTree(child)
      finish(rejectPromise, new Error('brv 调用已取消。'))
    }
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', chunk => {
      stdout = trimToBytes(stdout + chunk, maxOutputBytes)
    })
    child.stderr?.on('data', chunk => {
      stderr = trimToBytes(stderr + chunk, maxOutputBytes)
    })
    child.on('error', error => {
      finish(rejectPromise, new Error(`brv 进程启动失败：${error.message}。${INSTALL_GUIDANCE}`))
    })
    child.on('close', code => {
      finish(resolvePromise, { exitCode: code ?? 1, stdout, stderr })
    })
  })
}

export function describeKnowledgeDirectory(directory) {
  return { directory, name: basename(directory) || 'ByteRover' }
}

export function ensureKnowledgeDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return directory
}

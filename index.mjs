// agh-x-context-menu — 右键菜单里那两件只有主机进程能做的事。
//
// 上游插件（社区右键菜单插件）分成两半：
//   1. 主机侧：注册两条环回路由 —— `POST .../reveal` 在系统文件管理器里定位路径，
//      `POST .../open-url` 用系统默认浏览器打开外链；两条路由只认环回来源，只收存在的
//      绝对路径，只放行 http/https。
//   2. 浏览器侧：往宿主网页界面的右键菜单里插动作、自绘选中文字/链接/输入框菜单，
//      依赖宿主客户端运行时（模块加载器、客户端 UI 渲染包、`shell.overlay` 插槽、
//      宿主自带的右键菜单服务）。AGH 社区插件没有该客户端运行时，这一半不可移植。
//
// 因此这里保留可跨宿主复用的那一半，用 AGH 插件面（tools + skills）表达同一份能力：
//   - context_menu_target    ：把页面传来的路径按上游规则解析成 file/directory，只读；
//   - context_menu_reveal    ：在系统文件管理器里显示该路径（等价上游 /reveal）；
//   - context_menu_open_url  ：用默认浏览器打开 http/https 外链（等价上游 /open-url）。
//
// 上游“只认环回来源”的约束在 AGH 里由插件自身的调用边界承担：工具只被本机会话调用，
// 不再开监听端口；路径与外链的校验规则（长度上限、绝对路径、必须存在、协议白名单）
// 原样保留。平台启动命令的选择与上游一致：win32 用 explorer.exe / url.dll，
// darwin 用 open，其余用 xdg-open。

import { spawn } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import path, { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const Kind = Symbol.for('TypeBox.Kind')
const TypeBoxOptional = Symbol.for('TypeBox.Optional')

const baseDir = path.dirname(fileURLToPath(import.meta.url))

const MAX_URL_LENGTH = 2048
const MAX_PATH_LENGTH = 4096
const DRY_RUN_ENV = 'AGH_CONTEXT_MENU_DRY_RUN'

/** 唯一的插件导出符号（package.json 的 agnes.plugins[0].export = "main"）。 */
export const main = {
  name: 'agh-x-context-menu',
  inject: ['tools', 'skills'],
  apply(ctx) {
    for (const tool of tools) ctx.tools.register(tool)
    const body = readFileSync(path.join(baseDir, 'skills', 'context-menu-actions', 'SKILL.md'), 'utf8')
    ctx.skills.register({
      name: 'context-menu-actions',
      description: '在系统文件管理器里显示绝对路径、用默认浏览器打开 http/https 外链，并遵守上游的路径与外链校验规则。',
      body,
    })
  },
}

// ---------------------------------------------------------------- 纯函数（上游同款）

/**
 * 只放行 http/https：`javascript:`、`file:`、`data:` 一律拒掉。
 * @param {unknown} value
 * @returns {string} 规范化后的地址，不合规时为空串。
 */
export function allowedUrl(value) {
  if (typeof value !== 'string') return ''
  const raw = value.trim()
  if (raw === '' || raw.length > MAX_URL_LENGTH) return ''
  let url
  try {
    url = new URL(raw)
  } catch {
    return ''
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
  return url.toString()
}

/**
 * 只接受存在的绝对路径；返回它的类型，别的一律拒掉。
 * @param {unknown} value
 * @returns {{ path: string, kind: 'file' | 'directory' } | null}
 */
export function resolveTarget(value, cwd = process.cwd()) {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (raw === '' || raw.length > MAX_PATH_LENGTH) return null
  const absolute = isAbsolute(raw) ? raw : resolve(cwd, raw)
  try {
    const stat = statSync(absolute)
    if (stat.isDirectory()) return { path: absolute, kind: 'directory' }
    if (stat.isFile()) return { path: absolute, kind: 'file' }
  } catch {
    // 路径不存在：当作没有目标，别把错误抛给调用方。
  }
  return null
}

/**
 * 平台 → 启动命令。纯函数，上游原样保留。
 * @param {'reveal' | 'url'} action
 * @param {{ path?: string, kind?: 'file' | 'directory', url?: string }} target
 * @param {NodeJS.Platform} [platform]
 */
export function openerCommand(action, target, platform = process.platform) {
  if (action === 'url') {
    const url = target?.url ?? ''
    if (url === '') return null
    if (platform === 'win32') return { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url], fireAndForget: true }
    if (platform === 'darwin') return { command: 'open', args: [url], fireAndForget: false }
    return { command: 'xdg-open', args: [url], fireAndForget: false }
  }

  const targetPath = target?.path ?? ''
  if (targetPath === '') return null
  if (platform === 'win32') {
    // explorer 成功时也返回 1，只能当发射后不管；文件要 /select 才会在文件夹里选中。
    const args = target?.kind === 'file' ? [`/select,${targetPath}`] : [targetPath]
    return { command: 'explorer.exe', args, fireAndForget: true }
  }
  if (platform === 'darwin') return { command: 'open', args: ['-R', targetPath], fireAndForget: false }
  return { command: 'xdg-open', args: [targetPath], fireAndForget: false }
}

// ---------------------------------------------------------------- 进程启动

/**
 * 起一个分离的 GUI 进程；不阻塞调用。发射后不管的模式（explorer）只要 spawn 成功就算成功，
 * 其余按退出码判定。任何失败都只回一个结果对象，绝不抛。
 */
export function launch(spec, { dryRun = process.env[DRY_RUN_ENV] === '1' } = {}) {
  if (dryRun) return Promise.resolve({ ok: true, dryRun: true })
  return new Promise((settle) => {
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      settle(result)
    }
    let child
    try {
      child = spawn(spec.command, spec.args, { stdio: 'ignore', windowsHide: true })
    } catch (error) {
      finish({ ok: false, error: error instanceof Error ? error.message : String(error) })
      return
    }
    child.on('error', (error) => finish({ ok: false, error: error.message }))
    if (spec.fireAndForget) {
      child.unref?.()
      finish({ ok: true })
      return
    }
    child.on('exit', (code) => finish(code === 0 ? { ok: true } : { ok: false, error: `exit ${code}` }))
    child.unref?.()
  })
}

// ---------------------------------------------------------------- 结果形状

function ok(text) {
  return { content: [{ type: 'text', text }] }
}

function failed(message, hint) {
  return {
    content: [{ type: 'text', text: hint ? `${message}\n下一步：${hint}` : message }],
    isError: true,
  }
}

const str = (description, options = {}) => ({ [Kind]: 'String', type: 'string', description, ...options })
const bool = (description, options = {}) => ({ [Kind]: 'Boolean', type: 'boolean', description, ...options })
const obj = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const PATH_PROP = str('绝对路径（相对路径按当前工作目录解析）；最多 4096 字符', { minLength: 1, maxLength: 4096 })

const readMeta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
}

const localActionMeta = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
}

const externalActionMeta = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: true,
}

// ---------------------------------------------------------------- 工具

export const tools = [
  {
    name: 'context_menu_target',
    description: '按右键菜单插件的规则解析一个路径：只接受存在的文件或目录，返回绝对路径、类型、大小与修改时间。不启动任何程序。',
    parameters: obj({ path: PATH_PROP }, ['path']),
    meta: readMeta,
    async execute(args) {
      const target = resolveTarget(args?.path)
      if (!target) {
        return failed(
          `不是可用的右键目标：${String(args?.path ?? '') || '(空)'}`,
          '传入一个存在的绝对路径（文件或目录），长度不超过 4096 字符。',
        )
      }
      let stat
      try {
        stat = statSync(target.path)
      } catch (error) {
        return failed(`读取目标失败：${error instanceof Error ? error.message : String(error)}`, '确认路径仍然存在且可读。')
      }
      const lines = [
        `path: ${target.path}`,
        `kind: ${target.kind}`,
        `size: ${stat.size}`,
        `modified: ${new Date(stat.mtimeMs).toISOString()}`,
      ]
      return ok(lines.join('\n'))
    },
  },
  {
    name: 'context_menu_reveal',
    description: '在系统文件管理器里显示一个路径：目录直接打开，文件在所在文件夹中被选中。等价于上游右键菜单的「在文件夹显示」。',
    parameters: obj({ path: PATH_PROP }, ['path']),
    meta: localActionMeta,
    async execute(args) {
      const target = resolveTarget(args?.path)
      if (!target) {
        return failed(
          `无法在文件夹中显示：${String(args?.path ?? '') || '(空)'} 不是存在的绝对路径。`,
          '先确认路径存在（可用 context_menu_target 校验），再重试。',
        )
      }
      const spec = openerCommand('reveal', target)
      if (!spec) return failed('没有可用的文件管理器启动命令。', '确认当前平台（win32/darwin/linux）与 PATH 中的打开命令。')
      const outcome = await launch(spec)
      if (!outcome.ok) {
        return failed(
          `启动 ${spec.command} 失败：${outcome.error ?? '未知错误'}`,
          process.platform === 'linux' ? '安装 xdg-utils（提供 xdg-open），或在有图形会话的环境里重试。' : '确认系统默认文件管理器可用。',
        )
      }
      return ok(
        [
          `revealed: ${target.path}`,
          `kind: ${target.kind}`,
          `opener: ${spec.command} ${spec.args.join(' ')}`,
          outcome.dryRun ? 'dry-run: 未真正启动进程' : '已交给系统文件管理器',
        ].join('\n'),
      )
    },
  },
  {
    name: 'context_menu_open_url',
    description: '用系统默认浏览器打开一个外链。只放行 http/https（长度不超过 2048 字符），javascript:/file:/data: 等协议一律拒绝。',
    parameters: obj({ url: str('要打开的外链，必须是 http/https', { minLength: 1, maxLength: 2048 }) }, ['url']),
    meta: externalActionMeta,
    async execute(args) {
      const url = allowedUrl(args?.url)
      if (url === '') {
        return failed(
          `不是可打开的外链：${String(args?.url ?? '') || '(空)'}`,
          '只接受 http/https 开头的绝对地址，长度不超过 2048 字符。',
        )
      }
      const spec = openerCommand('url', { url })
      if (!spec) return failed('没有可用的浏览器启动命令。', '确认当前平台与 PATH 中的打开命令。')
      const outcome = await launch(spec)
      if (!outcome.ok) {
        return failed(
          `启动 ${spec.command} 失败：${outcome.error ?? '未知错误'}`,
          process.platform === 'linux' ? '安装 xdg-utils（提供 xdg-open），或在有图形会话的环境里重试。' : '确认系统默认浏览器可用。',
        )
      }
      return ok(
        [
          `opened: ${url}`,
          `opener: ${spec.command} ${spec.args.join(' ')}`,
          outcome.dryRun ? 'dry-run: 未真正启动进程' : '已交给系统默认浏览器',
        ].join('\n'),
      )
    },
  },
]

export default main

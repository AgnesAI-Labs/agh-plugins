import { lstat, open, readFile, rm, stat } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  DEFAULT_IMAGE_TIMEOUT_MS,
  OilApiError,
  readOilImagePreference,
  readOilToken,
  requestOilApi,
  sanitizeErrorDetail,
} from './oil-api.mjs'
import { clampTimeout, ensureDir, resolveInside } from './util.mjs'

const LOCAL_SIZE = { '1k': '1024x1024', '2k': '2048x2048', '4k': '3840x2160' }
const MIME_BY_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }
const EXT_BY_MIME = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' }

async function isFile(file) {
  try {
    return (await stat(file)).isFile()
  } catch {
    return false
  }
}

export async function resolveImageGenScript({ cwd = process.cwd(), imageGenScript } = {}) {
  const explicit = String(imageGenScript || '').trim() || String(process.env.OIL_UI_IMAGE_GEN_SCRIPT || '').trim()
  if (explicit) {
    const resolved = path.resolve(cwd, explicit)
    if (await isFile(resolved)) return resolved
  }
  const roots = []
  if (process.env.AGH_HOME) roots.push(process.env.AGH_HOME)
  roots.push(path.join(homedir(), '.agh'), path.join(cwd, '.agh'), cwd, path.join(cwd, 'skills'))
  for (const root of [...new Set(roots)]) {
    for (const script of [
      path.join(root, 'skills', 'image-gen', 'scripts', 'image_gen.py'),
      path.join(root, 'image-gen', 'scripts', 'image_gen.py'),
      path.join(root, 'scripts', 'image_gen.py'),
    ]) {
      if (await isFile(script)) return script
    }
  }
  return null
}

function runCommand(command, args, cwd, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const kill = () => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM')
        else child.kill('SIGTERM')
      } catch {}
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, timeoutMs)
    const abort = () => kill()
    signal?.addEventListener('abort', abort, { once: true })
    child.stdout.on('data', (chunk) => (stdout += chunk.toString()))
    child.stderr.on('data', (chunk) => (stderr += chunk.toString()))
    child.on('error', (error) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (timedOut) stderr += `\n生图脚本超时（${timeoutMs}ms）`
      resolve({ ok: code === 0 && !timedOut, code, stdout, stderr, timedOut })
    })
  })
}

export async function generateImage(workspace, input, signal) {
  if (typeof input.prompt !== 'string' || !input.prompt.trim()) throw new Error('prompt 不能为空')
  const images = Array.isArray(input.images) ? input.images : []
  if (images.some((p) => typeof p !== 'string' || !p.trim())) throw new Error('images 必须是工作区内的图片路径')
  if (images.length > 16) throw new Error('最多支持 16 张参考图')
  const mode = input.mode ?? (images.length ? 'edit' : 'generate')
  if (!['generate', 'edit'].includes(mode)) throw new Error('mode 必须是 generate 或 edit')
  if (mode === 'edit' && images.length === 0) throw new Error('edit 模式需要 1–16 张参考图')
  if (mode === 'generate' && images.length > 0) throw new Error('有参考图时请使用 edit 模式')

  const script = await resolveImageGenScript({ cwd: workspace, imageGenScript: input.imageGenScript })
  const token = await readOilToken()
  if (!script && !token) {
    return {
      ok: false,
      outputFiles: [],
      reason: 'no_image_tool',
      agentInstruction:
        '没有可用的生图工具。可运行 `npx github:oil-oil/oil-cli login` 登录 oiloil 并充值，或配置本机 image-gen 脚本（环境变量 OIL_UI_IMAGE_GEN_SCRIPT）。任务可继续。',
    }
  }
  if (script) {
    const local = await localImage(workspace, input, mode, images, script, signal)
    if (!token || (await readOilImagePreference()) !== 'oiloil' || images.length > 1 || input.model?.trim()) {
      return local
    }
    if (['insufficient_credits', 'not_logged_in', 'reference_image_too_large'].includes(local.reason)) {
      return local
    }
    return oilImage(workspace, input, mode, images, signal, token)
  }
  return oilImage(workspace, input, mode, images, signal, token)
}

async function localImage(workspace, input, mode, images, script, signal) {
  const rawSize = String(input.size ?? '1024x1024').trim()
  const size = LOCAL_SIZE[rawSize.toLowerCase()] ?? rawSize
  if (size !== 'auto' && !/^\d+x\d+$/.test(size)) throw new Error('size 必须是 auto 或 宽x高 尺寸')
  if (input.background && !['auto', 'opaque', 'transparent'].includes(input.background)) {
    throw new Error('background 必须是 auto、opaque 或 transparent')
  }
  const timeoutMs = clampTimeout(input.timeoutMs, DEFAULT_IMAGE_TIMEOUT_MS)
  let out = resolveInside(workspace, input.out, 'assets/generated.png')
  const ext = path.extname(out).toLowerCase()
  if (!MIME_BY_EXT[ext]) throw new Error('out 必须是 PNG、JPEG 或 WebP')
  if (input.background === 'transparent' && ['.jpg', '.jpeg'].includes(ext)) {
    throw new Error('透明背景需要 PNG 或 WebP 输出')
  }
  if (!input.out && input.force !== true) {
    let suffix = 1
    while (await lstat(out).then(() => true, () => false)) {
      out = resolveInside(workspace, `assets/generated-${suffix++}.png`, 'assets/generated.png')
    }
  }
  const references = []
  for (const image of images) {
    const ref = resolveInside(workspace, image)
    if (!(await isFile(ref))) throw new Error('参考图必须是本地文件')
    references.push(ref)
  }
  await ensureDir(path.dirname(out))
  const promptPath = path.join(path.dirname(out), `.prompt-${randomUUID()}.txt`)
  let created = false
  try {
    const handle = await open(promptPath, 'wx', 0o600)
    created = true
    try {
      await handle.writeFile(input.prompt)
    } finally {
      await handle.close()
    }
    const args = [script, mode, '--prompt-file', promptPath, '--out', out, '--size', size, '--json']
    if (input.background) args.push('--background', input.background)
    if (input.model) args.push('--model', String(input.model).trim())
    if (input.force === true) args.push('--force')
    for (const ref of references) args.push('--image', ref)
    const result = await runCommand('python3', args, workspace, timeoutMs, signal)
    let data = null
    try {
      const parsed = JSON.parse(result.stdout)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed
    } catch {
      data = null
    }
    const outputFiles = []
    const reported = []
    for (const value of [data?.files, data?.outputs, data?.outputFiles]) if (Array.isArray(value)) reported.push(...value)
    for (const key of ['saved', 'path', 'out', 'output']) if (typeof data?.[key] === 'string') reported.push(data[key])
    if (!reported.length && result.ok) reported.push(out)
    for (const entry of reported) {
      const raw = typeof entry === 'string' ? entry : entry?.path ?? entry?.saved ?? entry?.file
      if (typeof raw !== 'string') continue
      const file = resolveInside(workspace, raw)
      if (await isFile(file) && !outputFiles.includes(file)) outputFiles.push(file)
    }
    return {
      ok: result.ok && outputFiles.length > 0,
      source: 'image-gen',
      mode,
      outputFiles,
      size,
      model: typeof data?.model === 'string' ? data.model : (input.model ?? null),
      stderr: result.stderr.slice(0, 2000),
      agentInstruction: result.ok ? null : `本机 image-gen 未返回图片：${(result.stderr || '未知错误').slice(0, 300)}`,
    }
  } finally {
    if (created) await rm(promptPath, { force: true })
  }
}

async function oilImage(workspace, input, mode, images, signal, resolvedToken) {
  const token = resolvedToken ?? (await readOilToken())
  if (!token) {
    return {
      ok: false,
      outputFiles: [],
      reason: 'not_logged_in',
      agentInstruction: '未登录 oiloil。可运行 `npx github:oil-oil/oil-cli login` 后重试；任务可继续。',
    }
  }
  if (images.length > 1) {
    return {
      ok: false,
      outputFiles: [],
      reason: 'unsupported_reference_count',
      agentInstruction: 'oiloil 一次只支持一张参考图；请选一张重试，或继续其他任务。',
    }
  }
  if (input.model?.trim()) {
    return {
      ok: false,
      outputFiles: [],
      reason: 'unsupported_model_option',
      agentInstruction: 'oiloil 生图不支持指定模型；去掉 model 后重试。',
    }
  }
  const requestedSize = String(input.size ?? '1K').trim()
  const upper = requestedSize.toUpperCase()
  const size = requestedSize === 'auto' ? '1K' : ['1K', '2K', '4K'].includes(upper) ? upper : requestedSize
  if (!['1K', '2K', '4K'].includes(size) && !/^\d{3,4}x\d{3,4}$/.test(size)) {
    throw new Error('size 必须是 1K、2K、4K 或支持的 宽x高 尺寸')
  }
  const timeoutMs = clampTimeout(input.timeoutMs, DEFAULT_IMAGE_TIMEOUT_MS)
  let referenceImage
  if (images.length === 1) {
    const ref = resolveInside(workspace, images[0])
    const info = await stat(ref)
    if (!info.isFile()) throw new Error('参考图必须是本地文件')
    if (info.size > 2 * 1024 * 1024) {
      return {
        ok: false,
        outputFiles: [],
        reason: 'reference_image_too_large',
        agentInstruction: 'oiloil 参考图上限 2 MiB；请缩小后重试，或去掉参考图。',
      }
    }
    const mime = MIME_BY_EXT[path.extname(ref).toLowerCase()]
    if (!mime) throw new Error('参考图必须是 PNG、JPEG 或 WebP')
    referenceImage = `data:${mime};base64,${(await readFile(ref)).toString('base64')}`
  }
  const explicit = Boolean(input.out)
  const requested = resolveInside(workspace, input.out, 'assets/generated.png')
  if (explicit && !MIME_BY_EXT[path.extname(requested).toLowerCase()]) {
    throw new Error('out 必须是 PNG、JPEG 或 WebP')
  }
  if (explicit && input.force !== true && (await lstat(requested).then(() => true, () => false))) {
    throw new Error('输出已存在；需要覆盖时传 force=true')
  }
  await ensureDir(path.dirname(requested))
  const prompt =
    input.background === 'transparent' && !/transparent|透明/i.test(input.prompt)
      ? `${input.prompt}\n请使用透明背景。`
      : input.prompt
  const idempotencyKey = randomUUID()
  let result
  try {
    result = await requestOilApi('/images', {
      method: 'POST',
      body: {
        prompt,
        size,
        quality: 'medium',
        ...(input.background && input.background !== 'auto' ? { background: input.background } : {}),
        ...(referenceImage ? { reference_image: referenceImage } : {}),
      },
      idempotencyKey,
      timeoutMs,
      signal,
      token,
    })
  } catch (error) {
    if (error instanceof OilApiError && error.status === 402) {
      return {
        ok: false,
        outputFiles: [],
        reason: 'insufficient_credits',
        agentInstruction: 'oiloil 余额不足，本次未开始；可在 https://ui.oiloil.org/account 充值后重试。任务可继续。',
      }
    }
    if (error instanceof OilApiError && error.status === 401) {
      return {
        ok: false,
        outputFiles: [],
        reason: 'not_logged_in',
        agentInstruction: 'oiloil 登录已失效；可重新登录或配置本机 image-gen。任务可继续。',
      }
    }
    if (error instanceof OilApiError && error.status === 429) {
      return {
        ok: false,
        outputFiles: [],
        reason: 'rate_limited',
        agentInstruction: `oiloil 请求受限（HTTP 429）${error.retryAfter ? `，建议 ${error.retryAfter}s 后重试` : ''}，本次未扣费。`,
      }
    }
    if (error instanceof OilApiError && error.status >= 500) {
      return {
        ok: false,
        outputFiles: [],
        reason: 'uncertain_status',
        idempotencyKey,
        agentInstruction: `oiloil 响应异常（HTTP ${error.status}），无法确认是否扣费。幂等键：${idempotencyKey}；请先到 https://ui.oiloil.org/account/?tab=images 核对，不要直接重生成。`,
      }
    }
    if (!(error instanceof OilApiError)) {
      return {
        ok: false,
        outputFiles: [],
        reason: 'uncertain_status',
        idempotencyKey,
        agentInstruction: `连接 oiloil 失败或超时，无法确认是否扣费。幂等键：${idempotencyKey}；请先核对记录。`,
      }
    }
    throw error
  }
  const ext = EXT_BY_MIME[result.image?.mime_type]
  if (!ext || typeof result.image.data !== 'string') throw new Error('Oil API 返回了不支持的图片格式')
  const bytes = Buffer.from(result.image.data, 'base64')
  if (!bytes.length) throw new Error('Oil API 返回了空图片')
  let target = requested
  if (explicit) {
    if (MIME_BY_EXT[path.extname(requested).toLowerCase()] !== result.image.mime_type) {
      target = path.join(path.dirname(requested), `${path.basename(requested, path.extname(requested))}${ext}`)
    }
  } else {
    target = resolveInside(workspace, `assets/generated${ext}`)
  }
  const overwrite = input.force === true && (!explicit || target === requested)
  let suffix = 1
  for (;;) {
    try {
      const handle = await open(target, overwrite ? 'w' : 'wx', 0o644)
      try {
        await handle.writeFile(bytes)
      } finally {
        await handle.close()
      }
      break
    } catch (error) {
      if (error.code !== 'EEXIST' || overwrite) throw error
      target = path.join(path.dirname(target), `${path.basename(target, path.extname(target))}-${suffix++}${ext}`)
    }
  }
  const credits = result.usage?.credits
  const balance = result.usage?.balance
  return {
    ok: true,
    source: 'oiloil',
    mode,
    size: result.size,
    outputFiles: [target],
    usage: result.usage,
    agentInstruction:
      typeof credits === 'number' && typeof balance === 'number'
        ? `本次生图扣除 ${credits} 积分，剩余 ${balance} 积分。图片已保存到 ${target}。`
        : `图片已保存到 ${target}。`,
  }
}

export { sanitizeErrorDetail }

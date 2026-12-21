import { copyFile, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { clampTimeout, resolveInside, stringList, toPosix } from './util.mjs'

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// 上游把截图引擎放在内置 Skill 的 scripts/ 里；本端口原样复用，避免另写一份更弱的实现。
const SHOOT_SCRIPT = path.join(pluginRoot, 'skills', 'oil-ui', 'scripts', 'shoot.mjs')

function validateSizeToken(raw) {
  const tokens = String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (!tokens.length) throw new Error('viewport/size 必须是 desktop、mobile、phone 或 宽x高')
  for (const token of tokens) {
    if (['desktop', 'mobile', 'phone'].includes(token.toLowerCase())) continue
    const m = /^(\d+)[xX](\d+)(?::full)?$/.exec(token)
    if (!m || ![m[1], m[2]].every((n) => Number(n) > 0 && Number(n) <= 16384)) {
      throw new Error('viewport/size 必须是 desktop、mobile、phone 或 宽x高（1..16384）')
    }
  }
  return tokens.map((token) => token.toLowerCase()).join(',')
}

function truthy(value) {
  return value !== undefined && value !== false && value !== 'false' && value !== '0' && value !== ''
}

async function runScript(script, args, cwd, timeoutMs, signal) {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    child.stdout.on('data', (chunk) => (stdout += chunk.toString()))
    child.stderr.on('data', (chunk) => (stderr += chunk.toString()))
    const finish = (ok) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ ok, stdout, stderr, exitCode: child.exitCode })
    }
    const onAbort = () => {
      child.kill('SIGKILL')
      finish(false)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(false)
    }, timeoutMs)
    timer.unref?.()
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => finish(code === 0))
  })
}

async function collectFiles(directory, prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const paths = []
  for (const item of entries) {
    if (item.name.startsWith('.')) continue
    const name = prefix + item.name
    if (item.isDirectory()) paths.push(...(await collectFiles(path.join(directory, item.name), `${name}/`)))
    else paths.push(name)
  }
  return paths.sort()
}

/**
 * 复现上游 DesignWorkbench.shoot：把 mode=shot/compare/evidence 与全部参数映射为
 * 内置 shoot.mjs 的命令行参数，跑完后把产物整理到用户指定的 out。
 */
export async function shoot(workspace, input = {}, signal) {
  const mode = input.mode ?? (input.evidence ? 'evidence' : input.compare || input.before ? 'compare' : 'shot')
  if (!['shot', 'compare', 'evidence'].includes(mode)) {
    throw new Error('mode 必须是 shot、compare 或 evidence')
  }
  const timeoutMs = clampTimeout(input.timeoutMs, 900_000)
  const sizeStr = validateSizeToken(input.size ?? input.viewport ?? '1440x900')

  if (input.crop !== undefined && !input.stitch?.length) throw new Error('crop 需要同时提供 stitch 输入')
  if (input.waitMs !== undefined && (!Number.isInteger(input.waitMs) || input.waitMs < 0 || input.waitMs > 120_000)) {
    throw new Error('waitMs 必须在 0–120000 之间')
  }
  if (input.holdMs !== undefined && (!Number.isInteger(input.holdMs) || input.holdMs < 0 || input.holdMs > 120_000)) {
    throw new Error('holdMs 必须在 0–120000 之间')
  }
  if (input.selector !== undefined && (!String(input.selector).trim() || /[\r\n;]/.test(input.selector))) {
    throw new Error('selector 必须是单个非空选择器')
  }
  const compareRef = input.compare ?? input.before
  if (mode === 'compare' && !compareRef && !input.stitch?.length) {
    throw new Error('compare 需要 compare（或 before）参考图')
  }

  const localFile = async (value) => {
    const resolved = resolveInside(workspace, value)
    if (!(await stat(resolved)).isFile()) throw new Error(`输入必须是已存在的本地文件：${value}`)
    return resolved
  }

  const args = []
  let multiOutput = false
  let batchTargets = false
  if (input.stitch?.length) {
    multiOutput = true
    for (const item of input.stitch) {
      if (typeof item === 'string') {
        args.push('--stitch', await localFile(item))
      } else {
        args.push('--stitch', await localFile(item.path))
        if (item.label) args.push('--label', item.label)
        if (item.matchWidth !== undefined) args.push('--match-width', String(item.matchWidth))
        if (item.scale !== undefined) args.push('--scale', String(item.scale))
      }
    }
    if (input.crop !== undefined) args.push('--crop', input.crop)
    if (input.dryRun) args.push('--dry-run')
    if (input.columns !== undefined) args.push('--columns', String(input.columns))
  } else if (mode === 'compare' && compareRef && input.after) {
    multiOutput = true
    args.push('--stitch', await localFile(compareRef), '--label', 'Before', '--stitch', await localFile(input.after), '--label', 'After')
    if (input.columns !== undefined) args.push('--columns', String(input.columns))
  } else {
    const rawTarget = Array.isArray(input.target) ? input.target : String(input.target ?? 'index.html').trim()
    const rawTargets = Array.isArray(rawTarget)
      ? rawTarget
      : !/^https?:\/\//i.test(rawTarget) && rawTarget.split(',').every((p) => /\.html?$/i.test(p.trim()))
        ? rawTarget.split(',')
        : [rawTarget]
    if (!rawTargets.length) throw new Error('请提供 target HTML 文件或 URL')
    batchTargets = rawTargets.length > 1
    for (const item of rawTargets) {
      const trimmed = String(item).trim()
      if (!trimmed) throw new Error('请提供 target HTML 文件或 URL')
      if (/^https?:\/\//i.test(trimmed)) {
        const url = new URL(trimmed)
        if (url.username || url.password) throw new Error('目标 URL 不能包含凭据')
        args.push(trimmed)
        continue
      }
      const match = /^([^?#]*)(.*)$/.exec(trimmed)
      const filePart = match?.[1] || 'index.html'
      const suffix = match?.[2] || ''
      const resolvedTarget = resolveInside(workspace, filePart)
      const targetStat = await stat(resolvedTarget).catch(() => null)
      if (!targetStat) throw new Error(`目标文件不存在：${filePart}`)
      if (targetStat.isDirectory()) batchTargets = true
      args.push(`${resolvedTarget}${suffix}`)
    }
    args.push('--size', sizeStr)
    if (mode === 'compare' && compareRef) args.push('--compare', await localFile(compareRef))
    if (mode === 'evidence' || input.evidence) args.push('--evidence')
    const states = stringList(input.states)
    if (states.length) args.push('--states', states.join(','))
    if (input.param) args.push('--param', String(input.param).trim())
    if (input.query) args.push('--query', String(input.query).trim())
    if (input.zoom !== undefined) {
      const zoom = Array.isArray(input.zoom) ? input.zoom.join(',') : String(input.zoom)
      if (zoom.trim()) args.push('--zoom', zoom.trim())
    }
    if (input.fullPage) args.push('--full')
    if (input.thumb) args.push('--thumb')
    if (input.mask) args.push('--mask')
    if (input.sheet) args.push('--sheet')
    if (input.noSheet) args.push('--no-sheet')
    if (input.mark) args.push('--mark', input.mark)
    if (input.steps !== undefined) {
      const groups = Array.isArray(input.steps) ? input.steps : [input.steps]
      for (const group of groups) if (typeof group === 'string' && group.trim()) args.push('--steps', group.trim())
    }
    if (input.selector) args.push('--selector', String(input.selector).trim())
    if (truthy(input.record)) args.push('--record')
    if (input.entry) args.push('--entry')
    if (input.holdMs !== undefined) args.push('--hold', String(input.holdMs))
    if (truthy(input.motion)) args.push('--motion')
    if (input.frames !== undefined) args.push('--frames', String(input.frames))
    if (input.columns !== undefined) args.push('--columns', String(input.columns))
    if (input.waitMs !== undefined) args.push('--wait', String(input.waitMs))
    if (input.timeoutScale !== undefined) args.push('--timeout-scale', String(input.timeoutScale))
    if (input.dryRun) args.push('--dry-run')
    multiOutput =
      multiOutput ||
      batchTargets ||
      mode === 'evidence' ||
      input.evidence ||
      sizeStr.includes(',') ||
      states.length > 1 ||
      truthy(input.record) ||
      input.frames !== undefined ||
      truthy(input.motion) ||
      Boolean(input.zoom !== undefined && String(input.zoom).includes(','))
  }

  const requestedOut = input.out ?? (mode === 'evidence' ? 'evidence' : multiOutput ? 'shots' : 'shots/desktop.png')
  const outResolved = resolveInside(workspace, requestedOut)
  const isSinglePngOut = path.extname(outResolved).toLowerCase() === '.png'
  if (isSinglePngOut && multiOutput) throw new Error('多图/录屏必须传目录 out，而不是单个 PNG')
  if (isSinglePngOut) await mkdir(path.dirname(outResolved), { recursive: true })
  else {
    if (path.extname(outResolved) !== '') throw new Error('out 必须是 PNG 文件或目录路径')
    await mkdir(outResolved, { recursive: true })
  }
  const runOutDir = isSinglePngOut ? await mkdtemp(path.join(path.dirname(outResolved), '.shoot-')) : outResolved
  args.push('--out', runOutDir)

  try {
    const result = await runScript(SHOOT_SCRIPT, args, workspace, timeoutMs, signal)
    if (input.dryRun) {
      return { ok: result.ok, dryRun: true, mode, outputFiles: [], stdout: result.stdout, stderr: result.stderr }
    }
    const generated = await collectFiles(runOutDir)
    const outputFiles = []
    let stdout = result.stdout
    if (isSinglePngOut) {
      const full = generated.map((name) => path.join(runOutDir, name))
      const primary =
        full.find((p) => /-(?:compare|marked)\.png$/.test(p)) ??
        full.find((p) => path.basename(p) === 'stitch.png') ??
        full.find((p) => p.endsWith('.png'))
      if (primary) {
        await copyFile(primary, outResolved)
        outputFiles.push(outResolved)
        const stem = outResolved.slice(0, -4)
        for (const file of full) {
          if (file === primary) continue
          if (/\.(?:png|webp|jpe?g|mp4|webm|json)$/i.test(file)) {
            const dest = `${stem}-${path.basename(file)}`
            await copyFile(file, dest)
            if (/\.(?:png|webp|jpe?g|mp4|webm)$/i.test(dest)) outputFiles.push(dest)
            if (path.basename(file) === 'report.json') stdout = stdout.replace(/\breport\.json\b/g, path.basename(dest))
          }
        }
      }
    } else {
      for (const name of generated) {
        const full = path.join(runOutDir, name)
        if (/\.(?:png|webp|jpe?g|mp4|webm)$/i.test(full)) outputFiles.push(full)
      }
    }
    const domHints = stdout
      .split(/\r?\n/)
      .filter((line) => /默认做法提示|DOM|横向溢出|加载失败|控制台错误|可读性/.test(line))
    return {
      ok: result.ok && outputFiles.length > 0,
      mode,
      outputFiles,
      outputFilesRel: outputFiles.map((file) => toPosix(path.relative(workspace, file))),
      domHints,
      stdout,
      stderr: result.stderr,
      ...(input.selector ? { selectorMode: 'crop', message: '已截取 selector 对应元素的区域。' } : {}),
      ...((mode === 'compare' && input.after) || input.stitch?.length ? { comparison: 'side-by-side' } : {}),
    }
  } finally {
    if (isSinglePngOut) await rm(runOutDir, { recursive: true, force: true }).catch(() => {})
  }
}

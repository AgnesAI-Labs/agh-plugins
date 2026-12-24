import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { clampTimeout, resolveInside, stringList, toPosix } from './util.mjs'

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// 上游把素材检索与下载引擎放在内置 Skill 的 scripts/ 里；本端口原样复用，保留全部来源与联系表能力。
const CURATE_SCRIPT = path.join(pluginRoot, 'skills', 'oil-ui', 'scripts', 'curate-media.mjs')
const KNOWN_KINDS = ['all', 'texture', 'design', 'photo', 'blueprint', 'map', 'plate', 'science', 'video']
const KNOWN_SOURCES = [
  'polyhaven',
  'vam',
  'loc',
  'wellcome',
  'nasa',
  'commons',
  'met',
  'aic',
  'cleveland',
  'japan',
  'rijks',
]

function runScript(script, args, cwd, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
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
      resolve({ ok, stdout, stderr })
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

export async function media(workspace, input = {}, signal) {
  const action = input.action ?? (input.refs ? 'fetch' : 'search_and_fetch')
  if (!['search', 'preview', 'fetch', 'search_and_fetch'].includes(action)) {
    throw new Error('action 必须是 search、preview、fetch 或 search_and_fetch')
  }
  const kind = input.kind ?? 'all'
  if (!KNOWN_KINDS.includes(kind)) throw new Error(`kind 必须是：${KNOWN_KINDS.join('、')}`)
  const limit = input.limit ?? 6
  if (!Number.isInteger(limit) || limit < 1 || limit > 30) throw new Error('limit 必须在 1–30 之间')
  const use = input.use ?? 'page'
  if (!['page', 'reference', 'all'].includes(use)) throw new Error('use 必须是 page、reference 或 all')
  const sourceList = stringList(input.sources).map((s) => s.toLowerCase())
  const sources = sourceList.length ? sourceList : undefined
  if (sources?.some((s) => !KNOWN_SOURCES.includes(s))) {
    throw new Error(`sources 只能使用：${KNOWN_SOURCES.join('、')}`)
  }
  const maps = Array.isArray(input.maps) ? input.maps.join(',') : input.maps
  const timeoutMs = clampTimeout(input.timeoutMs, 900_000)

  const outputDir = resolveInside(workspace, input.dir, 'assets/media')
  await mkdir(outputDir, { recursive: true })
  const cache = resolveInside(workspace, '.curate-cache.json', '.curate-cache.json')
  const deadline = Date.now() + timeoutMs

  const run = async (args) => {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      return {
        result: { ok: false, stdout: '', stderr: '媒体操作超时' },
        data: { items: [], files: [], errors: [{ message: '媒体操作超时' }] },
      }
    }
    const result = await runScript(CURATE_SCRIPT, [...args, '--cache', cache], workspace, remaining, signal)
    let data
    try {
      const value = JSON.parse(result.stdout)
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object')
      data = value
    } catch {
      data = {
        items: [],
        files: [],
        errors: [{ message: '媒体脚本返回了无效 JSON', stdout: result.stdout, stderr: result.stderr }],
      }
      result.ok = false
    }
    return { result, data }
  }

  const normalizeRefs = (allowQuery = false) => {
    const raw = Array.isArray(input.refs)
      ? input.refs.join(',')
      : String(input.refs ?? (allowQuery ? input.query : '') ?? '')
    const cleaned = raw.trim()
    if (!cleaned) throw new Error('preview 或 fetch 需要 refs')
    return cleaned
  }

  if (action === 'preview') {
    const refs = normalizeRefs(true)
    const previewArgs = ['preview', refs, '--dir', outputDir, ...(input.sheet !== false ? ['--sheet'] : [])]
    let outFile = null
    if (input.out) {
      outFile = resolveInside(workspace, input.out)
      await mkdir(path.dirname(outFile), { recursive: true })
    }
    const previewed = await run(previewArgs)
    let sheetPath = typeof previewed.data.sheetImage === 'string' ? path.resolve(outputDir, previewed.data.sheetImage) : null
    if (outFile && !sheetPath && previewed.result.ok) throw new Error('媒体预览没有生成可复制的联系表')
    if (outFile && sheetPath && sheetPath !== outFile) {
      await copyFile(sheetPath, outFile)
      sheetPath = outFile
    }
    return {
      ok: previewed.result.ok,
      action,
      outputDir,
      sheetPath,
      items: previewed.data.items ?? [],
      errors: previewed.data.errors ?? [],
      stderr: previewed.result.stderr,
    }
  }

  if (action === 'fetch') {
    const refs = normalizeRefs()
    const fetchArgs = ['fetch', refs]
    if (input.out) {
      const outFile = resolveInside(workspace, input.out)
      await mkdir(path.dirname(outFile), { recursive: true })
      fetchArgs.push('--out', outFile)
    } else {
      fetchArgs.push('--dir', outputDir)
    }
    if (input.sheet !== false && !input.out) fetchArgs.push('--sheet')
    if (maps) fetchArgs.push('--maps', maps)
    if (input.resolution) fetchArgs.push('--resolution', input.resolution)
    if (input.videoSize) fetchArgs.push('--video-size', input.videoSize)
    if (input.note) fetchArgs.push('--note', input.note)
    const fetched = await run(fetchArgs)
    const downloaded = Array.isArray(fetched.data.files) ? fetched.data.files : []
    return {
      ok: fetched.result.ok,
      action,
      count: downloaded.length,
      outputDir,
      sheetPath: typeof fetched.data.sheetImage === 'string' ? path.resolve(outputDir, fetched.data.sheetImage) : null,
      items: downloaded,
      errors: fetched.data.errors ?? [],
      stderr: fetched.result.stderr,
    }
  }

  if (typeof input.query !== 'string' || !input.query.trim() || input.query.trim().startsWith('-')) {
    throw new Error('query 必须是非空的检索词')
  }
  const searchArgs = [
    'search',
    input.query.trim(),
    '--kind',
    kind,
    '--dir',
    outputDir,
    '--use',
    use === 'page' ? 'page' : 'all',
    '--limit',
    String(sources || use === 'reference' ? 30 : limit),
  ]
  if (input.refresh) searchArgs.push('--refresh')
  if (action === 'search' && input.sheet) searchArgs.push('--sheet')

  const search = await run(searchArgs)
  let items = Array.isArray(search.data.items) ? search.data.items : []
  items = items
    .filter(
      (item) =>
        (use !== 'reference' || item.use === 'reference') &&
        (!sources || sources.includes(String(item.provider).toLowerCase())),
    )
    .slice(0, limit)

  if (action === 'search' || !items.length) {
    return {
      ok: search.result.ok,
      action,
      count: items.length,
      outputDir,
      sheetPath: typeof search.data.sheetImage === 'string' ? path.resolve(outputDir, search.data.sheetImage) : null,
      items,
      errors: search.data.errors ?? [],
      stderr: search.result.stderr,
    }
  }

  const refs = items.map((item) => String(item.ref ?? item.id))
  if (refs.some((ref) => !/^[A-Z]\d+$/.test(ref))) throw new Error('媒体脚本返回了无效的素材编号')
  const fetchArgs = ['fetch', refs.join(','), '--dir', outputDir]
  if (input.sheet !== false) fetchArgs.push('--sheet')
  if (maps) fetchArgs.push('--maps', maps)
  if (input.resolution) fetchArgs.push('--resolution', input.resolution)
  if (input.videoSize) fetchArgs.push('--video-size', input.videoSize)
  const fetched = await run(fetchArgs)
  const downloaded = Array.isArray(fetched.data.files) ? fetched.data.files : []
  let sheetPath = null
  if (typeof fetched.data.sheetImage === 'string') {
    const rawSheet = path.resolve(outputDir, fetched.data.sheetImage)
    const targetSheet = resolveInside(workspace, input.out ?? 'shots/media-sheet.png')
    await mkdir(path.dirname(targetSheet), { recursive: true })
    await copyFile(rawSheet, targetSheet)
    sheetPath = targetSheet
  }
  return {
    ok: search.result.ok && fetched.result.ok,
    action,
    count: downloaded.length,
    outputDir,
    sheetPath,
    items: downloaded.map((item) => ({ ...items.find((source) => source.ref === item.ref), ...item })),
    errors: fetched.data.errors ?? [],
    stderr: [search.result.stderr, fetched.result.stderr].filter(Boolean).join('\n'),
  }
}

export { toPosix }

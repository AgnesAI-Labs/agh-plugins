import { readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createServer } from 'node:http'
import path from 'node:path'
import { escapeHtml, ensureDir, isFile, resolveInside, stringList, toPosix } from './util.mjs'

const PREVIEW_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
}

/** 上游用工作区静态服务提供对比页预览；这里复用一个按需启动的本地 HTTP 服务。 */
const servers = new Map()
function previewServer(workspace) {
  const existing = servers.get(workspace)
  if (existing) return existing
  const server = createServer(async (req, res) => {
    try {
      if (!['GET', 'HEAD'].includes(req.method ?? 'GET')) {
        res.writeHead(405).end()
        return
      }
      const rawPath = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname)
      const relPath = rawPath.replace(/^\/+/, '') || 'index.html'
      if (relPath.split('/').some((part) => part.startsWith('.') && part !== '.oil-ui')) {
        res.writeHead(404).end()
        return
      }
      const target = path.resolve(workspace, relPath)
      const rel = path.relative(workspace, target)
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        res.writeHead(404).end()
        return
      }
      const info = await stat(target)
      if (!info.isFile()) {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, {
        'content-length': info.size,
        'content-type': PREVIEW_MIME[path.extname(target).toLowerCase()] ?? 'application/octet-stream',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      if (req.method === 'HEAD') res.end()
      else createReadStream(target).pipe(res)
    } catch {
      if (!res.headersSent) res.writeHead(404).end()
      else res.destroy()
    }
  })
  const promise = new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve(`http://127.0.0.1:${port}`)
    })
  }).then((url) => ({ server, url }))
  servers.set(workspace, promise)
  return promise
}

/** 上游只接受回环地址的 URL 候选。 */
function loopbackUrl(value) {
  const url = new URL(String(value))
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase()) ||
    url.username ||
    url.password
  ) {
    throw new Error('URL 候选必须使用回环 HTTP(S) 地址')
  }
  return url
}

const STORAGE_SHIM = `<script>(()=>{const mem=()=>{const m=new Map();return{get length(){return m.size},key:i=>[...m.keys()][i]??null,getItem:k=>m.has(String(k))?m.get(String(k)):null,setItem:(k,v)=>{m.set(String(k),String(v))},removeItem:k=>{m.delete(String(k))},clear:()=>m.clear()}};for(const n of['localStorage','sessionStorage']){try{window[n].length}catch{Object.defineProperty(window,n,{value:mem(),configurable:true})}}})();</script>`

const MEDIA = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
}

async function fileContents(baseDir, ref) {
  if (!ref || /^(?:[a-z]+:|\/\/|#|data:)/i.test(ref)) return null
  const clean = ref.split(/[?#]/)[0]
  if (!clean) return null
  const target = path.resolve(baseDir, clean)
  if (!(await isFile(target))) return null
  const info = await stat(target)
  if (info.size > 4 * 1024 * 1024) return null
  return { target, bytes: await readFile(target) }
}

function dataUri(target, bytes) {
  const mime = MEDIA[path.extname(target).toLowerCase()]
  if (!mime) return null
  return `data:${mime};base64,${bytes.toString('base64')}`
}

async function inlineHtml(raw, baseDir, budget) {
  let html = raw
  const warnings = []
  const take = (size) => {
    if (size > budget.left) {
      warnings.push('部分资源超过内嵌预算，保留原始相对路径')
      return false
    }
    budget.left -= size
    return true
  }

  for (const match of [...html.matchAll(/<link\b[^>]*>/gi)]) {
    const tag = match[0]
    if (!/rel\s*=\s*["']?stylesheet/i.test(tag)) continue
    const href = /href\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]
    const found = await fileContents(baseDir, href)
    if (!found) continue
    let css = found.bytes.toString('utf8')
    for (const m of [...css.matchAll(/url\((['"]?)([^'")]+)\1\)/gi)]) {
      const asset = await fileContents(baseDir, m[2])
      if (!asset) continue
      const uri = dataUri(asset.target, asset.bytes)
      if (!uri || !take(asset.bytes.length)) continue
      css = css.replace(m[0], `url("${uri}")`)
    }
    if (!take(css.length)) continue
    html = html.replace(tag, `<style>${css}</style>`)
  }

  for (const match of [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>\s*<\/script>/gi)]) {
    const found = await fileContents(baseDir, match[1])
    if (!found) continue
    const code = found.bytes.toString('utf8').replace(/<\/script/gi, '<\\/script')
    if (!take(code.length)) continue
    html = html.replace(match[0], `<script>${code}</script>`)
  }

  for (const match of [...html.matchAll(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)]) {
    const found = await fileContents(baseDir, match[1])
    if (!found) continue
    const uri = dataUri(found.target, found.bytes)
    if (!uri || !take(found.bytes.length)) continue
    html = html.replace(match[0], match[0].replace(match[1], uri))
  }

  for (const match of [...html.matchAll(/<source\b[^>]*\bsrcset\s*=\s*["']([^"']+)["'][^>]*>/gi)]) {
    const first = match[1].split(',')[0]?.trim().split(/\s+/)[0]
    const found = await fileContents(baseDir, first)
    if (!found) continue
    const uri = dataUri(found.target, found.bytes)
    if (!uri || !take(found.bytes.length)) continue
    html = html.replace(match[0], match[0].replace(match[1], uri))
  }

  if (!/<\/head>/i.test(html)) html = `${STORAGE_SHIM}${html}`
  else html = html.replace(/<\/head>/i, `${STORAGE_SHIM}</head>`)
  return { html, warnings }
}

async function htmlFilesIn(dir, depth = 0) {
  if (depth > 1) return []
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'style-explorer.html') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await htmlFilesIn(full, depth + 1)))
    else if (entry.isFile() && /\.html?$/i.test(entry.name)) out.push(full)
  }
  return out.sort()
}

function titleOf(html, fallback) {
  return /<title[^>]*>([^<]{1,120})<\/title>/i.exec(html)?.[1]?.trim() || fallback
}

export async function buildExplorer(workspace, args) {
  const out = resolveInside(workspace, args.out, 'style-explorer.html')
  const budget = { left: 24 * 1024 * 1024 }
  const warnings = []
  let inputManifest = args.manifest
  let sourcePaths = stringList(args.inputs)
  const manifestPath = []

  if (typeof inputManifest === 'string' && inputManifest.trim()) {
    const value = inputManifest.trim()
    if (value.startsWith('{')) {
      inputManifest = JSON.parse(value)
    } else {
      const candidate = resolveInside(workspace, value)
      if (await isFile(candidate)) {
        if (/\.html?$/i.test(candidate)) sourcePaths.push(candidate)
        else {
          inputManifest = JSON.parse(await readFile(candidate, 'utf8'))
          manifestPath.push(candidate)
        }
      } else {
        inputManifest = JSON.parse(value)
      }
    }
  }

  if (typeof inputManifest === 'string') {
    const dir = resolveInside(workspace, inputManifest)
    if ((await stat(dir).catch(() => null))?.isDirectory()) {
      sourcePaths.push(...(await htmlFilesIn(dir)))
    } else {
      sourcePaths.push(dir)
    }
    inputManifest = null
  }

  for (const input of [...sourcePaths]) {
    const target = resolveInside(workspace, input)
    const info = await stat(target).catch(() => null)
    if (!info) throw new Error(`输入不存在：${input}`)
    if (info.isDirectory()) {
      sourcePaths = sourcePaths.filter((p) => p !== input)
      sourcePaths.push(...(await htmlFilesIn(target)))
      const manifestFile = path.join(target, 'manifest.json')
      if (await isFile(manifestFile)) manifestPath.push(manifestFile)
    }
  }
  if (!inputManifest && manifestPath.length) inputManifest = JSON.parse(await readFile(manifestPath[0], 'utf8'))

  const manifest = inputManifest && typeof inputManifest === 'object' ? inputManifest : {}
  let candidates = Array.isArray(manifest.candidates) ? manifest.candidates.slice(0, 24) : []
  if (!candidates.length) {
    candidates = sourcePaths.map((file, index) => ({ kind: 'html', source: file, id: `c${index + 1}` }))
  }
  if (!candidates.length) throw new Error('需要 manifest.candidates 或至少一个 HTML 输入')

  const cards = []
  const used = new Set()
  for (const [index, candidate] of candidates.entries()) {
    const source = String(candidate.source ?? candidate.url ?? '')
    if (!source) continue
    if (used.has(source)) continue
    used.add(source)
    if (candidate.kind === 'url' || /^https?:\/\//i.test(source)) {
      const url = loopbackUrl(candidate.url ?? source)
      cards.push({
        id: String(candidate.id ?? `c${index + 1}`),
        name: String(candidate.name ?? url.pathname.split('/').filter(Boolean).at(-1) ?? url.hostname),
        concept: candidate.concept ? String(candidate.concept) : '',
        typography: candidate.typography ? String(candidate.typography) : '',
        traits: Array.isArray(candidate.traits) ? candidate.traits.map(String) : [],
        palette: Array.isArray(candidate.palette) ? candidate.palette.map(String) : [],
        baseline: Boolean(candidate.baseline),
        file: null,
        html: '',
        previewUri: url.href,
        kind: 'url',
        isHtml: false,
        interactive: Boolean(candidate.interactive),
      })
      continue
    }
    const file = resolveInside(workspace, source)
    const info = await stat(file).catch(() => null)
    if (!info?.isFile()) {
      warnings.push(`候选 ${candidate.id ?? index + 1} 的源文件不存在：${source}`)
      continue
    }
    const raw = await readFile(file, 'utf8').catch(async () => '')
    const isHtml = /\.html?$/i.test(file)
    const embedded = isHtml ? await inlineHtml(raw, path.dirname(file), budget) : { html: '', warnings: [] }
    let previewUri = null
    if (!isHtml) {
      const mime = MEDIA[path.extname(file).toLowerCase()]
      if (mime && (await stat(file)).size <= 8 * 1024 * 1024) {
        previewUri = `data:${mime};base64,${(await readFile(file)).toString('base64')}`
      }
    }
    warnings.push(...embedded.warnings)
    cards.push({
      id: String(candidate.id ?? `c${index + 1}`),
      name: String(candidate.name ?? (isHtml ? titleOf(raw, path.basename(file)) : path.basename(file))),
      concept: candidate.concept ? String(candidate.concept) : '',
      typography: candidate.typography ? String(candidate.typography) : '',
      traits: Array.isArray(candidate.traits) ? candidate.traits.map(String) : [],
      palette: Array.isArray(candidate.palette) ? candidate.palette.map(String) : [],
      baseline: Boolean(candidate.baseline),
      file,
      html: embedded.html,
      previewUri,
      kind: 'file',
      isHtml,
    })
  }
  if (!cards.length) throw new Error('没有可打包的候选文件')

  const title = String(args.title ?? manifest.project ?? 'Oil UI 风格对比')
  const brief = String(args.brief ?? args.request ?? manifest.brief ?? '')
  const round = manifest.round ? `<span class="round">第 ${escapeHtml(manifest.round)} 轮</span>` : ''
  const cardHtml = cards
    .map((card) => {
      const palette = card.palette
        .map((color) => `<i class="swatch" style="background:${escapeHtml(color)}" title="${escapeHtml(color)}"></i>`)
        .join('')
      const traits = card.traits.map((trait) => `<li>${escapeHtml(trait)}</li>`).join('')
      const body =
        card.kind === 'url'
          ? `<iframe loading="lazy" src="${escapeHtml(card.previewUri)}" title="${escapeHtml(card.name)}"></iframe>`
          : card.isHtml
            ? `<iframe loading="lazy" sandbox="allow-scripts allow-same-origin allow-forms allow-popups" srcdoc="${escapeHtml(card.html)}" title="${escapeHtml(card.name)}"></iframe>`
            : card.previewUri
              ? `<div class="preview"><img src="${card.previewUri}" alt="${escapeHtml(card.name)}"></div>`
              : '<div class="preview missing">预览不可用（非图片或文件过大）</div>'
      return `<article class="card${card.baseline ? ' baseline' : ''}" data-id="${escapeHtml(card.id)}">
  <header><span class="tag">${escapeHtml(card.id)}</span><h2>${escapeHtml(card.name)}</h2>${card.baseline ? '<span class="base">基准</span>' : ''}</header>
  ${body}
  <div class="meta">
    ${card.concept ? `<p>${escapeHtml(card.concept)}</p>` : ''}
    ${card.typography ? `<p class="type">字体：${escapeHtml(card.typography)}</p>` : ''}
    ${palette ? `<div class="palette">${palette}</div>` : ''}
    ${traits ? `<ul>${traits}</ul>` : ''}
    <p class="src">${escapeHtml(card.file ? toPosix(path.relative(workspace, card.file)) : String(card.previewUri ?? ''))}</p>
  </div>
</article>`
    })
    .join('\n')

  const document = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:light dark;--bg:#0f1115;--panel:#171a21;--line:#2a2f3a;--ink:#e8eaf0;--muted:#9aa3b2;--accent:#d8ff3e}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"PingFang SC",sans-serif}
header.top{display:flex;flex-wrap:wrap;gap:.6rem 1rem;align-items:baseline;padding:2rem clamp(1rem,4vw,3rem) 1rem}
h1{font-size:clamp(1.4rem,2.4vw,2rem);margin:0;letter-spacing:-.02em}
.brief{color:var(--muted);max-width:70ch}.round{border:1px solid var(--line);border-radius:999px;padding:.1rem .6rem;color:var(--muted);font-size:.8rem}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:1rem;padding:0 clamp(1rem,4vw,3rem) 3rem}
.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;overflow:hidden;display:flex;flex-direction:column}
.card.baseline{outline:2px solid var(--accent)}
.card header{display:flex;align-items:center;gap:.5rem;padding:.6rem .8rem;border-bottom:1px solid var(--line)}
.card h2{font-size:.95rem;margin:0;flex:1}.tag{font-size:.75rem;color:var(--muted);border:1px solid var(--line);border-radius:6px;padding:0 .35rem}
.base{font-size:.7rem;color:#0f1115;background:var(--accent);border-radius:4px;padding:0 .3rem}
iframe{width:100%;height:520px;border:0;background:#fff}.preview img{width:100%;display:block}
.meta{padding:.7rem .8rem;border-top:1px solid var(--line);font-size:.82rem;color:var(--muted)}
.meta p{margin:.2rem 0}.meta ul{margin:.3rem 0;padding-left:1.1rem}.palette{display:flex;gap:.3rem;margin:.35rem 0}
.swatch{width:1.1rem;height:1.1rem;border-radius:4px;border:1px solid #0003;display:inline-block}
.src{font-family:ui-monospace,monospace;font-size:.72rem;opacity:.7;word-break:break-all}
footer{padding:0 clamp(1rem,4vw,3rem) 2rem;color:var(--muted);font-size:.78rem}
</style></head>
<body>
<header class="top"><h1>${escapeHtml(title)}</h1>${round}${brief ? `<p class="brief">${escapeHtml(brief)}</p>` : ''}</header>
<main class="grid">
${cardHtml}
</main>
<footer>由 AGH Oil UI 生成的独立单文件对比页；每个候选以 iframe srcdoc 内嵌，本地资源已转为 data URI。</footer>
</body></html>`

  await ensureDir(path.dirname(out))
  await writeFile(out, document)
  const { url: baseUrl } = await previewServer(workspace)
  const explorerRel = toPosix(path.relative(workspace, out))
  return {
    ok: true,
    out,
    pagePath: explorerRel,
    pageUrl: `${baseUrl}/${explorerRel.split('/').map(encodeURIComponent).join('/')}`,
    serve: manifest.serve ?? null,
    title,
    brief: brief || null,
    candidates: cards.map((card) => ({
      id: card.id,
      name: card.name,
      kind: card.kind,
      file: card.file ? toPosix(path.relative(workspace, card.file)) : null,
      url: card.kind === 'url' ? card.previewUri : null,
    })),
    warnings,
    notes: ['单文件对比页已内嵌本地 CSS、脚本与图片；超出 4 MiB 的单个资源或超出总预算时保留原路径。'],
  }
}

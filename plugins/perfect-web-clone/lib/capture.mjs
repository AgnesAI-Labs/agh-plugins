// 抓取与区块计划：把线上页面变成不可变的本地证据，并给出确定性的区块切分。
//
// 这里没有浏览器、没有模型、没有 Python：抓取用 HTTP 取回原始 HTML，
// 区块切分只依据标签结构与标题层级。因此它记录的是“可复现的 HTTP 证据”，
// 报告里显式声明 ceiling（缺少计算样式与截图），由技能引导代理补齐。

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const MAX_HTML_BYTES = 8 * 1024 * 1024
const FETCH_TIMEOUT_MS = 30_000
const MAX_SECTION_HTML_CHARS = 60_000

const CONTAINER_TAGS = new Set([
  'div',
  'section',
  'header',
  'footer',
  'main',
  'article',
  'aside',
  'nav',
  'ul',
  'ol',
  'form',
  'table',
])

const LANDMARK_TAGS = new Set(['header', 'nav', 'main', 'section', 'article', 'aside', 'footer', 'div'])

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])

export function sourcesDir(root) {
  return path.join(root, '.pwc', 'sources')
}

export function sourceDir(root, sourceId) {
  return path.join(sourcesDir(root), sourceId)
}

function sha(text) {
  return createHash('sha256').update(text).digest('hex')
}

function decodeEntities(text) {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_match, code) => String.fromCodePoint(Number.parseInt(code, 16)))
}

function stripTags(html) {
  return decodeEntities(html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

function pageTitle(html) {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  return match ? decodeEntities(match[1].replace(/\s+/g, ' ').trim()) : ''
}

function attr(tag, name) {
  const match = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)
  if (!match) return ''
  return decodeEntities((match[2] ?? match[3] ?? match[4] ?? '').trim())
}

function kebab(text) {
  const cleaned = text
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
  return cleaned
}

function pascal(text) {
  return kebab(text)
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
}

function pageName(html) {
  const heading = /<h1[^>]*>([\s\S]{0,400}?)<\/h1>/i.exec(html)
  const text = heading ? stripTags(heading[1]) : ''
  return text.slice(0, 60)
}

function bodyRange(html) {
  const open = /<body\b[^>]*>/i.exec(html)
  const start = open ? open.index + open[0].length : 0
  const close = html.toLowerCase().lastIndexOf('</body>')
  const end = close > start ? close : html.length
  return { start, end, inner: html.slice(start, end) }
}

/**
 * 把 body 切成顶层区块。返回 [{start,end,tag}]，偏移量相对整页 html。
 */
function segmentBody(html) {
  const { start, inner } = bodyRange(html)
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g
  const segments = []
  const stack = []
  let current = null
  let depth = 0
  let match

  while ((match = tagRe.exec(inner)) !== null) {
    const closing = match[1] === '/'
    const tag = match[2].toLowerCase()
    if (!CONTAINER_TAGS.has(tag) || VOID_TAGS.has(tag)) continue
    if (closing) {
      depth = Math.max(0, depth - 1)
      if (current && depth === 0) {
        current.end = start + match.index + match[0].length
        segments.push(current)
        current = null
        stack.length = 0
      }
      continue
    }
    const selfClosing = match[0].endsWith('/>')
    if (depth === 0 && !current && LANDMARK_TAGS.has(tag)) {
      current = { start: start + match.index, end: null, tag, attrs: match[3] || '' }
    }
    if (selfClosing) {
      if (current && depth === 0) {
        current.end = start + match.index + match[0].length
        segments.push(current)
        current = null
      }
      continue
    }
    depth += 1
  }
  if (current) {
    current.end = start + inner.length
    segments.push(current)
  }
  return segments
}

function splitByHeadings(html, start, end) {
  const inner = html.slice(start, end)
  const headingRe = /<h([1-3])\b[^>]*>/gi
  const offsets = []
  let match
  while ((match = headingRe.exec(inner)) !== null) offsets.push({ index: match.index, level: Number(match[1]) })
  if (offsets.length < 2) return []
  const pieces = []
  for (const offset of offsets) {
    pieces.push({ start: start + offset.index, end: null, level: offset.level })
  }
  for (let i = 0; i < pieces.length; i += 1) pieces[i].end = i === pieces.length - 1 ? end : pieces[i + 1].start
  return pieces
}

function sectionLabel(html, segment, index) {
  const label = attr(`<div ${segment.attrs || ''}>`, 'aria-label')
  if (label) return label.slice(0, 40)
  const id = attr(`<div ${segment.attrs || ''}>`, 'id')
  if (id) return id.slice(0, 40)
  const heading = /<h([1-3])[^>]*>([\s\S]{0,300}?)<\/h\1>/i.exec(html.slice(segment.start, segment.end))
  if (heading) {
    const text = stripTags(heading[2])
    if (text) return text.slice(0, 60)
  }
  const className = attr(`<div ${segment.attrs || ''}>`, 'class')
  const token = kebab(className.split(/\s+/).filter(Boolean)[0] || '')
  if (token) return token.slice(0, 40)
  return `${segment.tag}-${index + 1}`
}

function sectionType(segment, index, html) {
  const tags = html.slice(segment.start, segment.end)
  if (segment.tag === 'header' || segment.tag === 'nav') return 'navigation'
  if (segment.tag === 'footer') return 'footer'
  if (/<h1\b/i.test(tags)) return 'hero'
  if (index === 0 && segment.tag === 'main') return 'hero'
  if (segment.tag === 'form') return 'form'
  return 'content'
}

function taskDescription(section) {
  const counts = section.counts
  return [
    `复刻区块 ${section.order}「${section.name}」（类型 ${section.section_type}）。`,
    `证据：pwc_section 读取 ${section.name}，包含 ${counts.headings} 个标题、${counts.images} 张图片、${counts.links} 个链接。`,
    `要求：写成 ${section.component_path}，保留可见文本与层级、图片与链接目标，使用 Tailwind 还原布局；不要照抄源站框架类名。`,
    `验收：构建通过后该区块单独截图与原站对应区域比对，差异记录进残差表。`,
  ].join(' ')
}

export async function extractPage(url, { root, fetchImpl = globalThis.fetch } = {}) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return { ok: false, error: `url 不是合法 URL：${url}` }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `只支持 http/https URL，收到 ${parsed.protocol}` }
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: '当前运行时没有可用的 fetch，无法抓取页面。' }
  }

  const sourceId = `${kebab(parsed.hostname) || 'page'}-${sha(parsed.href).slice(0, 10)}`
  const dir = sourceDir(root, sourceId)

  let response
  try {
    response = await fetchImpl(parsed.href, {
      redirect: 'follow',
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; perfect-web-clone/3.0; +https://github.com/ericshang98/Perfect-Web-Clone)',
        accept: 'text/html,application/xhtml+xml',
      },
      signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(FETCH_TIMEOUT_MS) : undefined,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, error: `抓取 ${parsed.href} 失败：${message}` }
  }

  if (!response.ok) {
    return { ok: false, error: `抓取 ${parsed.href} 返回 HTTP ${response.status} ${response.statusText || ''}`.trim(), status: response.status }
  }

  let html
  try {
    html = await response.text()
  } catch (error) {
    return { ok: false, error: `读取响应体失败：${error instanceof Error ? error.message : String(error)}` }
  }
  if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) {
    html = html.slice(0, MAX_HTML_BYTES)
  }
  if (html.trim() === '') {
    return { ok: false, error: `${parsed.href} 返回了空响应体，没有可复刻的证据。` }
  }

  const assets = new Set()
  const assetRe = /\b(?:src|href)\s*=\s*["']([^"']+)["']/gi
  let assetMatch
  while ((assetMatch = assetRe.exec(html)) !== null) {
    const value = assetMatch[1]
    if (/^(https?:)?\/\//i.test(value) || value.startsWith('/')) assets.add(value)
  }

  const title = pageTitle(html)
  const meta = {
    schema: 1,
    source_id: sourceId,
    url: response.url || parsed.href,
    requested_url: parsed.href,
    fetched_at: new Date().toISOString(),
    status: response.status,
    content_type: response.headers.get('content-type') || '',
    html_bytes: Buffer.byteLength(html, 'utf8'),
    page_title: title,
    asset_references: assets.size,
    capture_mode: 'http',
  }

  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'page.html'), html)
  writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`)

  return {
    ok: true,
    source_id: sourceId,
    url: meta.url,
    status: meta.status,
    page_title: title,
    html_bytes: meta.html_bytes,
    asset_references: assets.size,
    capture_mode: 'http',
    evidence_dir: dir,
    ceiling: [
      '抓取只保存 HTTP 返回的原始 HTML：没有计算样式、没有截图、没有运行时交互回放。',
      '图片与字体仍指向原始 URL；需要本地化时按技能里的资产阶段显式下载并改写引用。',
    ],
    next: 'pwc_plan 生成区块计划，然后逐区块写 React 组件。',
  }
}

export function planSource(sourceId, { root } = {}) {
  const dir = sourceDir(root, sourceId)
  const htmlPath = path.join(dir, 'page.html')
  if (!existsSync(htmlPath)) {
    return { ok: false, error: `找不到 source_id 的证据目录：${dir}（先跑 pwc_extract）` }
  }
  const html = readFileSync(htmlPath, 'utf8')
  const metaPath = path.join(dir, 'meta.json')
  const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, 'utf8')) : { url: '', page_title: '' }
  const title = meta.page_title || pageTitle(html)

  let segments = segmentBody(html)
  if (segments.length === 0) {
    const { start, end } = bodyRange(html)
    segments = splitByHeadings(html, start, end)
  }
  if (segments.length === 0) {
    const { start, end } = bodyRange(html)
    if (end > start) segments = [{ start, end, tag: 'body', attrs: '' }]
  }

  const used = new Set()
  const sections = segments.map((segment, index) => {
    const fragment = html.slice(segment.start, segment.end)
    const base = kebab(sectionLabel(html, segment, index)) || `${segment.tag}-${index + 1}`
    let name = base
    let suffix = 2
    while (used.has(name)) {
      name = `${base}-${suffix}`
      suffix += 1
    }
    used.add(name)
    const componentName = `${pascal(name) || `Section${index + 1}`}Section`
    const section = {
      order: index + 1,
      name,
      namespace: name,
      component_name: componentName,
      component_path: `src/components/sections/${name}/${componentName}.jsx`,
      section_type: sectionType(segment, index, html),
      bounds: { start: segment.start, end: segment.end, height_px: null },
      counts: {
        headings: (fragment.match(/<h[1-6]\b/gi) || []).length,
        images: (fragment.match(/<img\b/gi) || []).length,
        links: (fragment.match(/<a\b/gi) || []).length,
        text_chars: stripTags(fragment).length,
      },
      summary: stripTags(fragment).slice(0, 240),
    }
    section.task_description = taskDescription(section)
    return section
  })

  const plan = {
    schema: 1,
    ok: sections.length > 0,
    source_id: sourceId,
    source_url: meta.url || '',
    page_title: title,
    section_count: sections.length,
    capture_mode: 'http',
    plan_mode: segments.length === 1 && segments[0].tag === 'body' ? 'whole-page' : 'landmarks',
    sections,
    ...(sections.length === 0 ? { error: '没有切出任何区块：页面可能是纯脚本渲染，需要人工给出区块边界。' } : {}),
  }

  writeFileSync(path.join(dir, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`)
  return plan
}

export function sectionData(sourceId, name, { root } = {}) {
  const dir = sourceDir(root, sourceId)
  const planPath = path.join(dir, 'plan.json')
  if (!existsSync(planPath)) {
    return { ok: false, error: `source_id ${sourceId} 还没有区块计划（先跑 pwc_plan）` }
  }
  const plan = JSON.parse(readFileSync(planPath, 'utf8'))
  const section = plan.sections.find((item) => item.name === name || item.namespace === name || item.component_name === name)
  if (!section) {
    return {
      ok: false,
      error: `计划里没有区块 ${name}`,
      available: plan.sections.map((item) => item.name),
    }
  }
  const html = readFileSync(path.join(dir, 'page.html'), 'utf8')
  const raw = html.slice(section.bounds.start, section.bounds.end)
  const images = []
  const links = []
  const headings = []
  let match
  const imgRe = /<img\b[^>]*>/gi
  while ((match = imgRe.exec(raw)) !== null) {
    images.push({ src: attr(match[0], 'src'), alt: attr(match[0], 'alt') })
  }
  const linkRe = /<a\b[^>]*>[\s\S]*?<\/a>/gi
  while ((match = linkRe.exec(raw)) !== null) {
    links.push({ href: attr(match[0], 'href'), text: stripTags(match[0]).slice(0, 120) })
  }
  const headingRe = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi
  while ((match = headingRe.exec(raw)) !== null) {
    headings.push({ level: Number(match[1]), text: stripTags(match[2]).slice(0, 200) })
  }
  const clipped = raw.length > MAX_SECTION_HTML_CHARS
  return {
    ok: true,
    source_id: sourceId,
    name: section.name,
    section_type: section.section_type,
    component_path: section.component_path,
    bounds: section.bounds,
    counts: section.counts,
    headings,
    images,
    links,
    text: stripTags(raw).slice(0, 4_000),
    raw_html: clipped ? raw.slice(0, MAX_SECTION_HTML_CHARS) : raw,
    raw_html_truncated: clipped,
    task_description: section.task_description,
  }
}

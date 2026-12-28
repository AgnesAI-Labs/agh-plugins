// Word (DOCX) paragraph inspection and text editing.
//
// Only visible text of existing runs changes; paragraph properties, run
// properties, styles, section layout, headers, footers and media stay byte
// identical, so a delivered file keeps the native template layout. Later text
// can be added by cloning a source paragraph, keeping its style and run formats.
import { createHash } from 'node:crypto'
import { readZip, replaceEntry, writeZip } from './zip.mjs'

const PARAGRAPH_RE = /<w:p\b[^>]*>[\s\S]*?<\/w:p>/g
const RUN_RE = /<w:r\b[^>]*>[\s\S]*?<\/w:r>/g
const TEXT_RE = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g
const PROTECTED_RE = /<w:drawing\b|<w:pict\b|<w:object\b|<w:fldChar\b|<w:instrText\b|<w:sectPr\b/
const PROTECTED_STYLES = /^(Title|Subtitle|Heading[1-9]|TOC[1-9]|Caption)$/i
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

export function decodeXml(text) {
  return String(text).replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, body) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
    }
    return ENTITIES[body] ?? match
  })
}

export function encodeXml(text) {
  return String(text)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function attribute(tag, name) {
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(tag)
  return match ? decodeXml(match[1]) : ''
}

function runStyle(run) {
  const properties = /<w:rPr>([\s\S]*?)<\/w:rPr>/.exec(run)
  const rPr = properties ? properties[1] : ''
  const fonts = /<w:rFonts\b[^>]*>/.exec(rPr)
  const fontTag = fonts ? fonts[0] : ''
  const size = /<w:sz\b[^>]*w:val="(\d+)"/.exec(rPr)
  const bold = /<w:b\b(?![^>]*w:val="(?:0|false)")[^>]*\/?>/.test(rPr)
  return {
    fonts: fontTag ? [attribute(fontTag, 'w:eastAsia'), attribute(fontTag, 'w:ascii')].filter(Boolean).join(' / ') : '',
    size: size ? `${Number(size[1]) / 2}pt` : '',
    bold,
  }
}

function paragraphStyle(block) {
  const style = /<w:pStyle\b[^>]*w:val="([^"]*)"/.exec(block)
  return style ? decodeXml(style[1]) : ''
}

function paragraphRuns(body, id) {
  const runs = []
  let index = 0
  for (const match of body.matchAll(RUN_RE)) {
    const run = match[0]
    const texts = [...run.matchAll(TEXT_RE)]
    if (texts.length === 0) continue
    index += 1
    runs.push({ id: `${id}r${index}`, text: texts.map(item => decodeXml(item[1])).join(''), ...runStyle(run) })
  }
  return runs
}

function paragraphText(body) {
  return [...body.matchAll(TEXT_RE)].map(match => decodeXml(match[1])).join('')
}

/** A paragraph is removable unless it carries layout objects, a field or a heading style. */
function removable(block, text, style) {
  if (!text.trim()) return false
  if (PROTECTED_RE.test(block)) return false
  if (PROTECTED_STYLES.test(style)) return false
  return true
}

/** List paragraphs in document order with stable, 1-based ids. */
export function listParagraphs(xml) {
  const paragraphs = []
  let index = 0
  for (const match of xml.matchAll(PARAGRAPH_RE)) {
    index += 1
    const id = `p${index}`
    const blob = match[0]
    const text = paragraphText(blob).replace(/\s+/g, ' ').trim()
    const style = paragraphStyle(blob)
    paragraphs.push({
      id,
      text,
      style,
      can_remove: removable(blob, text, style),
      runs: paragraphRuns(blob, id),
      blob,
    })
  }
  return paragraphs
}

/** Public paragraph shape without the raw XML carried for editing. */
export function publicParagraph(paragraph) {
  const { blob, ...rest } = paragraph
  void blob
  return rest
}

function textRunSpans(block) {
  const spans = []
  let runIndex = 0
  for (const match of block.matchAll(RUN_RE)) {
    const run = match[0]
    const runStart = match.index
    const texts = [...run.matchAll(TEXT_RE)]
    if (texts.length === 0) continue
    runIndex += 1
    for (const textMatch of texts) {
      spans.push({
        runIndex,
        start: runStart + textMatch.index,
        end: runStart + textMatch.index + textMatch[0].length,
        openTag: textMatch[0].slice(0, textMatch[0].indexOf('>') + 1),
      })
    }
  }
  return spans
}

function rewriteParagraph(block, paragraph, { text, runs }, operation) {
  const spans = textRunSpans(block)
  if (spans.length === 0) throw new Error(`Paragraph ${paragraph.id} has no editable text run`)
  const targets = new Map()
  if (Array.isArray(runs) && runs.length > 0) {
    const covered = new Set()
    for (const fragment of runs) {
      if (!fragment || typeof fragment.source !== 'string' || typeof fragment.text !== 'string') {
        throw new Error(`Each ${operation} run needs a source run id and text`)
      }
      const known = paragraph.runs.find(run => run.id === fragment.source)
      if (!known) throw new Error(`Run ${fragment.source} does not belong to paragraph ${paragraph.id}`)
      if (covered.has(fragment.source)) throw new Error(`Run ${fragment.source} is listed twice`)
      covered.add(fragment.source)
      targets.set(fragment.source, fragment.text)
    }
    const missing = paragraph.runs.filter(run => run.text.length > 0 && !covered.has(run.id))
    if (missing.length > 0) {
      throw new Error(`Runs ${missing.map(run => run.id).join(', ')} need text for ${paragraph.id}`)
    }
  } else {
    if (typeof text !== 'string') throw new Error(`Paragraph ${paragraph.id} needs complete text`)
    targets.set(paragraph.runs[0]?.id, text)
    for (const run of paragraph.runs.slice(1)) targets.set(run.id, '')
  }

  let next = ''
  let cursor = 0
  const pending = new Map()
  for (const span of spans) {
    const runId = `${paragraph.id}r${span.runIndex}`
    const hasValue = targets.has(runId)
    let value = hasValue ? targets.get(runId) : null
    if (hasValue) {
      if (pending.has(span.runIndex)) value = ''
      else pending.set(span.runIndex, true)
    }
    next += block.slice(cursor, span.start)
    if (value === null) {
      next += block.slice(span.start, span.end)
    } else {
      const open = /\bxml:space=/.test(span.openTag)
        ? span.openTag
        : span.openTag.replace('<w:t', '<w:t xml:space="preserve"')
      next += `${open}${encodeXml(value)}</w:t>`
    }
    cursor = span.end
  }
  next += block.slice(cursor)
  return next
}

export function documentXml(entries) {
  const entry = entries.find(item => item.name === 'word/document.xml')
  if (!entry) throw new Error('The file is not a Word document')
  return entry.data.toString('utf8')
}

export function inspectDocx(buffer) {
  const entries = readZip(buffer)
  const xml = documentXml(entries)
  return { entries, xml, paragraphs: listParagraphs(xml) }
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * @param {Buffer} buffer source .docx bytes
 * @param {{ replacements?: { id: string, text?: string, runs?: { source: string, text: string }[] }[],
 *           additions?: { after: string, source: string, text?: string, runs?: { source: string, text: string }[] }[],
 *           removals?: string[] }} plan
 */
export function writeDocx(buffer, plan) {
  const { entries, xml, paragraphs } = inspectDocx(buffer)
  const known = new Map(paragraphs.map(item => [item.id, item]))
  const replacements = Array.isArray(plan?.replacements) ? plan.replacements : []
  const removals = Array.isArray(plan?.removals) ? plan.removals : []
  const additions = Array.isArray(plan?.additions) ? plan.additions : []
  if (replacements.length + removals.length + additions.length === 0) {
    throw new Error('Provide at least one replacement, addition or removal')
  }

  const removed = new Set()
  for (const id of removals) {
    const paragraph = known.get(id)
    if (!paragraph) throw new Error(`Unknown paragraph id ${id}`)
    if (!paragraph.can_remove) {
      throw new Error(`Paragraph ${id} carries layout objects or a heading style and cannot be removed`)
    }
    removed.add(id)
  }

  const edits = new Map()
  for (const item of replacements) {
    if (!item || typeof item.id !== 'string') throw new Error('Each replacement needs a paragraph id')
    const paragraph = known.get(item.id)
    if (!paragraph) throw new Error(`Unknown paragraph id ${item.id}`)
    if (removed.has(item.id)) throw new Error(`Paragraph ${item.id} is both replaced and removed`)
    const hasRuns = Array.isArray(item.runs) && item.runs.length > 0
    if (typeof item.text !== 'string' && !hasRuns) throw new Error(`Paragraph ${item.id} needs text or run fragments`)
    if (typeof item.text === 'string' && hasRuns && item.runs.map(run => run.text).join('') !== item.text) {
      throw new Error(`Run fragments for ${item.id} must equal its complete text`)
    }
    edits.set(item.id, rewriteParagraph(paragraph.blob, paragraph, item, 'replacement'))
  }

  const insertedAfter = new Map()
  for (const item of additions) {
    if (!item || typeof item.after !== 'string' || typeof item.source !== 'string') {
      throw new Error('Each addition needs the paragraph it follows and a source paragraph to clone')
    }
    const target = known.get(item.after)
    const source = known.get(item.source)
    if (!target || !source) throw new Error(`Unknown paragraph id in addition after ${item.after}`)
    if (removed.has(item.after) || removed.has(item.source)) {
      throw new Error('Insert paragraphs after sources that are not being removed')
    }
    const hasRuns = Array.isArray(item.runs) && item.runs.length > 0
    if (typeof item.text !== 'string' && !hasRuns) throw new Error('Each addition needs text or run fragments')
    let clone
    if (hasRuns) {
      const joined = item.runs.map(run => run.text).join('')
      if (typeof item.text === 'string' && joined !== item.text) {
        throw new Error(`Run fragments for addition after ${item.after} must equal its complete text`)
      }
      clone = rewriteParagraph(source.blob, source, { runs: item.runs, text: joined }, 'addition')
    } else {
      clone = rewriteParagraph(source.blob, source, { text: String(item.text) }, 'addition')
    }
    const list = insertedAfter.get(item.after) ?? []
    list.push(clone)
    insertedAfter.set(item.after, list)
  }

  let output = ''
  let cursor = 0
  let index = 0
  for (const match of xml.matchAll(PARAGRAPH_RE)) {
    index += 1
    const id = `p${index}`
    const start = match.index
    const end = start + match[0].length
    output += xml.slice(cursor, start)
    if (!removed.has(id)) output += edits.get(id) ?? match[0]
    for (const clone of insertedAfter.get(id) ?? []) output += clone
    cursor = end
  }
  output += xml.slice(cursor)

  const added = [...insertedAfter.values()].reduce((sum, list) => sum + list.length, 0)
  const expected = paragraphs.length - removed.size + added
  if (listParagraphs(output).length !== expected) {
    throw new Error('The Word paragraph structure changed unexpectedly')
  }
  const bytes = writeZip(replaceEntry(entries, 'word/document.xml', Buffer.from(output, 'utf8')))
  return {
    output: bytes,
    sha256: sha256(bytes),
    checks: [
      `paragraphs: ${expected}`,
      `replaced: ${edits.size}`,
      `added: ${added}`,
      `removed: ${removed.size}`,
      `layout parts preserved: ${entries.length}`,
    ],
  }
}

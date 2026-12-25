// Byte-level claim verification.
//
// The check is deliberately non-semantic: every number and quoted span in a
// claim must be locatable verbatim in the bound evidence snapshots. A literal
// that cannot be located makes the claim `insufficient`; a number whose
// left-context label is followed by a different value makes it `disproven`.
// It proves "the claimed literals exist in the captured bytes", nothing more.
const NUMBER_PATTERN = /-?\d[\d,]*(?:\.\d+)?%?/gu

const QUOTE_PATTERNS = [
  /"([^"\n]{4,200})"/gu,
  /「([^」\n]{2,200})」/gu,
  /“([^“”\n]{4,200})”/gu,
]

const LABEL_PATTERN = /[\p{L}\p{N}_（）()%$-]{2,24}$/u

// Latin grammatical glue is not a numeric label: treating it as one makes
// every other "was <number>" in a snapshot falsely disprove a claim.
const WEAK_LATIN_LABELS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'of', 'to', 'in', 'on', 'at', 'for', 'with', 'by', 'from', 'as',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'has', 'have', 'had', 'do', 'does', 'did',
  'will', 'would', 'can', 'could', 'may', 'might', 'must', 'should', 'this', 'that', 'these', 'those',
  'it', 'its', 'they', 'their', 'we', 'our', 'also', 'about', 'than', 'more', 'less', 'over', 'under',
  'total', 'reported', 'reports', 'showed', 'shows', 'indicated', 'indicates', 'reached', 'reaches',
  'equals', 'equal', 'approximately', 'nearly', 'around', 'only', 'just', 'some', 'any', 'all',
])

export function contextLabelOf(text, index) {
  const window = text.slice(Math.max(0, index - 24), index).trimEnd()
  const match = LABEL_PATTERN.exec(window)
  const label = match?.[0].trim()
  if (label === undefined || label.length < 2) return undefined
  if (/^[A-Za-z]+$/u.test(label) && WEAK_LATIN_LABELS.has(label.toLowerCase())) return undefined
  return label
}

export function extractCitations(claimText) {
  const citations = []
  const seen = new Set()
  for (const match of claimText.matchAll(NUMBER_PATTERN)) {
    const text = match[0]
    if (seen.has(`number:${text}`)) continue
    seen.add(`number:${text}`)
    const context = contextLabelOf(claimText, match.index)
    citations.push(context === undefined ? { kind: 'number', text } : { kind: 'number', text, context })
  }
  for (const pattern of QUOTE_PATTERNS) {
    for (const match of claimText.matchAll(pattern)) {
      const text = match[1]
      if (seen.has(`quote:${text}`)) continue
      seen.add(`quote:${text}`)
      citations.push({ kind: 'quote', text })
    }
  }
  return citations
}

const CONTEXT_SCAN_WINDOW = 24
const MIN_RELAXED_LABEL_LENGTH = 3
const NOTE_LIST_CAP = 5

export function normalizeNumber(text) {
  return text.replace(/[,%]/gu, '')
}

// Claims insert copulas between label and value ("margin was 42%") while the
// snapshot writes the bare label; CJK labels therefore also try shorter prefixes.
function labelAnchors(label) {
  const anchors = [label]
  if (!/[\u3400-\u9fff]/u.test(label)) return anchors
  const chars = [...label]
  for (let length = chars.length - 1; length >= MIN_RELAXED_LABEL_LENGTH; length -= 1) {
    const prefix = chars.slice(0, length).join('')
    if (!anchors.includes(prefix)) anchors.push(prefix)
  }
  return anchors
}

function numberAfter(text, from) {
  const window = text.slice(from, from + CONTEXT_SCAN_WINDOW)
  const match = /-?\d[\d,]*(?:\.\d+)?%?/u.exec(window)
  return match?.[0]
}

function anchoredContradiction(haystack, citation, relaxed) {
  if (citation.context === undefined) return undefined
  const claimed = normalizeNumber(citation.text)
  let anchorFound = false
  let conflict
  const isWordChar = (char) => char !== undefined && /[\p{L}\p{N}_]/u.test(char)
  for (const anchor of relaxed ? labelAnchors(citation.context) : [citation.context]) {
    const wordBounded = !/[\u3400-\u9fff]/u.test(anchor)
    let searchFrom = 0
    for (;;) {
      const at = haystack.indexOf(anchor, searchFrom)
      if (at === -1) break
      if (wordBounded && (isWordChar(haystack[at - 1]) || isWordChar(haystack[at + anchor.length]))) {
        searchFrom = at + 1
        continue
      }
      anchorFound = true
      const found = numberAfter(haystack, at + anchor.length)
      if (found !== undefined) {
        if (normalizeNumber(found) === claimed) return undefined
        conflict ??= found
      }
      searchFrom = at + anchor.length
    }
  }
  return anchorFound ? conflict : undefined
}

/**
 * Verify one claim against the verbatim contents of its bound evidence.
 * Never throws; an unverifiable claim gets an explicit non-verified status.
 */
export function verifyClaimText(claimText, evidenceContents) {
  if (evidenceContents.length === 0) {
    return { status: 'unverified', note: 'claim binds no evidence snapshot', missing: [], contradictions: [] }
  }
  const haystack = evidenceContents.join('\n')
  const citations = extractCitations(claimText)
  if (citations.length === 0) {
    return {
      status: 'unverified',
      note: 'claim carries no checkable citation (number or quoted span); byte-level verification needs a literal to locate',
      missing: [],
      contradictions: [],
    }
  }
  const missing = []
  const contradictions = []
  for (const citation of citations) {
    if (citation.kind === 'quote') {
      if (!haystack.includes(citation.text)) missing.push(`"${citation.text}"`)
      continue
    }
    // The label check runs before presence is accepted: a number that also
    // occurs under another label must not launder a contradicted claim.
    const present = haystack.includes(citation.text)
    const different = anchoredContradiction(haystack, citation, present)
    if (different !== undefined) {
      contradictions.push(`${citation.context}: claim says ${citation.text}, snapshot says ${different}`)
      continue
    }
    if (present) continue
    missing.push(citation.text)
  }
  if (contradictions.length > 0) {
    return {
      status: 'disproven',
      note: `disproves the claim: ${contradictions.slice(0, NOTE_LIST_CAP).join('; ')}`,
      missing,
      contradictions,
    }
  }
  if (missing.length > 0) {
    return {
      status: 'insufficient',
      note: `insufficient evidence: citation(s) not found in bound evidence: ${missing.slice(0, NOTE_LIST_CAP).join(', ')}`,
      missing,
      contradictions,
    }
  }
  return {
    status: 'verified',
    note: `${citations.length} citation(s) located verbatim in the bound snapshot(s)`,
    missing,
    contradictions,
  }
}

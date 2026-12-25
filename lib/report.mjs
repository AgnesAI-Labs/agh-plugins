// Report assembly and sealing — pure functions.
//
// report.md is rendered deterministically from the validated request plus the
// verdicts; manifest.json carries the report hash, every evidence hash and the
// verdicts; the seal is the SHA-256 of the exact manifest bytes. Recomputing
// the hashes from the sealed directory always reproduces the seal.
import { sha256Of } from './ledger.mjs'

export const MANIFEST_SCHEMA = 'agh-research-report/v1'
export const UNVERIFIED_MARK = '[未核实]'
export const CONTRADICTED_MARK = '[与证据矛盾]'
export const INSUFFICIENT_MARK = '[证据不足]'
export const DISPROVEN_MARK = '[已证伪]'

export class RequestValidationError extends Error {
  constructor(message) {
    super(message)
    this.name = 'RequestValidationError'
  }
}

export function slugify(topic) {
  const slug = topic
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 48)
  return slug === '' ? 'report' : slug
}

export function versionIdOf(at) {
  const pad = (value) => String(value).padStart(2, '0')
  return [
    `${at.getUTCFullYear()}${pad(at.getUTCMonth() + 1)}${pad(at.getUTCDate())}`,
    `${pad(at.getUTCHours())}${pad(at.getUTCMinutes())}${pad(at.getUTCSeconds())}`,
  ].join('-')
}

export function configFingerprint(knobs) {
  return sha256Of(JSON.stringify({ maxEvidenceBytes: knobs.maxEvidenceBytes, maxEvidencePerReport: knobs.maxEvidencePerReport })).slice(0, 16)
}

const STATUS_MARK = {
  verified: '✅ verified',
  insufficient: '🔍 insufficient',
  unverified: '⚠ unverified',
  contradicted: '❌ contradicted',
  disproven: '🚫 disproven',
}

function verdictMark(verdict) {
  const mark = STATUS_MARK[verdict.status]
  return verdict.originUnverified === true ? `${mark} (⚠ origin unverified)` : mark
}

function cell(text) {
  return String(text ?? '').replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ')
}

/**
 * Validate one assemble request. Every violation throws: the caller must fix
 * the request, nothing is silently skipped.
 */
export function validateAssembleRequest(request, limits) {
  if (typeof request.title !== 'string' || request.title.trim() === '') throw new RequestValidationError('title must be non-empty')
  if (typeof request.topic !== 'string' || request.topic.trim() === '') throw new RequestValidationError('topic must be non-empty')
  if (!Array.isArray(request.sections) || request.sections.length === 0) throw new RequestValidationError('sections must contain at least one section')
  for (const [index, section] of request.sections.entries()) {
    if (typeof section.heading !== 'string' || section.heading.trim() === '') {
      throw new RequestValidationError(`sections[${index}].heading must be non-empty`)
    }
    if (!Array.isArray(section.paragraphs) || section.paragraphs.length === 0) {
      throw new RequestValidationError(`sections[${index}].paragraphs must contain at least one paragraph`)
    }
    for (const [pIndex, paragraph] of section.paragraphs.entries()) {
      if (typeof paragraph.text !== 'string' || paragraph.text.trim() === '') {
        throw new RequestValidationError(`sections[${index}].paragraphs[${pIndex}].text must be non-empty`)
      }
    }
  }
  if (!Array.isArray(request.claims)) throw new RequestValidationError('claims must be an array')
  if (request.claims.length > limits.maxEvidencePerReport) {
    throw new RequestValidationError(`claims has ${request.claims.length} items, above the configured maxEvidencePerReport ${limits.maxEvidencePerReport}`)
  }
  const claimIds = new Set()
  for (const claim of request.claims) {
    if (typeof claim.id !== 'string' || claim.id.trim() === '') throw new RequestValidationError('claim id must be non-empty')
    if (claimIds.has(claim.id)) throw new RequestValidationError(`duplicate claim id "${claim.id}"`)
    claimIds.add(claim.id)
    if (typeof claim.text !== 'string' || claim.text.trim() === '') throw new RequestValidationError(`claim "${claim.id}" text must be non-empty`)
    if (!Array.isArray(claim.evidenceIds)) throw new RequestValidationError(`claim "${claim.id}" evidenceIds must be an array`)
  }
  for (const [sIndex, section] of request.sections.entries()) {
    for (const [pIndex, paragraph] of section.paragraphs.entries()) {
      for (const claimId of paragraph.claimIds ?? []) {
        if (!claimIds.has(claimId)) {
          throw new RequestValidationError(`sections[${sIndex}].paragraphs[${pIndex}] cites unregistered claim id "${claimId}"`)
        }
      }
    }
  }
}

export function renderReportMarkdown(plan) {
  const verdictByClaim = new Map(plan.verdicts.map((verdict) => [verdict.claimId, verdict]))
  const claimById = new Map(plan.request.claims.map((claim) => [claim.id, claim]))
  const counts = { verified: 0, unverified: 0, contradicted: 0, insufficient: 0, disproven: 0 }
  for (const verdict of plan.verdicts) counts[verdict.status] += 1
  const originVerifiedCount = plan.evidence.filter((record) => record.originVerified === true).length
  const originUnverifiedCount = plan.evidence.length - originVerifiedCount
  const originUnverifiedClaims = plan.verdicts.filter((verdict) => verdict.originUnverified === true).length
  const truncatedEvidenceCount = plan.evidence.filter((record) => record.originTruncated === true).length

  const lines = [
    `# ${plan.request.title}`,
    '',
    `- Topic: ${plan.request.topic}`,
    `- Generated: ${plan.generatedAt} (UTC)`,
    `- Claims: ${counts.verified} verified / ${counts.unverified} unverified / ${counts.contradicted} contradicted / ${counts.insufficient} insufficient / ${counts.disproven} disproven`,
    `- Generator: agh-research-report ${plan.pluginVersion}`,
  ]
  if (plan.evidence.length > 0) {
    const provenance = originUnverifiedCount === 0
      ? `${originVerifiedCount} origin-verified / 0 caller-supplied`
      : `${originVerifiedCount} origin-verified / ${originUnverifiedCount} caller-supplied (origin UNVERIFIED — the ledger proves byte stability, not the origin)`
    lines.push(`- Evidence provenance: ${provenance}`)
  }
  if (originUnverifiedClaims > 0) {
    lines.push(`- Origin-unverified claims: ${originUnverifiedClaims} (byte-level check only; their evidence content was caller-supplied)`)
  }
  if (truncatedEvidenceCount > 0) {
    lines.push(`- Evidence truncation: ${truncatedEvidenceCount} snapshot(s) were capped by the fetch; claims were checked against the stored partial bytes`)
  }
  const flaggedCount = counts.unverified + counts.contradicted + counts.insufficient + counts.disproven
  if (flaggedCount > 0) {
    lines.push(`- Marker legend: ${UNVERIFIED_MARK} unverified · ${INSUFFICIENT_MARK} insufficient · ${CONTRADICTED_MARK} contradicted · ${DISPROVEN_MARK} disproven`)
  }
  lines.push('')

  for (const section of plan.request.sections) {
    lines.push(`## ${section.heading}`, '')
    for (const paragraph of section.paragraphs) {
      const marks = []
      for (const claimId of paragraph.claimIds ?? []) {
        const verdict = verdictByClaim.get(claimId)
        if (verdict?.status === 'unverified') marks.push(UNVERIFIED_MARK)
        if (verdict?.status === 'insufficient') marks.push(INSUFFICIENT_MARK)
        if (verdict?.status === 'contradicted') marks.push(CONTRADICTED_MARK)
        if (verdict?.status === 'disproven') marks.push(DISPROVEN_MARK)
      }
      lines.push(marks.length === 0 ? paragraph.text : `${paragraph.text} ${marks.join(' ')}`, '')
      const claimIds = paragraph.claimIds ?? []
      if (claimIds.length > 0) {
        const refs = claimIds.map((claimId) => {
          const claim = claimById.get(claimId)
          const verdict = verdictByClaim.get(claimId)
          const evidenceIds = claim?.evidenceIds ?? []
          return `${claimId} (${verdict?.status ?? 'unregistered'})${evidenceIds.length === 0 ? '' : ` → ${evidenceIds.join(', ')}`}`
        })
        lines.push(`_Claims: ${refs.join('; ')}_`, '')
      }
    }
  }

  lines.push('## Appendix A: Claim verification', '')
  if (plan.verdicts.length === 0) {
    lines.push('No claims were registered.', '')
  } else {
    lines.push('| Claim | Verdict | Evidence | Note |', '|---|---|---|---|')
    for (const verdict of plan.verdicts) {
      const claim = claimById.get(verdict.claimId)
      lines.push(`| ${cell(verdict.claimId)} | ${verdictMark(verdict)} | ${cell((claim?.evidenceIds ?? []).join(', '))} | ${cell(verdict.note ?? '')} |`)
    }
    lines.push('')
    if (plan.bundledEvidence === true) {
      lines.push('_Bound evidence snapshots are bundled under `evidence/<sha256>` in this report directory._', '')
    }
  }

  lines.push('## Appendix B: Evidence list', '')
  if (plan.evidence.length === 0) {
    lines.push('No evidence was bound.', '')
  } else {
    lines.push('| Id | Title | Origin | SHA-256 | Captured | Provenance |', '|---|---|---|---|---|---|')
    for (const record of plan.evidence) {
      const provenanceParts = [record.originVerified === true ? '✅ origin verified' : '⚠ origin UNVERIFIED']
      if (record.originStatus !== undefined) provenanceParts.push(`HTTP ${record.originStatus}`)
      if (record.originContentKind !== undefined) provenanceParts.push(record.originContentKind)
      if (record.originTruncated === true) provenanceParts.push('⚠ truncated')
      if (record.requestedOrigin !== undefined) provenanceParts.push(`redirected from ${record.requestedOrigin}`)
      if (record.sourceFile !== undefined) provenanceParts.push(`source file ${record.sourceFile.path}`)
      lines.push(
        `| ${cell(record.id)} | ${cell(record.title)} | ${cell(record.origin)} | \`${record.hash}\` | ${record.capturedAt} | ${cell(provenanceParts.join(' · '))} |`,
      )
    }
    lines.push('')
  }

  lines.push(
    '## Appendix C: Seal',
    '',
    `- Manifest: \`manifest.json\` (schema ${MANIFEST_SCHEMA})`,
    `- Config fingerprint: \`${plan.fingerprint}\``,
    `- Generated: ${plan.generatedAt} (UTC)`,
    '',
  )

  lines.push('## Appendix D: Disconfirmation log (证伪记录)', '')
  const falsified = plan.verdicts.filter((verdict) => verdict.status === 'contradicted' || verdict.status === 'disproven')
  if (falsified.length === 0) {
    lines.push('No claims were contradicted or disproven.', '')
  } else {
    lines.push('| Claim | Verdict | Evidence | Note |', '|---|---|---|---|')
    for (const verdict of falsified) {
      const claim = claimById.get(verdict.claimId)
      lines.push(`| ${cell(verdict.claimId)} | ${verdictMark(verdict)} | ${cell((claim?.evidenceIds ?? []).join(', '))} | ${cell(verdict.note ?? '')} |`)
    }
    lines.push('')
  }
  return `${lines.join('\n').replace(/\n{3,}/gu, '\n\n')}\n`
}

export function buildManifest(plan, reportSha256, files) {
  return {
    schema: MANIFEST_SCHEMA,
    title: plan.request.title,
    topic: plan.request.topic,
    generatedAt: plan.generatedAt,
    generator: `agh-research-report ${plan.pluginVersion}`,
    reportFile: 'report.md',
    reportSha256,
    configFingerprint: plan.fingerprint,
    evidence: plan.evidence.map((record) => ({
      id: record.id,
      sha256: record.hash,
      origin: record.origin,
      title: record.title,
      capturedAt: record.capturedAt,
      bytes: record.bytes,
      ...(record.originVerified === true ? { originVerified: true } : {}),
      ...(record.originUnverified === true ? { originUnverified: true } : {}),
      ...(record.requestedOrigin === undefined ? {} : { requestedOrigin: record.requestedOrigin }),
      ...(record.originStatus === undefined ? {} : { originStatus: record.originStatus }),
      ...(record.originTruncated === true ? { originTruncated: true } : {}),
      ...(record.originContentKind === undefined ? {} : { originContentKind: record.originContentKind }),
      ...(record.sourceFile === undefined ? {} : { sourceFile: record.sourceFile }),
    })),
    ...(files === undefined ? {} : { files }),
    claims: plan.request.claims.map((claim) => ({ id: claim.id, text: claim.text, evidenceIds: claim.evidenceIds })),
    verdicts: plan.verdicts,
  }
}

export function serializeManifest(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`
}

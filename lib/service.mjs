// The local research-report service: ledger orchestration, capture policy,
// claim verification, report sealing and the read-back views the tools expose.
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { EvidenceLedger, LedgerError, sha256Of } from './ledger.mjs'
import { verifyClaimText } from './verify.mjs'
import {
  buildManifest,
  configFingerprint,
  renderReportMarkdown,
  RequestValidationError,
  serializeManifest,
  slugify,
  validateAssembleRequest,
  versionIdOf,
} from './report.mjs'
import { CaptureError, captureFromFile, captureFromUrl, isUrlOrigin } from './gather.mjs'

export const VERSION = '0.5.8'

const DEFAULTS = {
  ledgerRoot: '.research-ledger',
  reportRoot: 'research-reports',
  workspaceRoot: undefined,
  maxEvidenceBytes: 2 * 1024 * 1024,
  maxEvidencePerReport: 200,
  fetchTimeoutMs: 20_000,
  includeEvidence: 'bound',
  maxSourceFileBytes: 16 * 1024 * 1024,
}

export function resolveConfig(raw = {}) {
  const merged = { ...DEFAULTS, ...raw }
  const positive = (name, value) => {
    if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`${name} must be a positive safe integer, got ${String(value)}`)
    return value
  }
  if (merged.includeEvidence !== 'bound' && merged.includeEvidence !== 'none') {
    throw new TypeError(`includeEvidence must be "bound" or "none", got ${JSON.stringify(merged.includeEvidence)}`)
  }
  return {
    ledgerRoot: path.resolve(merged.ledgerRoot),
    reportRoot: path.resolve(merged.reportRoot),
    workspaceRoot: merged.workspaceRoot === undefined ? path.resolve(process.cwd()) : path.resolve(merged.workspaceRoot),
    maxEvidenceBytes: positive('maxEvidenceBytes', merged.maxEvidenceBytes),
    maxEvidencePerReport: positive('maxEvidencePerReport', merged.maxEvidencePerReport),
    fetchTimeoutMs: positive('fetchTimeoutMs', merged.fetchTimeoutMs),
    includeEvidence: merged.includeEvidence,
    maxSourceFileBytes: positive('maxSourceFileBytes', merged.maxSourceFileBytes),
  }
}

export class ResearchReportError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ResearchReportError'
    this.code = code
  }
}

function isoNow() {
  return new Date().toISOString()
}

function viewOf(record) {
  return {
    id: record.id,
    hash: record.hash,
    title: record.title,
    origin: record.origin,
    capturedAt: record.capturedAt,
    bytes: record.bytes,
    ...(record.originVerified === true ? { originVerified: true } : { originUnverified: true }),
    ...(record.requestedOrigin === undefined ? {} : { requestedOrigin: record.requestedOrigin }),
    ...(record.originStatus === undefined ? {} : { originStatus: record.originStatus }),
    ...(record.originTruncated === true ? { originTruncated: true } : {}),
    ...(record.originContentKind === undefined ? {} : { originContentKind: record.originContentKind }),
    ...(record.sourceFile === undefined ? {} : { sourceFile: record.sourceFile }),
  }
}

export class LocalResearchReportService {
  constructor(rawConfig = {}) {
    this.config = resolveConfig(rawConfig)
    this.ledger = new EvidenceLedger(this.config.ledgerRoot)
  }

  get workspaceRoot() {
    return this.config.workspaceRoot
  }

  /**
   * Register one evidence snapshot. `content` inline is used verbatim (origin
   * asserted, not verified); otherwise the origin is captured — URL over fetch,
   * workspace path from disk — and marked origin-verified.
   */
  async addEvidence(input) {
    const origin = typeof input.origin === 'string' ? input.origin.trim() : ''
    if (origin === '') throw new ResearchReportError('INVALID_INPUT', 'origin must be a non-empty URL, DOI or workspace-relative path')
    const title = typeof input.title === 'string' && input.title.trim() !== '' ? input.title.trim() : origin
    const capturedAt = typeof input.capturedAt === 'string' && input.capturedAt.trim() !== '' ? input.capturedAt.trim() : isoNow()
    if (Number.isNaN(Date.parse(capturedAt))) {
      throw new ResearchReportError('INVALID_INPUT', `capturedAt ${JSON.stringify(capturedAt)} is not a parseable timestamp`)
    }
    let content = typeof input.content === 'string' ? input.content : undefined
    let capture
    if (content === undefined) {
      if (isUrlOrigin(origin)) {
        capture = await captureFromUrl(origin, {
          timeoutMs: this.config.fetchTimeoutMs,
          maxBytes: this.config.maxEvidenceBytes,
        })
        content = capture.content
      } else {
        const file = await captureFromFile(this.workspaceRoot, origin, { maxBytes: this.config.maxSourceFileBytes })
        content = file.content
        capture = {
          content,
          finalUrl: file.rel,
          contentKind: 'text',
          file: { path: file.rel, sha256: sha256OfBytes(file.bytes), bytes: file.bytes.byteLength, mediaType: file.mediaType },
        }
      }
    }
    if (Buffer.byteLength(content, 'utf8') > this.config.maxEvidenceBytes) {
      throw new ResearchReportError(
        'TOO_LARGE',
        `evidence content is ${Buffer.byteLength(content, 'utf8')} bytes, above the configured maxEvidenceBytes ${this.config.maxEvidenceBytes}`,
      )
    }
    let sourceFile
    if (typeof input.sourceFile === 'string' && input.sourceFile.trim() !== '') {
      const file = await captureFromFile(this.workspaceRoot, input.sourceFile, { maxBytes: this.config.maxSourceFileBytes })
      const blobHash = await this.ledger.putBlob(file.bytes)
      sourceFile = { path: file.rel, sha256: blobHash, bytes: file.bytes.byteLength, mediaType: file.mediaType }
    }
    let outcome
    try {
      outcome = await this.ledger.putEvidence({
        ...(typeof input.id === 'string' && input.id.trim() !== '' ? { id: input.id.trim() } : {}),
        title,
        origin,
        content,
        capturedAt,
        ...(capture === undefined
          ? {}
          : {
              originVerified: true,
              ...(capture.finalUrl === origin ? {} : { requestedOrigin: origin }),
              ...(capture.status === undefined ? {} : { originStatus: capture.status }),
              ...(capture.truncated === true ? { originTruncated: true } : {}),
              ...(capture.contentKind === undefined ? {} : { originContentKind: capture.contentKind }),
            }),
        ...(sourceFile === undefined ? {} : { sourceFile }),
        ...(typeof input.journal === 'string' ? { journal: input.journal } : {}),
        ...(typeof input.year === 'string' ? { year: input.year } : {}),
      })
    } catch (error) {
      if (error instanceof LedgerError) throw new ResearchReportError(error.code, error.message)
      throw error
    }
    return { evidenceId: outcome.record.id, ...viewOf(outcome.record), deduplicated: outcome.created === false }
  }

  /** Resolve the bound evidence records for a set of ids, in first-seen order. */
  async boundEvidence(evidenceIds) {
    const out = []
    const seen = new Set()
    for (const id of evidenceIds) {
      if (seen.has(id)) continue
      seen.add(id)
      const record = await this.ledger.getEvidence(id)
      if (record === undefined) throw new ResearchReportError('UNKNOWN_EVIDENCE', `evidence id "${id}" is not registered in the ledger`)
      out.push(record)
    }
    return out
  }

  async allocateReportDir(topic, at) {
    const base = path.join(this.config.reportRoot, slugify(topic))
    await mkdir(base, { recursive: true })
    const version = versionIdOf(at)
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const candidate = path.join(base, attempt === 0 ? version : `${version}-${attempt + 1}`)
      try {
        await mkdir(candidate, { recursive: false })
        return candidate
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
      }
    }
    throw new ResearchReportError('REPORT_DIR', `cannot allocate a report directory under ${base}`)
  }

  /**
   * Assemble and seal one report. Every claim is verified against the stored
   * snapshot bytes before rendering; nothing is silently dropped.
   */
  async assemble(request) {
    validateAssembleRequest(request, this.config)
    const registered = await this.ledger.registerClaims(
      request.claims.map((claim) => ({ id: claim.id, text: claim.text, evidenceIds: claim.evidenceIds })),
      isoNow(),
    )
    const claimById = new Map(registered.map((claim) => [claim.id, claim]))
    const evidenceIds = []
    for (const claim of registered) for (const id of claim.evidenceIds) evidenceIds.push(id)
    const evidence = await this.boundEvidence(evidenceIds)

    const prior = await this.ledger.latestVerdicts()
    const contents = new Map()
    const integrity = new Map()
    for (const record of evidence) {
      const read = await this.ledger.readContent(record.id)
      if (read === undefined) throw new ResearchReportError('UNKNOWN_EVIDENCE', `evidence id "${record.id}" vanished from the ledger`)
      contents.set(record.id, read.content)
      integrity.set(record.id, read.integrity)
    }

    const verdicts = []
    const at = isoNow()
    let driftCount = 0
    for (const claim of registered) {
      const bound = claim.evidenceIds
      const broken = bound.filter((id) => integrity.get(id) !== 'ok')
      let status
      let note
      if (bound.length > 0 && broken.length > 0) {
        status = 'contradicted'
        note = `bound evidence failed its integrity re-check: ${broken.join(', ')} (tampered or missing object; snapshots are never repaired)`
      } else {
        const outcome = verifyClaimText(claim.text, bound.map((id) => contents.get(id) ?? ''))
        status = outcome.status
        note = outcome.note
      }
      const originUnverifiedIds = bound.filter((id) => evidence.find((record) => record.id === id)?.originVerified !== true)
      const verdict = {
        claimId: claim.id,
        status,
        note,
        ...(originUnverifiedIds.length === 0 ? {} : { originUnverified: true, originUnverifiedEvidenceIds: originUnverifiedIds }),
      }
      const before = prior.get(claim.id)
      if (before?.status === 'verified' && status !== 'verified') driftCount += 1
      verdicts.push(verdict)
      await this.ledger.recordVerdict({ claimId: claim.id, status, note, ...(originUnverifiedIds.length === 0 ? {} : { originUnverified: true, originUnverifiedEvidenceIds: originUnverifiedIds }) }, at)
      if (status === 'disproven' || status === 'contradicted') {
        await this.ledger.recordDisproof(
          {
            claimHash: sha256Of(claim.text),
            claimId: claim.id,
            text: claim.text,
            evidenceHashes: evidence.filter((record) => bound.includes(record.id)).map((record) => record.hash).sort(),
            note,
          },
          at,
        )
      }
    }

    const counts = { verified: 0, unverified: 0, contradicted: 0, insufficient: 0, disproven: 0 }
    for (const verdict of verdicts) counts[verdict.status] += 1

    const generatedAt = at
    const plan = {
      request,
      verdicts,
      evidence: evidence.map((record) => viewOf(record)),
      generatedAt,
      fingerprint: configFingerprint(this.config),
      pluginVersion: VERSION,
      driftCount,
      bundledEvidence: this.config.includeEvidence === 'bound' && evidence.length > 0,
    }
    const markdown = renderReportMarkdown(plan)
    const reportDir = await this.allocateReportDir(request.topic, new Date(generatedAt))
    const files = [{ path: 'report.md', sha256: sha256Of(markdown), bytes: Buffer.byteLength(markdown, 'utf8') }]
    await mkdir(reportDir, { recursive: true })
    await writeFile(path.join(reportDir, 'report.md'), markdown, 'utf8')
    let bundledEvidenceCount = 0
    if (plan.bundledEvidence === true) {
      for (const record of evidence) {
        const target = path.join(reportDir, 'evidence', record.hash)
        await mkdir(path.dirname(target), { recursive: true })
        const content = contents.get(record.id) ?? ''
        await writeFile(target, content, 'utf8')
        files.push({ path: `evidence/${record.hash}`, sha256: sha256Of(content), bytes: Buffer.byteLength(content, 'utf8') })
        bundledEvidenceCount += 1
      }
    }

    const manifest = buildManifest(plan, files[0].sha256, files)
    const manifestText = serializeManifest(manifest)
    await writeFile(path.join(reportDir, 'manifest.json'), manifestText, 'utf8')
    const sealHash = createHash('sha256').update(manifestText, 'utf8').digest('hex')

    return {
      kind: 'sealed',
      reportDir,
      reportFile: path.join(reportDir, 'report.md'),
      manifestFile: path.join(reportDir, 'manifest.json'),
      sealHash,
      verdicts,
      counts,
      evidenceCount: evidence.length,
      driftCount,
      bundledEvidenceCount,
    }
  }

  /** Read back ledger state: evidence, claims, latest verdicts. */
  async query({ evidenceIds = [], claimIds = [], includeContent = false } = {}) {
    const allEvidence = await this.ledger.listEvidence()
    const allClaims = await this.ledger.listClaims()
    const verdicts = await this.ledger.latestVerdicts()
    const evidenceFilter = new Set(evidenceIds)
    const claimFilter = new Set(claimIds)
    const evidenceOut = []
    for (const record of allEvidence) {
      if (evidenceFilter.size > 0 && !evidenceFilter.has(record.id)) continue
      const view = viewOf(record)
      if (includeContent) {
        const read = await this.ledger.readContent(record.id)
        evidenceOut.push({ ...view, integrity: read?.integrity ?? 'missing', ...(read === undefined ? {} : { content: read.content }) })
      } else {
        const read = await this.ledger.readContent(record.id)
        evidenceOut.push({ ...view, integrity: read?.integrity ?? 'missing' })
      }
    }
    const claimsOut = allClaims
      .filter((claim) => claimFilter.size === 0 || claimFilter.has(claim.id))
      .map((claim) => ({ ...claim, verdict: verdicts.get(claim.id) ?? null }))
    return { evidence: evidenceOut, claims: claimsOut }
  }

  /** Render the full claim → evidence → verdict trail as markdown. */
  async trail({ claimIds = [] } = {}) {
    const { evidence, claims } = await this.query({ claimIds })
    const byId = new Map(evidence.map((record) => [record.id, record]))
    const lines = ['# Research trail', '']
    if (claims.length === 0) {
      lines.push('No claims are registered in this ledger.', '')
    }
    for (const claim of claims) {
      const verdict = claim.verdict
      lines.push(`## ${claim.id} — ${verdict?.status ?? 'unregistered'}`, '')
      lines.push(`Claim: ${claim.text}`, '')
      if (claim.evidenceIds.length === 0) lines.push('- Evidence: none bound', '')
      for (const id of claim.evidenceIds) {
        const record = byId.get(id)
        if (record === undefined) {
          lines.push(`- Evidence ${id}: NOT REGISTERED`)
          continue
        }
        lines.push(`- Evidence ${record.id} · ${record.title} · \`${record.hash}\` · ${record.origin} · integrity ${record.integrity} · ${record.originVerified === true ? 'origin verified' : 'origin UNVERIFIED'}`)
      }
      lines.push('', `Verdict note: ${verdict?.note ?? 'no verdict recorded'}`, '')
    }
    return lines.join('\n')
  }
}

function sha256OfBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

// AGH community plugin main — verifiable research reports.
//
// Upstream is a harness plugin bundling a content-addressed evidence ledger,
// byte-level claim verification, tamper-evident sealed reports with per-claim
// verdicts, and four model-facing tools. This package maps that engine onto AGH
// tool and skill surfaces:
//   tools  evidence_add / research_report / ledger_query / research_trail
//   skills research-report-workflow operating procedure
//
// Deliberately not reproduced (host-side surfaces): the browser result card,
// the slash-command palette, session-store projections, background jobs,
// Ed25519 signing and the optional model advisory review. Every omission fails
// visibly rather than pretending to succeed.
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LocalResearchReportService, VERSION } from './lib/service.mjs'

export const name = 'research-report'
export const inject = ['tools', 'skills']

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

// evidence_add writes the ledger and may fetch an origin.
const WRITE_META = { isReadOnly: false, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true }
// research_report writes report files locally; no network.
const SEAL_META = { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false }
// ledger_query / research_trail only read the ledger.
const READ_META = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }

function str(description) {
  return { [Kind]: 'String', [Optional]: 'Optional', type: 'string', description }
}

function num(description) {
  return { [Kind]: 'Number', [Optional]: 'Optional', type: 'number', description }
}

function bool(description) {
  return { [Kind]: 'Boolean', [Optional]: 'Optional', type: 'boolean', description }
}

function obj(properties, required = []) {
  return {
    [Kind]: 'Object',
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length === 0 ? {} : { required }),
  }
}

function arr(description, items) {
  return { [Kind]: 'Array', [Optional]: 'Optional', type: 'array', description, items }
}

function headers(text) {
  return { content: [{ type: 'text', text }] }
}

function json(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}

function fail(message) {
  return { content: [{ type: 'text', text: `research-report: ${message}` }], isError: true }
}

function describeError(error) {
  if (error && typeof error === 'object' && typeof error.message === 'string') {
    const code = typeof error.code === 'string' ? error.code : error.name
    return code ? `${code}: ${error.message}` : error.message
  }
  return String(error)
}

const evidenceAddParameters = obj(
  {
    origin: {
      [Kind]: 'String',
      type: 'string',
      description: 'Where the evidence comes from: an http(s) URL or a workspace-relative file path.',
    },
    content: str('Verbatim snapshot text. Omit to capture the origin (URL fetch or file read) and be origin-verified.'),
    title: str('Human-readable title; defaults to the origin.'),
    id: str('Caller-chosen evidence id; defaults to ev-<hash prefix>. Reusing an id with different content is refused.'),
    capturedAt: str('ISO-8601 capture time; defaults to now.'),
    sourceFile: str('Optional workspace-relative original file whose exact bytes are preserved in the ledger blob store.'),
    journal: str('Optional journal name or venue recorded with the registration.'),
    year: str('Optional publication year recorded with the registration.'),
  },
  ['origin'],
)

const researchReportParameters = obj(
  {
    title: { [Kind]: 'String', type: 'string', description: 'Report title, non-empty.' },
    topic: { [Kind]: 'String', type: 'string', description: 'Report topic; also names the report directory slug.' },
    sections: {
      [Kind]: 'Array',
      type: 'array',
      description: 'Ordered report sections; each paragraph may cite registered claim ids.',
      items: obj(
        {
          heading: { [Kind]: 'String', type: 'string', description: 'Section heading, non-empty.' },
          paragraphs: {
            [Kind]: 'Array',
            type: 'array',
            items: obj(
              {
                text: { [Kind]: 'String', type: 'string', description: 'Paragraph text.' },
                claimIds: arr('Claim ids this paragraph rests on.', { [Kind]: 'String', type: 'string' }),
              },
              ['text'],
            ),
          },
        },
        ['heading', 'paragraphs'],
      ),
    },
    claims: {
      [Kind]: 'Array',
      type: 'array',
      description: 'Claims to register and verify; each binds one or more evidence ids.',
      items: obj(
        {
          id: { [Kind]: 'String', type: 'string', description: 'Stable claim id.' },
          text: { [Kind]: 'String', type: 'string', description: 'Claim text; numbers and quoted spans are checked against the evidence bytes.' },
          evidenceIds: arr('Registered evidence ids bound to this claim.', { [Kind]: 'String', type: 'string' }),
        },
        ['id', 'text', 'evidenceIds'],
      ),
    },
  },
  ['title', 'topic', 'sections'],
)

const ledgerQueryParameters = obj({
  evidenceIds: arr('Only return these evidence ids.', { [Kind]: 'String', type: 'string' }),
  claimIds: arr('Only return these claim ids.', { [Kind]: 'String', type: 'string' }),
  includeContent: bool('Include the stored snapshot text for each returned evidence record.'),
})

const researchTrailParameters = obj({
  claimIds: arr('Only render these claim ids.', { [Kind]: 'String', type: 'string' }),
})

/** One service instance per plugin mount, configured from the environment. */
function createService() {
  const env = process.env
  const int = (value) => {
    if (typeof value !== 'string' || value.trim() === '') return undefined
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
  }
  return new LocalResearchReportService({
    ...(env.AGH_RESEARCH_REPORT_LEDGER_ROOT ? { ledgerRoot: env.AGH_RESEARCH_REPORT_LEDGER_ROOT } : {}),
    ...(env.AGH_RESEARCH_REPORT_REPORT_ROOT ? { reportRoot: env.AGH_RESEARCH_REPORT_REPORT_ROOT } : {}),
    ...(env.AGH_RESEARCH_REPORT_WORKSPACE_ROOT ? { workspaceRoot: env.AGH_RESEARCH_REPORT_WORKSPACE_ROOT } : {}),
    ...(int(env.AGH_RESEARCH_REPORT_MAX_EVIDENCE_BYTES) === undefined
      ? {}
      : { maxEvidenceBytes: int(env.AGH_RESEARCH_REPORT_MAX_EVIDENCE_BYTES) }),
    ...(int(env.AGH_RESEARCH_REPORT_MAX_EVIDENCE_PER_REPORT) === undefined
      ? {}
      : { maxEvidencePerReport: int(env.AGH_RESEARCH_REPORT_MAX_EVIDENCE_PER_REPORT) }),
    ...(int(env.AGH_RESEARCH_REPORT_FETCH_TIMEOUT_MS) === undefined
      ? {}
      : { fetchTimeoutMs: int(env.AGH_RESEARCH_REPORT_FETCH_TIMEOUT_MS) }),
    ...(env.AGH_RESEARCH_REPORT_INCLUDE_EVIDENCE === 'none' ? { includeEvidence: 'none' } : {}),
  })
}

export function apply(ctx) {
  const service = createService()
  const root = dirname(fileURLToPath(import.meta.url))

  ctx.tools.register({
    name: 'evidence_add',
    description: [
      'Register one evidence snapshot in the verifiable research ledger.',
      '',
      'Pass `content` inline when you already hold the text; otherwise the origin is captured for you — an http(s) URL is fetched, a workspace-relative path is read from disk. Snapshots are content-addressed and immutable: identical content is stored once, and a reused id with different bytes is refused. Captured bytes are marked origin-verified; inline bytes are marked origin-unverified, because the ledger proves the bytes are unchanged, not that they came from the stated origin.',
      '',
      'Returns the evidence id and its SHA-256 hash; bind that id to claims in research_report.',
    ].join('\n'),
    parameters: evidenceAddParameters,
    meta: { ...WRITE_META },
    execute: async (args) => {
      try {
        const value = await service.addEvidence(args && typeof args === 'object' ? args : {})
        return json({ ok: true, ...value })
      } catch (error) {
        return fail(describeError(error))
      }
    },
  })

  ctx.tools.register({
    name: 'research_report',
    description: [
      'Assemble and seal one verifiable research report from ledger evidence.',
      '',
      'Every registered claim is re-verified against the stored snapshot bytes before rendering: numbers and quoted spans must be locatable verbatim. Claims that are unverified, insufficient, contradicted or disproven keep a visible marker in the body and in Appendix A — nothing is papered over. The report directory receives report.md plus manifest.json; the seal is the SHA-256 of the exact manifest bytes, so re-hashing the sealed files reproduces it.',
      '',
      'Returns the report directory, both file paths, the seal hash and the per-claim verdicts.',
    ].join('\n'),
    parameters: researchReportParameters,
    meta: { ...SEAL_META },
    execute: async (args) => {
      try {
        const input = args && typeof args === 'object' ? args : {}
        if (!Array.isArray(input.sections) || input.sections.length === 0) {
          return fail('sections must contain at least one section with a heading and paragraphs')
        }
        const value = await service.assemble({
          title: input.title,
          topic: input.topic,
          sections: input.sections,
          claims: Array.isArray(input.claims) ? input.claims : [],
        })
        return json(value)
      } catch (error) {
        return fail(describeError(error))
      }
    },
  })

  ctx.tools.register({
    name: 'ledger_query',
    description:
      'Read the evidence ledger back: registered evidence with its origin provenance and integrity state (ok / tampered / missing), registered claims and the latest verdict per claim. Read-only.',
    parameters: ledgerQueryParameters,
    meta: { ...READ_META },
    execute: async (args) => {
      try {
        const input = args && typeof args === 'object' ? args : {}
        const value = await service.query({
          evidenceIds: Array.isArray(input.evidenceIds) ? input.evidenceIds : [],
          claimIds: Array.isArray(input.claimIds) ? input.claimIds : [],
          includeContent: input.includeContent === true,
        })
        return json({ ok: true, ...value })
      } catch (error) {
        return fail(describeError(error))
      }
    },
  })

  ctx.tools.register({
    name: 'research_trail',
    description:
      'Render the full claim → evidence → verdict trail for review as markdown, including each bound snapshot hash, provenance and integrity state. Read-only.',
    parameters: researchTrailParameters,
    meta: { ...READ_META },
    execute: async (args) => {
      try {
        const input = args && typeof args === 'object' ? args : {}
        const text = await service.trail({ claimIds: Array.isArray(input.claimIds) ? input.claimIds : [] })
        return headers(text)
      } catch (error) {
        return fail(describeError(error))
      }
    },
  })

  ctx.skills.register({
    name: 'research-report-workflow',
    description: 'Operate the verifiable research-report engine: capture evidence, bind claims, seal a report, audit the trail.',
    body: readFileSync(resolve(root, 'SKILL.md'), 'utf8'),
  })

  ctx.logger?.info?.(`research-report ${VERSION}: registered 4 tools and 1 skill`)
}

export const main = { name, inject, apply }

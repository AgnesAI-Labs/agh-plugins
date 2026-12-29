/* Team hub provider for the Agnes Harness workbench.
 *
 * Upstream this package was a browser-half extension for a separate task board: it mounted
 * three rendering seats, drove the board's in-process action applier to start a run, and
 * mirrored claimed issues as cards. An AGH plugin has no board seat, so the conversion keeps
 * everything that is protocol rather than chrome:
 *
 *   - registration, heartbeat and claimable-issue listing;
 *   - the lease protocol (claim -> renew -> settle) with the claim ledger under AGH_HOME;
 *   - settlement mapping (only `succeeded` enters review, everything else is `failed`, summary
 *     clipped to 4000 characters, every write-back names its attempt);
 *   - comments both ways and decision questions carrying an ask id and version;
 *   - the same refusal classification: a deterministic 4xx is final, while 401/408/429 and a
 *     4xx without the hub's error envelope stay retryable.
 *
 * The hub is an external service documented by this package, never a host gap: an unreachable
 * or unconfigured hub answers with readable text and an `isError` result, and no tool throws.
 */

import fs from 'node:fs'
import { TeamHubClient } from './lib/hub-client.mjs'
import {
  claimEntry,
  describeSettings,
  note,
  readState,
  resolveSettings,
  stateFile,
  withClaim,
  withoutClaim,
  writeState,
} from './lib/config.mjs'
import {
  CLAIMABLE_STATUSES,
  CLIENT_VERSION,
  COMMENT_LIMIT_BYTES,
  EXECUTION_SUMMARY_LIMIT,
  HEARTBEAT_INTERVAL_MS,
  HUB_API_PREFIX,
  HUB_PROTOCOL_HEADER,
  HUB_PROTOCOL_VERSION,
  ISSUE_STATUSES,
  LEASE_RENEW_INTERVAL_MS,
  QUESTION_REPORT_MAX_LENGTH,
  byteLength,
} from './lib/protocol.mjs'
import { buildSettleBody, clipSummary, isFinalRefusal } from './lib/settlement.mjs'

const Kind = Symbol.for('TypeBox.Kind')

const str = (options = {}) => ({ [Kind]: 'String', type: 'string', ...options })
const num = (options = {}) => ({ [Kind]: 'Number', type: 'number', ...options })
const bool = (options = {}) => ({ [Kind]: 'Boolean', type: 'boolean', ...options })
const arr = (items, options = {}) => ({ [Kind]: 'Array', type: 'array', items, ...options })
const obj = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const READ_META = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: true,
}

const LOCAL_READ_META = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
}

const WRITE_META = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: true,
}

const text = (value) => ({ content: [{ type: 'text', text: String(value) }] })
const json = (value) => text(JSON.stringify(value, null, 2))
const fail = (value) => ({ content: [{ type: 'text', text: String(value) }], isError: true })

function describeError(error) {
  const code = typeof error?.code === 'string' ? error.code : 'ERROR'
  const status = typeof error?.status === 'number' ? error.status : 0
  const message = error instanceof Error ? error.message : String(error)
  return `${code}${status === 0 ? '' : ` (HTTP ${status})`}: ${message}`
}

/** Every tool body funnels through here, so no failure ever escapes as an uncaught throw. */
function guarded(label, inner) {
  return async (args, ctx) => {
    try {
      return await inner(args ?? {}, ctx)
    } catch (error) {
      return fail(`${label} failed: ${describeError(error)}`)
    }
  }
}

const EMPTY = obj({})

export function createSettings(config = {}, env = process.env) {
  return () => {
    const base = resolveSettings(env)
    const hubUrl = typeof config.hubUrl === 'string' && config.hubUrl.trim() !== '' ? config.hubUrl.trim() : base.hubUrl
    const teamId = typeof config.teamId === 'string' && config.teamId.trim() !== '' ? config.teamId.trim() : base.teamId
    const tokenRef = typeof config.tokenRef === 'string' && config.tokenRef.trim() !== '' ? config.tokenRef.trim() : base.tokenRef
    const hostname = typeof config.hostname === 'string' && config.hostname.trim() !== '' ? config.hostname.trim() : base.hostname
    const named = tokenRef === base.tokenRef ? base.token : env[tokenRef]
    const token = typeof named === 'string' ? named.trim() : ''
    const members = Array.isArray(config.members) && config.members.length > 0
      ? config.members
        .filter((member) => member !== null && typeof member === 'object')
        .map((member) => ({
          memberId: typeof member.memberId === 'string' ? member.memberId.trim() : '',
          presetId: typeof member.presetId === 'string' ? member.presetId.trim() : '',
          ...(typeof member.model === 'string' && member.model.trim() !== '' ? { model: member.model.trim() } : {}),
        }))
      : base.members
    return { hubUrl, teamId, token, tokenRef, hostname, members }
  }
}

function createTools({ config = {}, env = process.env, fetchImpl } = {}) {
  const settings = createSettings(config, env)
  const client = new TeamHubClient({ settings, fetch: fetchImpl })
  const ledgerFile = () => stateFile(env)

  const statusTool = {
    name: 'team_hub_status',
    description:
      'Show the team hub configuration this host would use: hub URL, team id, hostname, announced members, whether a Host Token is configured (never its value), the protocol constants, and the local claim ledger with any pending lease. Read-only and offline.',
    parameters: EMPTY,
    meta: LOCAL_READ_META,
    execute: guarded('team_hub_status', async () => {
      const current = settings()
      let state = { hostId: '', hostname: '', registeredAt: 0, claims: {}, notes: [] }
      let readable = true
      try {
        state = readState(ledgerFile())
      } catch {
        readable = false
      }
      const claims = Object.entries(state.claims ?? {}).map(([issueId, entry]) => ({
        issueId,
        attemptId: entry?.attemptId ?? null,
        leaseExpiresAt: entry?.leaseExpiresAt ?? null,
        title: entry?.title ?? '',
      }))
      return json({
        configured: current.hubUrl !== '' && current.teamId !== '' && current.token !== '',
        hub: describeSettings(current),
        protocol: {
          version: HUB_PROTOCOL_VERSION,
          header: HUB_PROTOCOL_HEADER,
          apiPrefix: HUB_API_PREFIX,
          clientVersion: CLIENT_VERSION,
          heartbeatMs: HEARTBEAT_INTERVAL_MS,
          leaseRenewMs: LEASE_RENEW_INTERVAL_MS,
          summaryLimit: EXECUTION_SUMMARY_LIMIT,
          commentLimitBytes: COMMENT_LIMIT_BYTES,
          questionLimit: QUESTION_REPORT_MAX_LENGTH,
          statuses: ISSUE_STATUSES,
        },
        ledger: {
          path: ledgerFile(),
          readable,
          hostId: state.hostId,
          hostname: state.hostname,
          registeredAt: state.registeredAt,
          claims,
          notes: state.notes ?? [],
        },
        reminders: [
          current.hubUrl === '' || current.teamId === '' ? 'set TEAM_HUB_URL and TEAM_HUB_TEAM_ID' : null,
          current.token === '' ? `set the Host Token in the ${current.tokenRef} environment variable` : null,
          state.hostId === '' ? 'register this host with team_host_register before claiming an issue' : null,
        ].filter((item) => item !== null),
      })
    }),
  }

  const issuesTool = {
    name: 'team_issues',
    description:
      'List the team hub issues waiting for this host: GET /issues filtered by this host id and by status (default assigned,waiting_host). Read-only; every issue it returns is claimable by team_claim.',
    parameters: obj({
      hostId: str({ description: 'Host id to filter by. Defaults to the id stored when this host registered.' }),
      statuses: str({ description: 'Comma separated hub statuses. Defaults to assigned,waiting_host.' }),
    }),
    meta: READ_META,
    execute: guarded('team_issues', async (args) => {
      let hostId = typeof args.hostId === 'string' ? args.hostId.trim() : ''
      if (hostId === '') hostId = readState(ledgerFile()).hostId
      if (hostId === '') {
        return fail('no host id: register this host first with team_host_register, or pass hostId explicitly')
      }
      const statuses = typeof args.statuses === 'string' && args.statuses.trim() !== ''
        ? args.statuses.trim()
        : CLAIMABLE_STATUSES
      const issues = await client.listIssues(hostId, statuses)
      return json({
        hostId,
        statuses,
        count: issues.length,
        issues: issues.map((issue) => ({
          id: issue.id,
          issueNumber: issue.issue_number,
          title: issue.title,
          status: issue.status,
          assigneeMemberId: issue.assignee_member_id ?? null,
          reviewerMemberId: issue.reviewer_member_id ?? null,
          reworkInstructions: issue.rework_instructions ?? null,
          leaseExpiresAt: issue.lease_expires_at ?? null,
          updatedAt: issue.updated_at ?? null,
        })),
      })
    }),
  }

  const commentsTool = {
    name: 'team_comments',
    description: 'Read the comment thread of one team hub issue (GET /issues/:id/comments). Read-only.',
    parameters: obj({ issueId: str({ description: 'Team issue id.' }) }, ['issueId']),
    meta: READ_META,
    execute: guarded('team_comments', async (args) => {
      const issueId = String(args.issueId ?? '').trim()
      if (issueId === '') return fail('issueId is required')
      const comments = await client.comments(issueId)
      return json({
        issueId,
        count: comments.length,
        comments: comments.map((comment) => ({
          id: comment.id,
          authorType: comment.author_type,
          authorMemberId: comment.author_member_id ?? null,
          authorAgentId: comment.author_agent_id ?? null,
          content: comment.content,
          createdAt: comment.created_at,
        })),
      })
    }),
  }

  return { settings, client, ledgerFile, core: [statusTool, issuesTool, commentsTool] }
}

function createWriteTools({ settings, client, ledgerFile }) {
  const registerTool = {
    name: 'team_host_register',
    description:
      'Register this host with the team hub: POST /hosts/register with the hostname, the client version and the announced members (name and preset id). Members without a preset id are skipped, because the hub requires a non-empty preset_id. The returned host id is stored in the local claim ledger.',
    parameters: obj({
      hostname: str({ description: 'Hostname the hub should show. Defaults to the configured or machine hostname.' }),
      members: arr(obj({
        memberId: str({ description: 'Member id or the name the hub resolves mentions by.' }),
        presetId: str({ description: 'Agent preset the member runs with. Required by the hub.' }),
        model: str({ description: 'Optional model id the member runs with.' }),
      }), { description: 'Members to announce. Defaults to TEAM_HUB_MEMBERS.' }),
    }),
    meta: WRITE_META,
    execute: guarded('team_host_register', async (args) => {
      const current = settings()
      const hostname = typeof args.hostname === 'string' && args.hostname.trim() !== '' ? args.hostname.trim() : current.hostname
      const members = Array.isArray(args.members) && args.members.length > 0
        ? args.members
          .filter((member) => member !== null && typeof member === 'object')
          .map((member) => ({
            memberId: String(member.memberId ?? '').trim(),
            presetId: String(member.presetId ?? '').trim(),
            ...(typeof member.model === 'string' && member.model.trim() !== '' ? { model: member.model.trim() } : {}),
          }))
        : current.members
      const announced = []
      const skipped = []
      for (const member of members) {
        if (member.memberId === '') continue
        if (member.presetId === '') {
          skipped.push({ memberId: member.memberId, reason: 'no preset id, so the hub would refuse it' })
          continue
        }
        announced.push({
          name: member.memberId,
          preset_id: member.presetId,
          ...(member.model === undefined ? {} : { model: member.model }),
        })
      }
      if (announced.length === 0) {
        return fail('no member can be announced: every binding needs a non-empty preset id (use memberId:presetId in TEAM_HUB_MEMBERS)')
      }
      const response = await client.register({ hostname, client_version: CLIENT_VERSION, agents: announced })
      const previous = readState(ledgerFile())
      writeState({
        ...previous,
        hostId: typeof response.host_id === 'string' ? response.host_id : previous.hostId,
        hostname,
        registeredAt: Date.now(),
      }, ledgerFile())
      return json({
        hostId: response.host_id ?? '',
        status: response.status ?? 'unknown',
        hostname,
        announced,
        skipped,
        agents: Array.isArray(response.agents) ? response.agents : [],
      })
    }),
  }

  const heartbeatTool = {
    name: 'team_host_heartbeat',
    description:
      'Send one heartbeat for this host (POST /hosts/:id/heartbeat). The protocol cadence is 15 s; an idle host may simply be registered again instead.',
    parameters: obj({ hostId: str({ description: 'Host id. Defaults to the registered host id.' }) }),
    meta: WRITE_META,
    execute: guarded('team_host_heartbeat', async (args) => {
      let hostId = typeof args.hostId === 'string' ? args.hostId.trim() : ''
      if (hostId === '') hostId = readState(ledgerFile()).hostId
      if (hostId === '') return fail('no host id: register this host first with team_host_register')
      const response = await client.heartbeat(hostId)
      return json({ hostId, serverTime: response.server_time ?? null, at: Date.now() })
    }),
  }

  const claimTool = {
    name: 'team_claim',
    description:
      'Claim one team issue under a lease (POST /issues/:id/claim). A fresh claim returns a lease token and an execution attempt id, both stored in the local ledger; `resume: true` re-claims with the attempt this host still holds, which is what an idempotent reconnect needs. A refused claim starts nothing and records the refusal.',
    parameters: obj({
      issueId: str({ description: 'Team issue id to claim.' }),
      title: str({ description: 'Issue title, kept in the ledger so a settlement can name the work.' }),
      resume: bool({ description: 'Re-claim with the stored attempt and lease instead of starting a fresh attempt.' }),
    }, ['issueId']),
    meta: WRITE_META,
    execute: guarded('team_claim', async (args) => {
      const issueId = String(args.issueId ?? '').trim()
      if (issueId === '') return fail('issueId is required')
      const state = readState(ledgerFile())
      const held = claimEntry(state, issueId)
      const resume = args.resume === true
      const credentials = resume && held !== undefined
        ? {
          ...(typeof held.attemptId === 'string' ? { execution_attempt_id: held.attemptId } : {}),
          ...(typeof held.leaseToken === 'string' ? { lease_token: held.leaseToken } : {}),
        }
        : {}
      let claim
      try {
        claim = await client.claim(issueId, credentials)
      } catch (error) {
        const message = describeError(error)
        writeState(note(state, `claim refused for ${issueId}: ${message}`), ledgerFile())
        return fail(`team_claim refused for ${issueId}: ${message}`)
      }
      const attemptId = typeof claim.execution_attempt_id === 'string' ? claim.execution_attempt_id : ''
      // A fresh claim replaces whatever an earlier attempt left, because that attempt is gone.
      const next = withClaim(withoutClaim(state, issueId), issueId, {
        leaseToken: typeof claim.lease_token === 'string' ? claim.lease_token : '',
        attemptId,
        leaseExpiresAt: typeof claim.lease_expires_at === 'number' ? claim.lease_expires_at : 0,
        title: typeof args.title === 'string' ? args.title : (held?.title ?? ''),
        claimedAt: Date.now(),
        resumed: resume && held !== undefined,
      })
      writeState(next, ledgerFile())
      return json({
        issueId,
        resumed: resume && held !== undefined,
        attemptId,
        leaseExpiresAt: typeof claim.lease_expires_at === 'number' ? claim.lease_expires_at : null,
        renewBefore: typeof claim.lease_expires_at === 'number'
          ? new Date(Math.max(0, claim.lease_expires_at - LEASE_RENEW_INTERVAL_MS)).toISOString()
          : null,
        leaseTokenStored: typeof claim.lease_token === 'string' && claim.lease_token !== '',
        note: 'the lease token is kept in the local ledger and never printed',
      })
    }),
  }

  const renewTool = {
    name: 'team_renew_lease',
    description:
      'Renew the lease this host holds on one issue (POST /issues/:id/renew-lease) using the stored lease token. The protocol renews every 20 s while a run executes.',
    parameters: obj({ issueId: str({ description: 'Team issue id whose lease to renew.' }) }, ['issueId']),
    meta: WRITE_META,
    execute: guarded('team_renew_lease', async (args) => {
      const issueId = String(args.issueId ?? '').trim()
      if (issueId === '') return fail('issueId is required')
      const state = readState(ledgerFile())
      const held = claimEntry(state, issueId)
      if (held === undefined || typeof held.leaseToken !== 'string' || held.leaseToken === '') {
        return fail(`no lease for ${issueId}: claim it first with team_claim`)
      }
      const response = await client.renewLease(issueId, held.leaseToken)
      const expiresAt = typeof response.lease_expires_at === 'number' ? response.lease_expires_at : held.leaseExpiresAt
      writeState(withClaim(state, issueId, { ...held, leaseExpiresAt: expiresAt }), ledgerFile())
      return json({ issueId, leaseExpiresAt: expiresAt, attemptId: held.attemptId ?? null })
    }),
  }

  const settleTool = {
    name: 'team_settle',
    description:
      'Write the execution verdict of one claimed issue back to the hub (POST /issues/:id/settle). `succeeded` moves the issue to in_review; every other outcome is `failed` with the recorded reason. The summary is clipped to the 4000-character cap and the write-back names the attempt that ran. A deterministic refusal (412 LEASE_EXPIRED or another final 4xx) drops the local claim; 401/408/429, a 5xx and a 4xx without the hub envelope stay retryable.',
    parameters: obj({
      issueId: str({ description: 'Team issue id whose execution finished.' }),
      outcome: str({ enum: ['succeeded', 'failed'], description: 'Execution verdict.' }),
      summary: str({ description: 'What happened, in a few lines. Clipped to 4000 characters.' }),
      error: str({ description: 'Failure or cancellation reason; also clipped.' }),
      attemptId: str({ description: 'Execution attempt id. Defaults to the attempt stored by team_claim.' }),
      title: str({ description: 'Issue title used in the summary line.' }),
    }, ['issueId', 'outcome']),
    meta: WRITE_META,
    execute: guarded('team_settle', async (args) => {
      const issueId = String(args.issueId ?? '').trim()
      if (issueId === '') return fail('issueId is required')
      const outcome = args.outcome === 'succeeded' ? 'succeeded' : args.outcome === 'failed' ? 'failed' : ''
      if (outcome === '') return fail('outcome must be succeeded or failed')
      const state = readState(ledgerFile())
      const held = claimEntry(state, issueId)
      const attemptId = typeof args.attemptId === 'string' && args.attemptId.trim() !== ''
        ? args.attemptId.trim()
        : (typeof held?.attemptId === 'string' ? held.attemptId : '')
      const executionId = attemptId === '' ? `local-${Date.now()}` : attemptId
      const custom = typeof args.summary === 'string' ? args.summary.trim() : ''
      const body = buildSettleBody({
        title: typeof args.title === 'string' && args.title.trim() !== '' ? args.title.trim() : (held?.title ?? ''),
        executionId,
        outcome,
        error: typeof args.error === 'string' ? args.error : '',
        attemptId,
      })
      if (custom !== '') body.summary = clipSummary(`${body.summary}\n${custom}`)
      try {
        const response = await client.settle(issueId, body)
        writeState(withoutClaim(state, issueId), ledgerFile())
        return json({
          settled: true,
          issueId,
          outcome: body.outcome,
          attemptId: attemptId === '' ? null : attemptId,
          status: response.status ?? null,
          summaryCharacters: body.summary.length,
          verificationEvidence: body.verification_evidence,
        })
      } catch (error) {
        const message = describeError(error)
        if (isFinalRefusal(error)) {
          const clearsHeld = held !== undefined
          writeState(note(withoutClaim(state, issueId), `settlement for ${issueId} was final: ${message}`), ledgerFile())
          return fail(`team_settle was refused finally for ${issueId}: ${message}. The local claim was dropped${clearsHeld ? '' : ' (none was held)'}; start the work again to report a new outcome.`)
        }
        writeState(note(state, `settlement for ${issueId} stays retryable: ${message}`), ledgerFile())
        return fail(`team_settle failed for ${issueId} and stays retryable: ${message}`)
      }
    }),
  }

  const commentTool = {
    name: 'team_comment',
    description:
      'Post one comment on the team issue behind the work you are doing (POST /issues/:id/comments). Use it to report progress, ask a non-blocking question or explain a decision to the human reviewer. The body is Markdown, must be non-empty, under 32768 UTF-8 bytes and must not carry secrets.',
    parameters: obj({
      issueId: str({ description: 'Team issue id to comment on.' }),
      text: str({ description: 'Markdown comment body.' }),
      agentId: str({ description: 'Agent identity recorded as the author. Defaults to the first announced member.' }),
    }, ['issueId', 'text']),
    meta: WRITE_META,
    execute: guarded('team_comment', async (args) => {
      const issueId = String(args.issueId ?? '').trim()
      const body = typeof args.text === 'string' ? args.text : ''
      if (issueId === '') return fail('issueId is required')
      if (body.trim() === '') return fail('text must be a non-empty comment body')
      const size = byteLength(body)
      if (size > COMMENT_LIMIT_BYTES) {
        return fail(`text is ${size} bytes, over the ${COMMENT_LIMIT_BYTES}-byte comment cap`)
      }
      const current = settings()
      const author = typeof args.agentId === 'string' && args.agentId.trim() !== ''
        ? args.agentId.trim()
        : (current.members[0]?.memberId ?? '')
      if (author === '') return fail('no author identity: pass agentId or announce a member with TEAM_HUB_MEMBERS')
      const comment = await client.createComment(issueId, { content: body, author_type: 'agent', author_agent_id: author })
      return json({
        posted: true,
        issueId,
        commentId: comment.id ?? null,
        authorAgentId: comment.author_agent_id ?? author,
        createdAt: comment.created_at ?? null,
        bytes: size,
      })
    }),
  }

  const questionOpenTool = {
    name: 'team_question_open',
    description:
      'Report one decision question to the hub reviewer (POST /issues/:id/questions) with an ask id and a version, so an answer or a later edit can be matched. The question text is capped at 4000 characters and options keep their descriptions; a hub question stores a single question.',
    parameters: obj({
      issueId: str({ description: 'Team issue id the question belongs to.' }),
      questionText: str({ description: 'The decision the reviewer has to make.' }),
      options: arr(obj({
        label: str({ description: 'Option label the reviewer selects.' }),
        description: str({ description: 'Optional explanation of the option.' }),
      }), { description: 'Answer options. Omit for a free-form answer.' }),
      multiSelect: bool({ description: 'Whether the reviewer may select more than one option.' }),
      askId: str({ description: 'Ask id that identifies this question across updates.' }),
      askVersion: num({ description: 'Ask version, starting at 1.' }),
    }, ['issueId', 'questionText']),
    meta: WRITE_META,
    execute: guarded('team_question_open', async (args) => {
      const issueId = String(args.issueId ?? '').trim()
      const question = typeof args.questionText === 'string' ? args.questionText.trim() : ''
      if (issueId === '') return fail('issueId is required')
      if (question === '') return fail('questionText must be a non-empty question')
      if (question.length > QUESTION_REPORT_MAX_LENGTH) {
        return fail(`questionText is ${question.length} characters, over the ${QUESTION_REPORT_MAX_LENGTH}-character cap`)
      }
      const options = (Array.isArray(args.options) ? args.options : [])
        .filter((option) => option !== null && typeof option === 'object' && String(option.label ?? '').trim() !== '')
        .map((option) => ({
          label: String(option.label).trim(),
          ...(typeof option.description === 'string' && option.description.trim() !== ''
            ? { description: option.description.trim() }
            : {}),
        }))
      const body = {
        question_text: question,
        ...(options.length === 0 ? {} : { options }),
        ...(args.multiSelect === true ? { multi_select: true } : {}),
        ...(typeof args.askId === 'string' && args.askId.trim() !== '' ? { ask_id: args.askId.trim() } : {}),
        ...(typeof args.askVersion === 'number' && Number.isFinite(args.askVersion)
          ? { ask_version: Math.trunc(args.askVersion) }
          : {}),
      }
      const opened = await client.createQuestion(issueId, body)
      return json({
        issueId,
        questionId: opened.id ?? null,
        askId: opened.ask_id ?? body.ask_id ?? null,
        askVersion: opened.ask_version ?? body.ask_version ?? null,
        status: opened.status ?? 'pending',
        options,
        multiSelect: args.multiSelect === true,
      })
    }),
  }

  const questionWithdrawTool = {
    name: 'team_question_withdraw',
    description:
      'Withdraw a pending hub question (POST /questions/:id/withdraw) after the decision was answered locally, so web and mobile clients dismiss the prompt instead of settling the work twice.',
    parameters: obj({ questionId: str({ description: 'Hub question id returned by team_question_open.' }) }, ['questionId']),
    meta: WRITE_META,
    execute: guarded('team_question_withdraw', async (args) => {
      const questionId = String(args.questionId ?? '').trim()
      if (questionId === '') return fail('questionId is required')
      await client.withdrawQuestion(questionId)
      return json({ questionId, withdrawn: true })
    }),
  }

  return [registerTool, heartbeatTool, claimTool, renewTool, settleTool, commentTool, questionOpenTool, questionWithdrawTool]
}

export function buildToolkit(options = {}) {
  const helpers = createTools(options)
  return { helpers, tools: [...helpers.core, ...createWriteTools(helpers)] }
}

const SKILL_PATH = new URL('./skills/team-hub/SKILL.md', import.meta.url)

const SKILL_DESCRIPTION =
  'Work a team hub issue end to end with this host: register, claim under a lease, report progress as a comment, ask a decision question and settle the verdict.'

export function apply(ctx, config = {}) {
  const { tools } = buildToolkit({ config })
  for (const tool of tools) {
    ctx.tools.register(tool)
  }

  /* The bundled skill is the always-available half: it explains the lease discipline even
     when the hub is unconfigured, and a missing file costs only the skill. */
  try {
    const body = fs.readFileSync(SKILL_PATH, 'utf8')
    ctx.skills.register({ name: 'team-hub', description: SKILL_DESCRIPTION, body })
  } catch {
    /* A package without its skill file keeps every tool. */
  }
}

export const teamHub = {
  name: 'agh-client-ui-task-board-team',
  inject: ['tools', 'skills'],
  apply,
}

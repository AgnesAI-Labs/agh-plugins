// AGH community plugin: GitHub issue workflow tools.
//
// The upstream package was a task-board provider extension: nine tools fed a
// board ledger, a React settings card configured it, and host routes carried
// the credential. Those surfaces belong to a different host, so this package
// keeps the part that stands on its own — the GitHub half:
//   - task_board_github_setup / _repositories configure and report access;
//   - task_board_github_list / _get read issues with the upstream inclusion
//     rules (inclusion label, assignee, unassigned channel);
//   - task_board_github_prompt renders the upstream execution prompt;
//   - task_board_github_comment / _create_pr / _close_issue write back to
//     GitHub, and closing stays guarded by a merged pull request.
//
// Threading a remote issue into a local board card needs the board plugin's
// host service, which this host does not expose; the ledger here only records
// the last agreed remote text so stale snapshots and local edits are visible.
//
// Every failure is returned as { content: [{ type: 'text', text }], isError: true }
// with repair steps. Nothing throws out of execute.

import { readFileSync } from 'node:fs'
import {
  baseUrlOf,
  credentialStatus,
  DEFAULT_INCLUSION_LABEL,
  DEFAULT_MANAGED_LABEL_PREFIX,
  normalizeRepository,
  parseRepositoryInput,
  proxySettingsOf,
  readStoredRepositoryEntries,
  repositoriesOf,
  timeoutOf,
  writeStoredRepositories,
  MAX_REPOSITORIES,
} from './src/config.mjs'
import { createGitHubClient, GITHUB_API_BASE_URL, resolveProxy } from './src/github.mjs'
import {
  buildIssuePrompt,
  capped,
  columnOf,
  fingerprint as fingerprintOf,
  inclusionOf,
  isTombstoned,
  issueKey,
  issueSourceHash,
  MAX_COMMENT_CHARS,
  normalizeIssue,
  oneLine,
  readLedger,
  rememberRead,
  writeLedger,
} from './src/issues.mjs'
import { boolean, enumeration, integer, object, optional, string } from './src/schema.mjs'

const SKILL_PATH = new URL('./skills/github-issue-workflow/SKILL.md', import.meta.url)

let runtimeConfig

// Every parameters object is built by src/schema.mjs with the same TypeBox
// Kind tags the host interpreter reads; a plain JSON object fails at
// registration time, so the tag is asserted here before registering.
const TypeBoxKind = Symbol.for('TypeBox.Kind')

function assertTypeBoxSchema(name, schema) {
  if (schema === null || typeof schema !== 'object' || schema[TypeBoxKind] !== 'Object') {
    throw new Error(name + ' parameters must be a TypeBox object schema carrying TypeBox.Kind')
  }
  return schema
}

const readonlyMeta = () => ({ isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true })
const localWriteMeta = () => ({ isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false })
const remoteWriteMeta = (destructive = false) => ({
  isReadOnly: false,
  isDestructive: destructive,
  isConcurrencySafe: false,
  isOpenWorld: true,
})

function text(value) {
  return { content: [{ type: 'text', text: value }] }
}

function payload(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], structured: value }
}

function failure(message, repair) {
  const lines = [message]
  if (repair !== undefined && repair !== '') lines.push('', 'Next: ' + repair)
  return { content: [{ type: 'text', text: lines.join('\n') }], isError: true }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Credential, proxy and client in one place; a missing token fails before any request. */
function runtime(ctx) {
  const config = runtimeConfig ?? {}
  const credential = credentialStatus(config)
  const baseUrl = baseUrlOf(config) ?? GITHUB_API_BASE_URL
  const proxy = resolveProxy(proxySettingsOf(config), process.env, baseUrl)
  const client = createGitHubClient({
    token: credential.token,
    baseUrl,
    proxyUrl: proxy.url,
    timeoutMs: timeoutOf(config),
  })
  return { config, credential, proxy, baseUrl, client, repos: repositoriesOf(ctx, config) }
}

function requireCredential(credential) {
  if (credential.configured) return undefined
  return failure(
    'No GitHub token is configured, so no request was made.',
    'export ' +
      credential.envName +
      ' with a personal access token (repository read access to issues and pull requests is enough) and reload the plugin row; GH_TOKEN is read as a fallback. Tokens are never stored in this package.',
  )
}

function findRepository(repos, input) {
  const wanted = typeof input === 'string' ? input.trim() : ''
  if (wanted === '') return { problem: 'repository is required, for example owner/repository' }
  const parsed = parseRepositoryInput(wanted)
  if (parsed === undefined) {
    const byText = repos.list.find(
      (entry) => (entry.owner + '/' + entry.repository).toLowerCase() === wanted.toLowerCase(),
    )
    return byText === undefined
      ? { problem: '"' + wanted + '" is not an owner/repository value or GitHub URL' }
      : { entry: byText }
  }
  const entry = repos.list.find(
    (candidate) => candidate.owner.toLowerCase() === parsed.owner.toLowerCase()
      && candidate.repository.toLowerCase() === parsed.repository.toLowerCase(),
  )
  if (entry !== undefined) return { entry }
  return { entry: normalizeRepository(parsed), unconfigured: true }
}

function issueNumberArg(raw) {
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) return undefined
  return value
}

const repositoryParameter = string({
  minLength: 1,
  maxLength: 200,
  description: 'Repository as owner/repository, a GitHub URL or an SSH remote. It must be one of the configured repositories.',
})

const issueNumberParameter = integer('GitHub issue number, for example 42.', 1)

const tools = {}

tools.setup = {
  name: 'task_board_github_setup',
  description:
    'Report GitHub configuration: credential source (never the value), the resolved network proxy, repository entries, plugin store durability and the local sync ledger. With action "test" it also calls GitHub to name the authenticated account and checks every configured repository. Read-only.',
  parameters: object({
    action: optional(enumeration(['status', 'test'], 'status reports local configuration only; test also calls GitHub.')),
  }),
  meta: readonlyMeta(),
  async execute(args, ctx) {
    try {
      const state = runtime(ctx)
      const config = state.config ?? {}
      const report = {
        credential: { configured: state.credential.configured, source: state.credential.source, envName: state.credential.envName },
        api: { baseUrl: state.baseUrl, requestTimeoutMs: timeoutOf(config) },
        proxy: { mode: state.proxy.mode, source: state.proxy.source, effective: state.proxy.effective, url: state.proxy.url ?? null, note: state.proxy.note },
      }
      const action = typeof args?.action === 'string' ? args.action : 'status'
      if (action !== 'test') {
        report.repositories = state.repos.list.map((entry) => ({
          repository: entry.owner + '/' + entry.repository,
          inclusionLabel: entry.inclusionLabel,
          assignee: entry.assignee === '' ? null : entry.assignee,
          includeUnassigned: entry.includeUnassigned,
          baseBranch: entry.baseBranch,
          prCreationEnabled: entry.prCreationEnabled,
          pollingIntervalMs: entry.pollingIntervalMs,
        }))
        if (state.repos.problem !== null) report.configurationProblem = state.repos.problem
        return payload({ ok: true, ...report, note: 'status performs no network call; use action "test" to reach GitHub.' })
      }
      const missing = requireCredential(state.credential)
      if (missing !== undefined) return missing
      let login
      try {
        const user = await state.client.getAuthenticatedUser()
        login = typeof user?.login === 'string' ? user.login : undefined
      } catch (error) {
        return failure('GitHub rejected the connection test: ' + messageOf(error), 'check the token value and expiry, then rerun task_board_github_setup with action "test".')
      }
      const checks = []
      for (const entry of state.repos.list) {
        try {
          const repository = await state.client.getRepository(entry.owner, entry.repository)
          const issues = await state.client.listIssues(entry.owner, entry.repository, {
            state: 'open',
            labels: entry.inclusionLabel === '' ? [] : [entry.inclusionLabel],
          })
          checks.push({
            repository: entry.owner + '/' + entry.repository,
            ok: true,
            defaultBranch: typeof repository?.default_branch === 'string' ? repository.default_branch : undefined,
            private: repository?.private === true,
            openIssuesWithInclusionLabel: issues.length,
          })
        } catch (error) {
          checks.push({ repository: entry.owner + '/' + entry.repository, ok: false, message: messageOf(error) })
        }
      }
      return payload({ ok: checks.every((check) => check.ok), ...report, login, checks })
    } catch (error) {
      return failure('GitHub setup check failed: ' + messageOf(error))
    }
  },
}

tools.repositories = {
  name: 'task_board_github_repositories',
  description:
    'List, add or remove the repositories this plugin works on. Entries added here live in the host plugin store; entries declared in the plugin configuration row stay read-only and win over a stored entry with the same owner/repository.',
  parameters: object(
    {
      action: enumeration(['list', 'add', 'remove'], 'list shows the effective entries; add upserts one; remove deletes one.'),
      entry: optional(
        string({
          minLength: 0,
          maxLength: 200,
          description: 'For add and remove: owner/repository, a GitHub URL or an SSH remote.',
        }),
      ),
      inclusionLabel: optional(string({ maxLength: 100, description: 'Label that brings an issue in. Defaults to ' + DEFAULT_INCLUSION_LABEL + '.' })),
      assignee: optional(string({ maxLength: 100, description: 'Login whose assignments bring issues in, or @me for the authenticated account.' })),
      includeUnassigned: optional(boolean('Also take issues that have no assignee at all.')),
      baseBranch: optional(string({ maxLength: 200, description: 'Base branch for the issue pull request. Defaults to main.' })),
      prCreationEnabled: optional(boolean('Whether the workflow prompt tells the agent to open a pull request.')),
      draftPrPolicy: optional(enumeration(['draft', 'ready'], 'Draft policy for created pull requests.')),
      managedLabelPrefix: optional(
        string({ maxLength: 100, description: 'Label namespace for the board-column labels. Defaults to ' + DEFAULT_MANAGED_LABEL_PREFIX }),
      ),
    },
    ['action'],
  ),
  meta: localWriteMeta(),
  async execute(args, ctx) {
    try {
      const action = args?.action === 'add' || args?.action === 'remove' ? args.action : 'list'
      const state = runtime(ctx)
      const stored = readStoredRepositoryEntries(ctx)
      if (action === 'list') {
        const ledger = readLedger(ctx)
        return payload({
          ok: true,
          repositories: state.repos.list,
          configuredCount: state.repos.configuredCount,
          storedCount: state.repos.overlayCount,
          ledger: { issues: Object.keys(ledger.issues).length, tombstones: ledger.tombstones.length, durable: typeof ctx?.store?.set === 'function' },
          ...(state.repos.problem === null ? {} : { configurationProblem: state.repos.problem }),
        })
      }
      const parsed = parseRepositoryInput(typeof args?.entry === 'string' ? args.entry : '')
      if (parsed === undefined) {
        return failure('entry must be owner/repository, a GitHub URL or an SSH remote.', 'for example: owner/repository')
      }
      const key = (parsed.owner + '/' + parsed.repository).toLowerCase()
      if (action === 'remove') {
        const remaining = stored.filter((entry) => (entry.owner + '/' + entry.repository).toLowerCase() !== key)
        if (remaining.length === stored.length) {
          return failure(
            'No stored entry for ' + parsed.owner + '/' + parsed.repository + '.',
            'entries declared in the plugin configuration row cannot be removed here; edit that row instead.',
          )
        }
        writeStoredRepositories(ctx, remaining)
        return payload({ ok: true, removed: parsed.owner + '/' + parsed.repository, stored: remaining })
      }
      if (stored.some((entry) => (entry.owner + '/' + entry.repository).toLowerCase() === key) === false && stored.length >= MAX_REPOSITORIES) {
        return failure('The stored repository list is full (' + String(MAX_REPOSITORIES) + ' entries).', 'remove an entry first.')
      }
      const next = normalizeRepository({
        ...parsed,
        ...(args.inclusionLabel === undefined ? {} : { inclusionLabel: args.inclusionLabel }),
        ...(args.assignee === undefined ? {} : { assignee: args.assignee }),
        ...(args.includeUnassigned === undefined ? {} : { includeUnassigned: args.includeUnassigned }),
        ...(args.baseBranch === undefined ? {} : { baseBranch: args.baseBranch }),
        ...(args.prCreationEnabled === undefined ? {} : { prCreationEnabled: args.prCreationEnabled }),
        ...(args.draftPrPolicy === undefined ? {} : { draftPrPolicy: args.draftPrPolicy }),
        ...(args.managedLabelPrefix === undefined ? {} : { managedLabelPrefix: args.managedLabelPrefix }),
      })
      const merged = [...stored.filter((entry) => (entry.owner + '/' + entry.repository).toLowerCase() !== key), next]
      writeStoredRepositories(ctx, merged)
      return payload({ ok: true, stored: merged, note: 'A configured entry with the same owner/repository takes precedence over this stored one.' })
    } catch (error) {
      return failure('Repository configuration failed: ' + messageOf(error), 'check the entry format and that this host exposes a plugin store.')
    }
  },
}

tools.list = {
  name: 'task_board_github_list',
  description:
    'List GitHub issues of one configured repository and say which of them the configuration takes in: the inclusion label, assignment to the configured login (@me follows the authenticated account), or the unassigned channel. Read-only.',
  parameters: object(
    {
      repository: repositoryParameter,
      state: optional(enumeration(['open', 'closed', 'all'], 'Issue state to list. Defaults to open.')),
      label: optional(string({ maxLength: 100, description: 'Only issues carrying this label.' })),
      limit: optional(integer('Maximum issues to return, 1 to 100. Defaults to 30.', 1, 100)),
      includeExcluded: optional(boolean('Also list issues that match no inclusion channel. Defaults to false.')),
    },
    ['repository'],
  ),
  meta: readonlyMeta(),
  async execute(args, ctx) {
    try {
      const state = runtime(ctx)
      const missing = requireCredential(state.credential)
      if (missing !== undefined) return missing
      const found = findRepository(state.repos, args?.repository)
      if (found.problem !== undefined) return failure('Cannot list issues: ' + found.problem, 'call task_board_github_repositories with action "list" to see configured entries.')
      const entry = found.entry
      const viewerLogin = entry.assignee === '@me' ? await loginOf(state.client) : undefined
      if (entry.assignee === '@me' && viewerLogin === undefined) {
        return failure(
          'This repository follows @me, but the authenticated account could not be read.',
          'check that the token is valid, or set assignee explicitly in task_board_github_repositories.',
        )
      }
      const issueState = args?.state === 'closed' || args?.state === 'all' ? args.state : 'open'
      const label = typeof args?.label === 'string' ? args.label.trim() : ''
      const limit = Number.isInteger(args?.limit) ? Math.min(Math.max(args.limit, 1), 100) : 30
      const raw = await state.client.listIssues(entry.owner, entry.repository, {
        state: issueState,
        labels: label === '' ? [] : [label],
      })
      const rows = raw.map((item) => normalizeIssue(item))
      const judged = rows.map((issue) => {
        const inclusion = inclusionOf(issue, entry, viewerLogin)
        return {
          issue,
          inclusion,
          column: columnOf(issue, entry),
        }
      })
      const kept = judged.filter((row) => row.inclusion.included || args?.includeExcluded === true).slice(0, limit)
      return payload({
        ok: true,
        repository: entry.owner + '/' + entry.repository,
        inclusion: {
          label: entry.inclusionLabel,
          assignee: entry.assignee === '' ? null : entry.assignee,
          includeUnassigned: entry.includeUnassigned,
        },
        returned: kept.length,
        scanned: rows.length,
        filters: { state: issueState, label: label === '' ? null : label },
        note: 'Issues are fetched without the inclusion label as a server-side filter and judged locally, so assignment and unassigned channels are visible too. The listing reads the first page of 100 issues; the plugin never paginates.',
        issues: kept.map((row) => ({
          number: row.issue.number,
          title: row.issue.title,
          state: row.issue.state,
          labels: row.issue.labels,
          assignees: row.issue.assignees,
          comments: row.issue.comments,
          updatedAt: row.issue.updatedAt,
          url: row.issue.url,
          included: row.inclusion.included,
          channel: row.inclusion.channel,
          reason: row.inclusion.reason,
          columnLabel: row.column ?? null,
        })),
      })
    } catch (error) {
      return failure('Listing issues failed: ' + messageOf(error), 'run task_board_github_setup with action "test" to separate a credential problem from a repository problem.')
    }
  },
}

async function loginOf(client) {
  try {
    const user = await client.getAuthenticatedUser()
    return typeof user?.login === 'string' && user.login !== '' ? user.login : undefined
  } catch {
    return undefined
  }
}

tools.get = {
  name: 'task_board_github_get',
  description:
    'Read one GitHub issue: body, labels, assignees, state, remote column label, comment count and whether the remote snapshot is newer than the local ledger watermark. Read-only.',
  parameters: object(
    {
      repository: repositoryParameter,
      issue_number: issueNumberParameter,
      with_comments: optional(boolean('Also count the issue comments through one extra request. Defaults to false.')),
    },
    ['repository', 'issue_number'],
  ),
  meta: readonlyMeta(),
  async execute(args, ctx) {
    try {
      const state = runtime(ctx)
      const missing = requireCredential(state.credential)
      if (missing !== undefined) return missing
      const found = findRepository(state.repos, args?.repository)
      if (found.problem !== undefined) return failure('Cannot read the issue: ' + found.problem)
      const number = issueNumberArg(args?.issue_number)
      if (number === undefined) return failure('issue_number must be a positive integer.')
      const entry = found.entry
      const issue = normalizeIssue(await state.client.getIssue(entry.owner, entry.repository, number))
      const viewerLogin = entry.assignee === '@me' ? await loginOf(state.client) : undefined
      const inclusion = inclusionOf(issue, entry, viewerLogin)
      const ledger = readLedger(ctx)
      const previous = ledger.issues[issueKey(entry.owner, entry.repository, number)]
      const commit = rememberRead(ctx, entry, issue)
      const commentCount = args?.with_comments === true
        ? await state.client.countComments(entry.owner, entry.repository, number)
        : issue.comments
      return payload({
        ok: true,
        repository: entry.owner + '/' + entry.repository + '#' + String(issue.number),
        issue: { ...issue, comments: commentCount },
        inclusion,
        columnLabel: columnOf(issue, entry) ?? null,
        ledger: {
          knownBefore: previous !== undefined,
          watermarkBefore: previous?.lastRemoteUpdatedAt ?? null,
          watermarkAfter: commit.watermark,
          staleRemote: commit.regressed,
          durable: commit.durable,
        },
      })
    } catch (error) {
      return failure('Reading the issue failed: ' + messageOf(error))
    }
  },
}

tools.prompt = {
  name: 'task_board_github_prompt',
  description:
    'Render the issue execution prompt (task, workflow, constraints, done criteria) for one issue and record the remote text it was built from, so a later read can tell stale content apart. The prompt links the issue instead of embedding its body.',
  parameters: object(
    {
      repository: repositoryParameter,
      issue_number: issueNumberParameter,
      base_branch: optional(string({ maxLength: 200, description: 'Override the configured base branch for this prompt.' })),
    },
    ['repository', 'issue_number'],
  ),
  meta: remoteWriteMeta(),
  async execute(args, ctx) {
    try {
      const state = runtime(ctx)
      const missing = requireCredential(state.credential)
      if (missing !== undefined) return missing
      const found = findRepository(state.repos, args?.repository)
      if (found.problem !== undefined) return failure('Cannot build the prompt: ' + found.problem)
      const number = issueNumberArg(args?.issue_number)
      if (number === undefined) return failure('issue_number must be a positive integer.')
      const entry = { ...found.entry }
      if (typeof args?.base_branch === 'string' && args.base_branch.trim() !== '') entry.baseBranch = args.base_branch.trim()
      const issue = normalizeIssue(await state.client.getIssue(entry.owner, entry.repository, number))
      const prompt = buildIssuePrompt(issue, entry)
      const ledger = readLedger(ctx)
      const key = issueKey(entry.owner, entry.repository, number)
      const commit = rememberRead(ctx, entry, issue)
      const next = readLedger(ctx)
      next.issues[key] = {
        ...next.issues[key],
        promptFingerprint: fingerprintOf(prompt),
        promptSourceHash: issueSourceHash(issue.title, issue.body),
      }
      const durable = writeLedger(ctx, next)
      return payload({
        ok: true,
        repository: key,
        prompt,
        promptFingerprint: next.issues[key].promptFingerprint,
        sourceHash: next.issues[key].promptSourceHash,
        promptEditedSinceLastRender:
          ledger.issues[key]?.promptSourceHash !== undefined && ledger.issues[key].promptSourceHash !== next.issues[key].promptSourceHash,
        watermark: commit.watermark,
        staleRemote: commit.regressed,
        durable,
      })
    } catch (error) {
      return failure('Building the prompt failed: ' + messageOf(error))
    }
  },
}

tools.comment = {
  name: 'task_board_github_comment',
  description:
    'Post one Markdown comment on a GitHub issue. The body must be non-empty and at most 16000 characters; an over-long body is refused rather than truncated into text the caller did not write.',
  parameters: object(
    {
      repository: repositoryParameter,
      issue_number: issueNumberParameter,
      body: string({ minLength: 1, maxLength: MAX_COMMENT_CHARS, description: 'Markdown comment body, 1 to 16000 characters.' }),
    },
    ['repository', 'issue_number', 'body'],
  ),
  meta: remoteWriteMeta(),
  async execute(args, ctx) {
    try {
      const body = typeof args?.body === 'string' ? args.body : ''
      if (body.trim() === '') return failure('The comment body is empty, so nothing was posted.', 'write the conclusion, the change summary and the verification results.')
      if (body.length > MAX_COMMENT_CHARS) {
        return failure(
          'The comment body is ' + String(body.length) + ' characters, above the ' + String(MAX_COMMENT_CHARS) + ' limit, so nothing was posted.',
          'shorten the comment; the tool never truncates a comment into text the caller did not write.',
        )
      }
      const state = runtime(ctx)
      const missing = requireCredential(state.credential)
      if (missing !== undefined) return missing
      const found = findRepository(state.repos, args?.repository)
      if (found.problem !== undefined) return failure('Cannot comment: ' + found.problem)
      const number = issueNumberArg(args?.issue_number)
      if (number === undefined) return failure('issue_number must be a positive integer.')
      const entry = found.entry
      if (isTombstoned(ctx, entry, number)) {
        return failure(
          '#' + String(number) + ' in ' + entry.owner + '/' + entry.repository + ' was deleted on the local side and is skipped.',
          'this guard is local; post the comment from a browser if it really is needed.',
        )
      }
      const comment = await state.client.createComment(entry.owner, entry.repository, number, body)
      return payload({
        ok: true,
        repository: entry.owner + '/' + entry.repository + '#' + String(number),
        commentId: comment?.id ?? null,
        url: typeof comment?.html_url === 'string' ? comment.html_url : null,
        characters: body.length,
      })
    } catch (error) {
      return failure('Posting the comment failed: ' + messageOf(error), 'a POST is never retried automatically, so check the issue before retrying to avoid a duplicate comment.')
    }
  },
}

tools.createPr = {
  name: 'task_board_github_create_pr',
  description:
    'Open the pull request for an issue from the issue-<number> branch into the configured base branch. Refuses when the branch is not on the remote yet, so the push stays the caller\'s decision.',
  parameters: object(
    {
      repository: repositoryParameter,
      issue_number: issueNumberParameter,
      base_branch: optional(string({ maxLength: 200, description: 'Override the configured base branch.' })),
      head_branch: optional(string({ maxLength: 200, description: 'Override the head branch. Defaults to issue-<issue_number>.' })),
      title: optional(string({ maxLength: 300, description: 'Pull request title. Defaults to the issue title.' })),
      body: optional(string({ maxLength: 60_000, description: 'Pull request body. Defaults to a line linking the issue.' })),
      draft: optional(boolean('Open as draft. Defaults to the configured draft policy.')),
    },
    ['repository', 'issue_number'],
  ),
  meta: remoteWriteMeta(),
  async execute(args, ctx) {
    try {
      const state = runtime(ctx)
      const missing = requireCredential(state.credential)
      if (missing !== undefined) return missing
      const found = findRepository(state.repos, args?.repository)
      if (found.problem !== undefined) return failure('Cannot open the pull request: ' + found.problem)
      const number = issueNumberArg(args?.issue_number)
      if (number === undefined) return failure('issue_number must be a positive integer.')
      const entry = found.entry
      const head = typeof args?.head_branch === 'string' && args.head_branch.trim() !== ''
        ? args.head_branch.trim()
        : 'issue-' + String(number)
      const base = typeof args?.base_branch === 'string' && args.base_branch.trim() !== ''
        ? args.base_branch.trim()
        : entry.baseBranch
      const branch = await state.client.getBranch(entry.owner, entry.repository, head)
      if (branch === null) {
        return failure(
          'The branch ' + head + ' does not exist on ' + entry.owner + '/' + entry.repository + ', so no pull request was opened.',
          'push ' + head + ' first, then call this tool again.',
        )
      }
      const issue = normalizeIssue(await state.client.getIssue(entry.owner, entry.repository, number))
      const draft = typeof args?.draft === 'boolean' ? args.draft : entry.draftPrPolicy === 'draft'
      const pull = await state.client.createPullRequest(entry.owner, entry.repository, {
        title: typeof args?.title === 'string' && args.title.trim() !== '' ? args.title.trim() : capped(oneLine(issue.title), 240),
        head,
        base,
        draft,
        body: typeof args?.body === 'string' && args.body.trim() !== ''
          ? args.body
          : 'Closes #' + String(number) + '\n\nIssue: ' + issue.url,
      })
      return payload({
        ok: true,
        repository: entry.owner + '/' + entry.repository,
        pullRequest: {
          number: pull?.number ?? null,
          url: typeof pull?.html_url === 'string' ? pull.html_url : null,
          state: pull?.state ?? 'open',
          draft: pull?.draft === true,
          head,
          base,
          headSha: branch?.commit?.sha ?? null,
        },
        note: 'Closing the issue stays guarded: task_board_github_close_issue verifies that this pull request merged.',
      })
    } catch (error) {
      return failure('Opening the pull request failed: ' + messageOf(error), 'a pull request that already exists for this head branch is refused by GitHub; link the existing one instead.')
    }
  },
}

tools.closeIssue = {
  name: 'task_board_github_close_issue',
  description:
    'Close a GitHub issue, but only when the given pull request is merged and belongs to that issue: a branch name issue-<number>, a body or title naming the issue, or a head branch carrying the issue number. The guard is the same one close-on-merge would use.',
  parameters: object(
    {
      repository: repositoryParameter,
      issue_number: issueNumberParameter,
      pull_number: integer('Pull request number that landed the work.', 1),
      reason: optional(enumeration(['completed', 'not_planned'], 'Close reason. Defaults to completed.')),
    },
    ['repository', 'issue_number', 'pull_number'],
  ),
  meta: remoteWriteMeta(true),
  async execute(args, ctx) {
    try {
      const state = runtime(ctx)
      const missing = requireCredential(state.credential)
      if (missing !== undefined) return missing
      const found = findRepository(state.repos, args?.repository)
      if (found.problem !== undefined) return failure('Cannot close the issue: ' + found.problem)
      const number = issueNumberArg(args?.issue_number)
      const pullNumber = issueNumberArg(args?.pull_number)
      if (number === undefined) return failure('issue_number must be a positive integer.')
      if (pullNumber === undefined) return failure('pull_number must be a positive integer.')
      const entry = found.entry
      const pull = await state.client.getPullRequest(entry.owner, entry.repository, pullNumber)
      const merged = pull?.merged === true || (typeof pull?.merged_at === 'string' && pull.merged_at !== '')
      if (!merged) {
        return failure(
          'Pull request #' + String(pullNumber) + ' is not merged, so the issue stays open. A passing local run is not a reviewed change.',
          'merge the pull request first, then call this tool again.',
        )
      }
      const headRef = typeof pull?.head?.ref === 'string' ? pull.head.ref : ''
      const haystack = [headRef, typeof pull?.title === 'string' ? pull.title : '', typeof pull?.body === 'string' ? pull.body : ''].join('\n')
      const linked = headRef === 'issue-' + String(number) || new RegExp('(?:^|[^0-9])#' + String(number) + '(?![0-9])').test(haystack)
      if (!linked) {
        return failure(
          'Pull request #' + String(pullNumber) + ' does not name issue #' + String(number) + ', so the issue stays open.',
          'close it from a browser when the merged pull request really belongs to another issue.',
        )
      }
      const closed = await state.client.updateIssue(entry.owner, entry.repository, number, {
        state: 'closed',
        state_reason: args?.reason === 'not_planned' ? 'not_planned' : 'completed',
      })
      const issue = normalizeIssue(closed)
      return payload({
        ok: true,
        repository: entry.owner + '/' + entry.repository + '#' + String(number),
        state: issue.state,
        stateReason: issue.stateReason,
        mergedPullRequest: pullNumber,
        note: 'The close is guarded by the merged pull request and never reopens the issue on a later read.',
      })
    } catch (error) {
      return failure('Closing the issue failed: ' + messageOf(error))
    }
  },
}

export const githubIssues = {
  inject: ['tools', 'skills'],
  apply(ctx, config) {
    runtimeConfig = config
    for (const definition of Object.values(tools)) {
      assertTypeBoxSchema(definition.name, definition.parameters)
      ctx.tools.register(definition)
    }
    if (typeof ctx.skills?.register === 'function') {
      let body
      try {
        body = readFileSync(SKILL_PATH, 'utf8')
      } catch {
        body = undefined
      }
      if (typeof body === 'string' && body.trim() !== '') {
        ctx.skills.register({
          name: 'github-issue-workflow',
          description:
            'Configure GitHub issue access and run the six-step issue workflow: read the issue, check it against the code, implement the smallest change, verify, and reply on the issue.',
          body,
        })
      }
    }
  },
}

export default githubIssues

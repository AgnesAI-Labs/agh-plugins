// Offline smoke test: a local HTTP server stands in for api.github.com so the
// request shaping, error mapping and the merge guard are exercised without a
// token or network access.

import http from 'node:http'
import test from 'node:test'
import assert from 'node:assert/strict'
import { githubIssues } from '../index.mjs'

const ISSUE = {
  number: 7,
  title: 'Crash when the cache is empty',
  body: 'Steps: open the page with no cache entries.',
  state: 'open',
  html_url: 'https://github.com/acme/widgets/issues/7',
  labels: [{ name: 'dsh' }, { name: 'dsh:state:todo' }],
  assignees: [{ login: 'octocat' }],
  comments: 2,
  updated_at: '2026-12-01T10:00:00Z',
  created_at: '2026-11-30T09:00:00Z',
}

const ASSIGNED_ISSUE = {
  number: 11,
  title: 'Follow up on the cache work',
  body: 'Assigned without a label.',
  state: 'open',
  html_url: 'https://github.com/acme/widgets/issues/11',
  labels: [],
  assignees: [{ login: 'octocat' }],
  comments: 0,
  updated_at: '2026-12-02T10:00:00Z',
  created_at: '2026-12-02T09:00:00Z',
}

const UNASSIGNED_ISSUE = {
  number: 12,
  title: 'Nobody picked this up',
  body: 'No label and no assignee.',
  state: 'open',
  html_url: 'https://github.com/acme/widgets/issues/12',
  labels: [],
  assignees: [],
  comments: 0,
  updated_at: '2026-12-03T10:00:00Z',
  created_at: '2026-12-03T09:00:00Z',
}

const OTHER_ASSIGNEE_ISSUE = {
  number: 13,
  title: 'Someone else is on it',
  body: 'Assigned to another account and unlabeled.',
  state: 'open',
  html_url: 'https://github.com/acme/widgets/issues/13',
  labels: [],
  assignees: [{ login: 'someone-else' }],
  comments: 0,
  updated_at: '2026-12-04T10:00:00Z',
  created_at: '2026-12-04T09:00:00Z',
}

function startFake() {
  const seen = []
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    let raw = ''
    request.on('data', (chunk) => {
      raw += chunk.toString('utf8')
    })
    request.on('end', () => {
      seen.push({ method: request.method, path: url.pathname, search: url.search, authorization: request.headers.authorization })
      const send = (status, body) => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(body === undefined ? '' : JSON.stringify(body))
      }
      if (url.pathname === '/user') return send(200, { login: 'octocat' })
      if (url.pathname === '/repos/acme/widgets') return send(200, { full_name: 'acme/widgets', default_branch: 'main', private: false })
      if (url.pathname === '/repos/acme/widgets/issues') {
        const wanted = (url.searchParams.get('labels') ?? '').split(',').filter((name) => name !== '')
        const rows = [ISSUE, ASSIGNED_ISSUE, UNASSIGNED_ISSUE, OTHER_ASSIGNEE_ISSUE, { number: 8, title: 'PR row', pull_request: {} }]
        // A real server filters by label before answering, so a label-filtered
        // request must never return an issue that lacks the label.
        const filtered = wanted.length === 0
          ? rows
          : rows.filter((row) => row.pull_request !== undefined || row.labels.some((label) => wanted.some((name) => name.toLowerCase() === label.name.toLowerCase())))
        return send(200, filtered)
      }
      if (url.pathname === '/repos/acme/widgets/issues/7' && request.method === 'GET') return send(200, ISSUE)
      if (url.pathname === '/repos/acme/widgets/issues/7' && request.method === 'PATCH') {
        return send(200, { ...ISSUE, state: 'closed', state_reason: 'completed' })
      }
      if (url.pathname === '/repos/acme/widgets/issues/7/comments' && request.method === 'POST') {
        return send(201, { id: 99, html_url: 'https://github.com/acme/widgets/issues/7#issuecomment-99', body: JSON.parse(raw).body })
      }
      if (url.pathname === '/repos/acme/widgets/branches/issue-7') return send(200, { name: 'issue-7', commit: { sha: 'abc123' } })
      if (url.pathname === '/repos/acme/widgets/pulls' && request.method === 'POST') {
        return send(201, { number: 9, html_url: 'https://github.com/acme/widgets/pull/9', state: 'open', draft: JSON.parse(raw).draft })
      }
      if (url.pathname === '/repos/acme/widgets/pulls/9') {
        return send(200, { number: 9, merged: false, merged_at: null, head: { ref: 'issue-7' }, title: 'Fix 7', body: 'Closes #7' })
      }
      if (url.pathname === '/repos/acme/widgets/pulls/10') {
        return send(200, { number: 10, merged: true, merged_at: '2026-12-02T10:00:00Z', head: { ref: 'issue-7' }, title: 'Fix 7', body: 'Closes #7' })
      }
      return send(404, { message: 'Not Found' })
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, baseUrl: 'http://127.0.0.1:' + String(server.address().port) }))
  })
}

function harness(baseUrl) {
  const store = new Map()
  const tools = new Map()
  const ctx = {
    tools: { register: (tool) => tools.set(tool.name, tool) },
    skills: { register: () => undefined },
    store: {
      get: (key) => store.get(key),
      set: (key, value) => {
        store.set(key, value)
      },
    },
  }
  githubIssues.apply(ctx, {
    tokenEnv: 'SMOKE_GITHUB_TOKEN',
    baseUrl,
    proxyMode: 'direct',
    repositories: [
      {
        owner: 'acme',
        repository: 'widgets',
        inclusionLabel: 'dsh',
        assignee: '@me',
        includeUnassigned: true,
        prCreationEnabled: true,
        baseBranch: 'main',
      },
    ],
  })
  return { tools, ctx }
}

function textOf(result) {
  return result.content.map((item) => item.text).join('\n')
}

test('github issue workflow end to end', async () => {
  const fake = await startFake()
  process.env.SMOKE_GITHUB_TOKEN = 'smoke-token-value'
  try {
    const { tools, ctx } = harness(fake.baseUrl)
    assert.equal(tools.size, 8, 'all eight tools register')

    const status = JSON.parse(textOf(await tools.get('task_board_github_setup').execute({}, ctx)))
    assert.equal(status.credential.configured, true)
    assert.equal(status.credential.source, 'environment variable SMOKE_GITHUB_TOKEN')
    assert.equal(JSON.stringify(status).includes('smoke-token-value'), false, 'the token value never appears')

    const tested = JSON.parse(textOf(await tools.get('task_board_github_setup').execute({ action: 'test' }, ctx)))
    assert.equal(tested.login, 'octocat')
    assert.equal(tested.checks[0].ok, true)

    const listed = JSON.parse(textOf(await tools.get('task_board_github_list').execute({ repository: 'acme/widgets' }, ctx)))
    assert.equal(listed.returned, 3, 'the label, assignee and unassigned channels are all listed; the pull request row is not an issue')
    assert.equal(listed.scanned, 4, 'every issue is fetched, not only the label-carrying ones')
    assert.equal(listed.filters.label, null, 'the inclusion label is never sent as a server-side filter')
    assert.deepEqual(listed.issues.map((row) => [row.number, row.channel]), [[7, 'label'], [11, 'assignee'], [12, 'unassigned']])

    const withExcluded = JSON.parse(textOf(await tools.get('task_board_github_list').execute({ repository: 'acme/widgets', includeExcluded: true }, ctx)))
    assert.deepEqual(withExcluded.issues.map((row) => row.number), [7, 11, 12, 13])
    assert.equal(withExcluded.issues[3].included, false)
    assert.equal(withExcluded.issues[3].channel, 'none')

    const labelledOnly = JSON.parse(textOf(await tools.get('task_board_github_list').execute({ repository: 'acme/widgets', label: 'dsh' }, ctx)))
    assert.deepEqual(labelledOnly.issues.map((row) => row.number), [7], 'an explicit label filter still narrows the request')

    const got = JSON.parse(textOf(await tools.get('task_board_github_get').execute({ repository: 'acme/widgets', issue_number: 7 }, ctx)))
    assert.equal(got.issue.title, ISSUE.title)
    assert.equal(got.ledger.knownBefore, false)
    assert.equal(got.ledger.watermarkAfter, ISSUE.updated_at)
    assert.equal(got.columnLabel, 'todo')

    const prompted = JSON.parse(textOf(await tools.get('task_board_github_prompt').execute({ repository: 'acme/widgets', issue_number: 7 }, ctx)))
    assert.match(prompted.prompt, /# Handle GitHub issue acme\/widgets#7/)
    assert.match(prompted.prompt, /issue-7/)
    assert.equal(prompted.prompt.includes(ISSUE.body), false, 'the prompt links the issue instead of embedding the body')

    const commented = JSON.parse(textOf(await tools.get('task_board_github_comment').execute({ repository: 'acme/widgets', issue_number: 7, body: 'Done: see branch issue-7.' }, ctx)))
    assert.equal(commented.commentId, 99)

    const tooLong = await tools.get('task_board_github_comment').execute({ repository: 'acme/widgets', issue_number: 7, body: 'x'.repeat(16_001) })
    assert.equal(tooLong.isError, true)
    assert.match(textOf(tooLong), /never truncates/)

    const pr = JSON.parse(textOf(await tools.get('task_board_github_create_pr').execute({ repository: 'acme/widgets', issue_number: 7 }, ctx)))
    assert.equal(pr.pullRequest.number, 9)
    assert.equal(pr.pullRequest.draft, true)

    const refused = await tools.get('task_board_github_close_issue').execute({ repository: 'acme/widgets', issue_number: 7, pull_number: 9 })
    assert.equal(refused.isError, true)
    assert.match(textOf(refused), /not merged/)

    const closed = JSON.parse(textOf(await tools.get('task_board_github_close_issue').execute({ repository: 'acme/widgets', issue_number: 7, pull_number: 10 }, ctx)))
    assert.equal(closed.state, 'closed')

    const patched = fake.seen.filter((row) => row.method === 'PATCH')
    assert.equal(patched.length, 1, 'the refused close wrote nothing')

    const stored = JSON.parse(textOf(await tools.get('task_board_github_repositories').execute({ action: 'add', entry: 'acme/other-repo', baseBranch: 'trunk' }, ctx)))
    assert.equal(stored.stored.length, 1)
    const listedEntries = JSON.parse(textOf(await tools.get('task_board_github_repositories').execute({ action: 'list' }, ctx)))
    assert.equal(listedEntries.repositories.length, 2)
  } finally {
    delete process.env.SMOKE_GITHUB_TOKEN
    await new Promise((resolve) => fake.server.close(resolve))
  }
})

test('a missing token fails before any request', async () => {
  const { tools, ctx } = harness('http://127.0.0.1:1')
  const result = await tools.get('task_board_github_list').execute({ repository: 'acme/widgets' })
  assert.equal(result.isError, true)
  assert.match(textOf(result), /No GitHub token is configured/)
})

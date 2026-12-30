# GitHub issue workflow for Agnes Harness

Runs GitHub issue work end to end from an agent session: read the issue, render the execution prompt, comment, open the pull request, and close the issue only after that pull request merged.

This package is the GitHub half of the upstream board provider extension (upstream version 0.4.45). The upstream package synchronized GitHub issues into a task-board card and shipped the agent tools plus a board interface. The board plugin it depended on needs a host service that this host does not expose, so the converted package keeps the capability that stands alone — the GitHub read and write side — and records what it read in a local ledger instead of a card.

## Tools

| Tool | What it does |
| --- | --- |
| `task_board_github_setup` | Reports the credential source (never the value), the proxy a request would actually use, the repository entries and the ledger. `action: "test"` also calls GitHub and names the authenticated account, each repository's default branch and how many open issues carry the inclusion label. |
| `task_board_github_repositories` | Lists, adds and removes repository entries. Entries live in the host plugin store; an entry declared in the plugin configuration row always wins. |
| `task_board_github_list` | Lists the issues of one repository and decides locally which of them the configuration takes in: inclusion label, assignment to the configured login (`@me` follows the authenticated account), or the unassigned channel. The inclusion label is never sent as a server-side `labels` filter, so an issue that qualifies only by assignment or by having no assignee is still fetched and reported; `label` narrows the request only when the caller asks for it. |
| `task_board_github_get` | Reads one issue with its body, labels, assignees, remote column label, comment count and the ledger watermark. |
| `task_board_github_prompt` | Renders the execution prompt (task, workflow, constraints, done criteria) and records the remote text it was built from. The prompt links the issue instead of embedding its body. |
| `task_board_github_comment` | Posts one Markdown comment, 1 to 16000 characters; an over-long body is refused rather than truncated. |
| `task_board_github_create_pr` | Opens the pull request from `issue-<number>` into the base branch and refuses while that branch is not on the remote. |
| `task_board_github_close_issue` | Closes the issue only when the named pull request is merged and names that issue. |

The bundled `github-issue-workflow` skill carries the six-step procedure and the failure-reading notes.

## Configuration

The plugin configuration row (or `agh plugins config set`) accepts:

| Key | Default | Meaning |
| --- | --- | --- |
| `tokenEnv` | `GITHUB_TOKEN` | Environment variable holding the token. `GH_TOKEN` is read as a fallback; no other source exists and nothing is written back. |
| `repositories` | `[]` | Repository entries, each with `owner`, `repository`, `inclusionLabel` (`dsh`), `assignee` (`@me` for the authenticated account), `includeUnassigned`, `baseBranch` (`main`), `prCreationEnabled`, `draftPrPolicy` (`draft`), `closeIssueOnMerge`, `pollingIntervalMs`, `managedLabelPrefix` (`dsh:`), `stateLabels` and `prPhaseLabel`. |
| `proxyMode` | `auto` | `auto` follows `HTTPS_PROXY` / `https_proxy` / `ALL_PROXY` / `all_proxy`; `custom` pins `proxyUrl`; `direct` never proxies. `NO_PROXY` applies to both proxying modes, down to a per-entry `:port`. |
| `proxyUrl` | `''` | Custom proxy URL; a missing scheme is filled in as `http://`. Only http and https proxies are supported, because the transport is a `CONNECT` tunnel. |
| `baseUrl` | `https://api.github.com` | API root, for a GitHub Enterprise deployment or a local test server. |
| `requestTimeoutMs` | `30000` | Bound on every request. |

The column labels keep their upstream values (`dsh:state:todo` and friends) so an existing repository that already carries them reads the same way. They are only reported by `task_board_github_get`; this package never rewrites labels.

## What moved and what did not

Kept: the GitHub REST client with its 30-second bound and one transport retry for idempotent methods, the three inclusion channels, the remote-column label projection, the templated execution prompt with its delimiter neutralizer, the comment length limit and the merged-pull-request guard for closing.

Not kept, because they belong to the upstream host's board and browser surfaces:

- the `task_board_github_refresh` and `task_board_github_link_pr` tools, which existed only to drive the board ledger, together with materializing issues as board cards, column moves and the bounded remote-close cycle (needs the board provider service);
- the React task-detail section, settings card and `#<issue>` card badge;
- the loopback settings routes and the host credential store: a token comes from the environment instead, so no route can read it back;
- AI issue analysis, which used the host model router behind the board seat.

The ledger records the last agreed remote title, body, `updated_at` watermark and prompt fingerprint per issue, bounded tombstones included, so a later read can tell a stale snapshot from a fresh one and a rendered prompt from an edited one.

## Development

```sh
node --test tests/smoke.test.mjs
```

The smoke test runs a local HTTP server in place of the GitHub API, so it needs no token and no network.

## Licence

Apache-2.0, as the upstream package.

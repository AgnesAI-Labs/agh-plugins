# Team hub provider for the workbench task board

This package is the team-collaboration provider of the task board for Agnes Harness. It ties
this machine to a cloud team hub: the hub assigns issues to the members bound here, this host
registers itself, claims one issue under a lease, reports progress, asks decision questions and
writes the execution verdict back.

Upstream the provider also mirrored claimed issues as board cards through a browser extension
half and a board-only action seat. A community plugin has neither, so the conversion keeps what
is protocol instead of chrome: the hub client, the lease ledger, the settlement mapping and the
question handshake, exposed as tools. A card can be created by the board package itself; the
claim credentials live in this package's own ledger.

## Tools

| Tool | What it does |
| --- | --- |
| `team_hub_status` | Offline report of hub URL, team id, members, token presence (never the value), protocol constants and the local claim ledger. |
| `team_issues` | List the issues the hub hands this host (`GET /issues`). |
| `team_comments` | Read one issue's comment thread. |
| `team_host_register` | Register the host and its members (`POST /hosts/register`); the host id is stored locally. |
| `team_host_heartbeat` | One heartbeat (`POST /hosts/:id/heartbeat`), 15 s cadence. |
| `team_claim` | Claim an issue under a lease (`POST /issues/:id/claim`); `resume: true` re-claims with the held attempt. |
| `team_renew_lease` | Renew the held lease (`POST /issues/:id/renew-lease`), 20 s cadence. |
| `team_settle` | Write the verdict back (`POST /issues/:id/settle`). |
| `team_comment` | Post one Markdown comment (`POST /issues/:id/comments`). |
| `team_question_open` | Report one decision question with an ask id and version (`POST /issues/:id/questions`). |
| `team_question_withdraw` | Withdraw a pending question (`POST /questions/:id/withdraw`). |

A bundled skill, `team-hub`, walks a session through the same order: status, register, claim,
work, settle, and what to do when a refusal is final.

## Configuration

The provider reads its settings from the environment on every call, so a rotated token or a new
team applies without restarting anything:

| Variable | Meaning |
| --- | --- |
| `TEAM_HUB_URL` | Hub base URL, for example `https://hub.example.com`. |
| `TEAM_HUB_TEAM_ID` | Team id this host belongs to. |
| `TEAM_HUB_TOKEN` | The Host Token. Never printed, never written to the ledger. |
| `TEAM_HUB_TOKEN_REF` | Optional: the name of another variable that holds the token. |
| `TEAM_HUB_HOSTNAME` | Hostname the hub shows; defaults to the machine hostname. |
| `TEAM_HUB_MEMBERS` | Comma separated `memberId:presetId[:model]` bindings announced by registration. |

The plugin config accepts the same keys (`hubUrl`, `teamId`, `tokenRef`, `hostname`, `members`)
and takes precedence over the environment.

## Ledger

`$AGH_HOME/agh-client-ui-task-board-team/state.json` holds the registered host id and, per
claimed issue, the lease token, the execution attempt id, the lease expiry and the issue title.
It is written atomically with mode `0600`. Reconnect idempotency depends on that file alone: a
settlement clears the entry it settled, and a final refusal drops it, while a retryable refusal
keeps it.

## Refusals

The hub's `{ error: { code, message } }` envelope is the refusal reason. A deterministic 4xx
(`412 LEASE_EXPIRED` and the rest) is final: the claim is dropped and a new outcome needs the
work to start again. `401`, `408`, `429`, any `5xx`, a transport failure, and a 4xx without the
envelope stay retryable, because those can still land.

An unreachable or unconfigured hub always answers with readable text and an error result; no
tool throws, and no tool prints the Host Token.

## Limits

- Questions are reported one at a time, because the hub's question schema stores a single
  question.
- Execution summary text is clipped to 4000 characters; comments are capped at 32768 UTF-8
  bytes.
- The activity stream is what this host observed; only a member session may read the hub's
  full activity feed.

## License

BSD-3-Clause.

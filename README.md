# Remote task board (ssh)

A task board provider that runs a pinned card as a headless agent session on a
remote host reached over ssh, with a POSIX launcher that survives this host
going away.

## What it registers

- `task_board_ssh` — create, bind, read, run, status, log and followup for a card.
- `task_board_ssh_target` — read or pin a card target.
- `task_board_ssh_status` — the run state and one page of the run log.
- `task_board_ssh_follow_up` — one more instruction for the same session.
- `task_board_ssh_runs` — the local ledger and per-host queue, read-only and offline.
- `taskboard.ssh.cards` — a durable projection of card phase per card, derived
  from the structured `board:` marker in tool results. It is declared in
  `capabilities.projections` (input event `tool/result`, 120 KB state budget),
  `projections` is in `inject`, and `apply` registers it unconditionally; the
  projection is the AGH replacement for the source's browser card badges, and
  every tool reply prints its state.
- the `task-board-ssh` skill.

## Configuration

`enabled`, `defaultHost`, `defaultAgent`, `defaultMode` (`direct` or `proxy`),
`perHostCap`, `stateDir` (absolute; the ledger lives there), `hosts`
(`[{alias, target, port?, tags?}]`). A target must use a configured alias, so a
model-chosen value cannot reach an arbitrary host. Without `stateDir` the ledger
refuses with `state-unconfigured` instead of guessing a directory.

## How a run works

1. The remote home is read from the login shell once per run (`printf %s "$HOME"`),
   so every later path is an absolute, quoted string; the launcher is told its
   state directory explicitly with `TASK_BOARD_SSH_STATE`, so the caller and the
   launcher always agree on one directory.
2. `start` installs `<home>/.agh/task-board-ssh/launcher.sh` on the host
   (idempotent, same bytes at the same path), writes `runs/<runId>/prompt.txt`
   and `runs/<runId>/cmd.sh`, then calls the launcher with `start <runId>`.
3. The launcher runs `cmd.sh` with `setsid` when the host has it, records
   `pid`, `pid.start`, `stdout.log`, `stderr.log` and, when the run ends, `exit`.
4. `status` and `log` only read those files; `cancel` signals the process group
   (only after the start marker matches) or the single verified pid.

Remote state lives at `<remote home>/.agh/task-board-ssh`, with the home read
from the host's login shell rather than guessed from a quoted token. The local ledger lives
at the absolute `stateDir` given in the plugin settings and holds the spec, the
prompt and the last known phase, never log bytes; with no `stateDir` the tools
refuse with `state-unconfigured` instead of guessing a directory.

Proxy mode writes the launcher, `runs/<runId>/prompt.txt` and
`runs/<runId>/cmd.sh` into that state directory and runs the agent here with
`TASK_BOARD_REMOTE_HOST` exported, so a local session drives the host.

## Agents

`dsh`, `claude` and `codex` use the documented headless command lines and read
the prompt from stdin. `custom` needs a command that references
`{prompt_file}`; `{cwd}` and `{session}` are also available.

## Limits

- The launcher needs a POSIX `sh`; without `setsid` a cancel can only signal
  one verified pid, so grandchildren may outlive it.
- A `workspaceId` git run sends a bundle of the local repository commits and
  does not fetch the per-run branch back; copy the branch out yourself.
- `log` pages stdout (stderr stays at `runs/<runId>/stderr.log`); a filtered
  scan reads at most 1 MiB per call, a raw page at most 128 KiB.
- Only one stream is paged per call, and at most 128 KiB per call.
- The ledger is local, so a run started from another machine is not listed here.

## Surfaces and the browser half

`inject: ['tools','skills','projections']`, `provides: ['tool','ui']`,
`capabilities.projections` declares `taskboard.ssh.cards` (input `tool/result`,
120 KB state budget), and the board projection registers on the host.

The source's browser half ships as an AGH client module instead of React seats:

- `agnes.clientDescriptors` binds `./agnes.client.json` to this plugin row,
  declaring one home entry (`Remote task board`) and a `client.js` entry.
- `client.js` exports `apply(ctx)` and registers the home panel through
  `ctx.homeEntries.register`. The panel renders the board columns (run, card,
  host, agent, phase, exit) with an explicit empty state and the card action
  legend; it reads no host and holds no credential.
- The card badge becomes the board projection row per card, the detail/log view
  becomes the `read`/`status`/`log` card actions, and the target picker and
  settings card become the target parameters and the plugin settings.

## License

Apache-2.0.

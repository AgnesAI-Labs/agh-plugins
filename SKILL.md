---
name: task-board-ssh
description: Run a task board card on a configured host alias over ssh, then read its status, log and follow-up back without keeping a local session.
---

# Remote task board over ssh

A card carries a title, a prompt and a target. The target names a host alias
from the plugin `hosts` allowlist, a mode, an agent and a workspace; a card can
never name a raw ssh destination.

## Create and run

- `task_board_ssh {action:"create", title, prompt, host, workspacePath, run:true}`
  makes the card, binds the target and starts the run.
- `task_board_ssh {action:"run", taskId}` starts a bound card.
- `task_board_ssh {action:"bind", taskId, ...target}` retargets a card; the host,
  the agent and the directory are checked before anything is saved.

## Read

- `status`: phase (`running`, `settled`, `lost`, `cancelled`, `idle`), exit code,
  log bytes and the cancelled marker, the same shape while running and after.
- `log`: one byte page of the run log, `offset` in and `nextOffset` out; thinking
  tokens and system banners are filtered unless `raw:true`.
- `task_board_ssh_runs`: the local ledger and the per-host queue depth, offline.

## Follow up and stop

`followup` re-enters the card with the earlier session resumed when the previous
log carries a session id; otherwise a fresh run carries the previous summary and
the reply says so. `kind:"rework"` asks again for work the previous run got wrong.

`task_board_ssh_status` also reports, and `task_board_ssh_follow_up` is the same
as `followup`. A cancel signals the recorded process group when the host has
`setsid`, otherwise only the verified pid, and records exit 143.

## Rules

- The launcher verifies a recorded start marker before reporting a pid as alive,
  so a recycled pid is never mistaken for the run.
- A run keeps going while this host is away; a status call re-reads it.
- The ledger path is the `stateDir` given in the plugin settings; without it the
  ledger tools refuse with `state-unconfigured` instead of guessing a directory.
- Each host has its own FIFO queue with the configured cap, so one busy host
  never blocks another.

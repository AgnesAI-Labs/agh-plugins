# BrowserSkill

Drive the user's own Chrome, Edge, or Firefox browser through the BrowserSkill `bsk` CLI. The
CLI talks to a local daemon, and the daemon talks to the browser extension the user installed, so
the browser keeps the user's real sessions, logins, and cookies. Browser work therefore needs the
host's shell tool: run `bsk` commands, read their output, and keep going.

## Before the first browser command

1. Confirm the CLI: `bsk --version`. Use `bsk --help` and `bsk <command> --help` for the exact
   flags of the installed version instead of guessing.
2. Confirm the setup: `bsk doctor`. It reports whether the daemon answers and whether a browser
   extension is connected.
3. If the extension is not connected, ask the user to install and enable the BrowserSkill extension
   in their browser, then re-run `bsk doctor` before the first real task:
   - Chrome Web Store: https://chromewebstore.google.com/detail/hhcmgoofomhgciiibhipgmgkgnoenaoi
   - Edge Add-ons: https://microsoftedge.microsoft.com/addons/detail/browserskill/emacgiaaaiojkkpkddmmdfhmokgmnikg

Never install or upgrade `bsk` with `sudo`.

## Core workflow

1. **Open**: `bsk open <url>` starts a browser session (or reuses the current one) and navigates.
2. **Inspect**: read the page state the command returns before acting. Prefer semantic targets
   (visible text, labels, roles) over brittle CSS positions that change between page loads.
3. **Act**: `bsk click <target>` and `bsk fill <target> <value>` for interaction.
4. **Synchronise**: `bsk sync` waits for the page to settle before the next step, and is the right
   call after any action that triggers navigation or background loading.
5. **Extract**: ask for structured data, full-page screenshots, or file downloads when the task needs
   evidence rather than a one-line answer.
6. **Close**: `bsk close` ends the session and releases the browser tab. Close when the task is done
   or when the user asks; leave the session open only while follow-up steps are expected.

`bsk` also covers file upload, task video recording, saved recipes, and website debugging. Reach for
those only when the task needs them, and check `bsk --help` for their surface.

## Sessions and concurrency

The daemon scopes every browser session automatically for the current conversation, so concurrent
conversations and subagents do not share tabs. Do not add manual session flags to separate them.
Reuse one session per task so that page state, form input, and scroll position stay coherent.

## Daemon on restricted hosts

A GUI host may run agents inside a sandbox that forbids detaching a background process. There the
first browser command fails with `automatic daemon startup failed` or `cannot start an independent
daemon`. This is a host property, not a broken installation:

1. Start the daemon once from a long-lived hidden background task:
   `bsk daemon start --foreground`.
2. Verify it from a separate call: `bsk status --json` (a live daemon returns a `pid`).
3. Run later `bsk` commands with `BSK_AUTO_START=0` so they reuse that daemon instead of starting
   their own.
4. Keep `BSK_HOME` identical between the daemon and the clients, otherwise they look for different
   discovery files.

If the host cannot keep a background task alive, tell the user the daemon must be started in an
independent terminal and that closing that terminal ends the browser session.

## Reporting

State plainly what the browser actually did: the URL visited, the action performed, and the
observed result. If a step failed because the extension was disconnected, the daemon was
unreachable, or the page changed, report that instead of guessing at what the page contains.

---
name: plugin-update-audit
description: Audit installed plugin versions against the newest version their registry serves, gate each offered update on the declared runtime range, and report the plugin layer diff before anything is installed.
---

# Plugin update audit

Answer "which of my plugins can I update, and what stops the rest?" from recorded facts, not guesses.

## 1. Read the installed snapshot

Call `plugin_lifecycle_status`. It reads the host package status and returns each installed package with
its version, source, desired and actual state. A `file` or `git` source has no registry version to
compare, so it is not an update candidate.

## 2. Read what the registry serves

Call `plugin_registry_check` with the ids from step 1. The plugin performs the registry lookup itself and
returns the served version, the runtime range the release declares, and one decision per package. Never
invent a version: `registry-unreadable` means the lookup failed and is not "up to date".

## 3. Decide the offers

Call `plugin_update_check` with `installed`, `released`, `ignored` (exact id plus version pairs the user
asked to skip), `platformScopes` (scopes whose version belongs to the platform itself, never updated in
bulk) and `runtime` (the running runtime version, from `agh --version`). Each returned row carries one
decision:

- `update` - newer release, runtime range satisfied, eligible.
- `ignored` - the user is skipping exactly this offered version; a later release appears again.
- `platform-managed` - owned by the platform scope, so it is not a bulk update.
- `blocked-runtime` - the release requires a newer runtime than the running one.
- `unverifiable-runtime` - the declaration or the running version could not be compared. Report it as
  unknown; never tell the user the runtime is too old.

`plugin_runtime_gate` answers a single declaration, and `plugin_layer_diff` reports what a change does to
the plugin layer: compare the snapshots before and after, and only the changed ids are listed.

## 4. Report, then act only on approval

Give the eligible rows with their version pair, then the blocked rows with the requirement. Applying is a
separate, approved step: call `plugin_update_apply` with the agreed ids (platform-owned ids and releases
that fail the runtime gate are refused before anything runs). It reports each row's own outcome, the
version that landed and whether a restart is required. Only when a row reports `restart: required` and
the user approves, call `plugin_restart`. It returns a plan first: a systemd mode it proves from this
process's own unit, or manual. A manual plan changes nothing and reports the command to run; never
describe it as a restart that happened. Never report an update as applied before the tool returns `installed`, and
never edit the profile layer to force a row.

State the audit limits: rows absent from the snapshot are unknown, an unreadable version is
`unverifiable-runtime`, and no network result is cached between calls.

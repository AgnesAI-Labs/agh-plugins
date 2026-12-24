---
name: skill-mcp-panel
description: Use when a task asks to inspect or add workspace Skills, or to connect, verify or remove MCP servers through the host approval flow instead of hand-edited configuration.
---

# Skill and MCP panel

This Skill is the operating procedure for two neighbouring jobs: keeping workspace Skills readable and installable, and connecting MCP servers without hand-editing host configuration. It relies on tools the host already provides (`skill_helper_import`, `skill_helper_create`, `skill_helper_install`, `mcp_manage`); it adds procedure, not new authority.

## Ground rules

- The host owns trust, enablement and approval. A prepared proposal is not an installed Skill and not a connected server; only a committed proposal is.
- Never paste credentials, tokens or API keys into a tool call, a Skill file or a server definition. Store them in AGH settings and reference the stored secret.
- Read before you write. Listing and reading are read-only; installation and connection change host state and ask the human.
- Skill targets inside the workspace are ordinary files under `.agh/skills/<name>/SKILL.md`; `$AGH_HOME/skills` and other tools' user folders are outside the workspace, so ask the human to inspect those in the host Skills list instead of guessing a path.

## Inspect workspace Skills before changing anything

1. Read the skill roots that exist in the workspace: `.agh/skills`, then `.agents/skills` and `.claude/skills` when the project uses them.
2. For each candidate folder, read `SKILL.md` and confirm the `name` and `description` frontmatter. Report the exact root and path you used; a missing file in one root is not proof the Skill is absent everywhere.
3. Use the host Skills list for trust, revision and enablement state. A readable file does not prove the Skill is trusted or enabled.

## Install or replace a Skill

1. Author the files first: `SKILL.md` with kebab-case `name` and `description`, plus optional `.md`, `.txt`, `.json`, `.yaml`, `.yml` or `.csv` resources outside `scripts/`.
2. Import or prepare the Skill through the reviewed installer: `skill_helper_import` for a local directory, ZIP or public repository, or `skill_helper_install` with `prepare-content` for files you already hold in this turn.
3. Report the returned proposal: its state, name, file list, digest, scope and whether enable was requested. Nothing is installed yet.
4. Commit only when the human wants the install. The host presents one confirmation for the frozen bytes; denial, cancellation or a changed lease cannot authorize installation.
5. Wait for `ready` before promising use. `installed` means present but not enabled, and `effective: "next-turn"` means the running turn keeps its previous Skill set.
6. A refusal that names a file, field, size or collision is final for that request; fix the named part and prepare again instead of retrying the same payload.

## Connect an MCP server

1. Call `mcp_manage` with `action: "list"` first, so the task does not create a duplicate server or overwrite one that is already connected.
2. For a local process, prepare a `stdio` definition with the executable and its arguments. For a hosted endpoint, prepare an `http` or `sse` definition with the endpoint URL.
3. Choose the narrowest sandbox that can work: `strict` unless the server needs a declared `workspacePath` write scope or `network`. `off-with-warning` requires explicit human acceptance and stays exceptional.
4. Prepare the definition, then report the returned `proposalId` and the definition you sent. Commit only after the human confirms; the host performs registration, trust and enablement with its own approval.
5. `status` checks a pending proposal; `cancel` withdraws one that is no longer wanted. A committed server becomes usable on later turns, so end the turn after submission instead of retrying the connection in the same turn.
6. If a server is already registered with the same identifier, report the conflict and ask whether to update it rather than preparing a second one.

## Reporting

- Summarise prepared proposals as pending, not done, and include the identifier needed to continue.
- When an installer or MCP port is unavailable in the current invocation, say the session lacks authorization for that management call and ask for a main-conversation turn. Do not fall back to editing host configuration files by hand.
- Never claim a test connection, tool count or OAuth state you did not observe; say what you checked and what remains unverified.

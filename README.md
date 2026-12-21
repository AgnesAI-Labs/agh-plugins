# agh-skill-mcp-panel

AGH Skills package that carries the operating procedure of the original skill and MCP panel: inspect workspace Skills, install them through the reviewed installer, and connect MCP servers through prepared proposals instead of hand-edited configuration.

The package contributes one Skill, `skill-mcp-panel`. It registers no tools of its own: the host already ships the management ports (`skill_helper_import`, `skill_helper_create`, `skill_helper_install` and `mcp_manage`), and this Skill states the order, the safety rules and the reporting rules for using them.

## What the Skill covers

- Reading workspace Skill roots (`.agh/skills`, `.agents/skills`, `.claude/skills`) before changing anything, and previewing `SKILL.md` frontmatter.
- Preparing a Skill through `skill_helper_import` or `skill_helper_install` (`prepare-content`), reporting the proposal, and committing only after the human confirms.
- Preparing an MCP definition (`stdio`, `http`, `sse`) through `mcp_manage`, choosing the narrowest sandbox, committing with native approval, and checking `status` afterwards.
- Refusal handling: credential hygiene, identifier collisions, next-turn activation, and the rule that a prepared proposal is not an installed Skill or a connected server.

## What stays with the host

Trust, enablement and approval are host decisions. This package cannot start a server, grant permissions, read outside the workspace, or bypass the installer review. The user-level Skill folder is outside the workspace and is reported through the host Skills list rather than guessed paths.

## Install

```sh
agh plugins pack . /tmp/agh-skill-mcp-panel.tgz
agh plugins add /tmp/agh-skill-mcp-panel.tgz --yes
agh skills list
```

Expect `skill-mcp-panel` among the Skills contributed by this package, with `trust=trusted` and `desired=enabled`.

## Notes

- The Skill body is read from `skills/skill-mcp-panel/SKILL.md` inside `apply`, so the registered text ships with the package.
- References to host tools are procedural only; no host file or configuration is modified by this package.
- The panel UI and terminal command of the original project are not part of this conversion.

MIT licensed.

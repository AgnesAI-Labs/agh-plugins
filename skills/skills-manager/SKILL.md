# Skills manager

Use this skill when a request is about the agent skills installed on this machine or in the
current project: what exists, what each one costs in prompt tokens, which are switched off, how
they are grouped and annotated, where new ones come from, and how to install, update, back up or
remove one.

## Roots

- `global` — `$AGH_HOME/skills`
- `project` — `<cwd>/.agh/skills`
- custom sources registered with `skills_sources`
- workspaces registered with `skills_workspaces` (`<path>/.agh/skills`)
- read-only third-party agent directories (Claude Code, Codex, Copilot, Cursor, Windsurf, Qoder,
  Trae, Shared Agent, Gemini CLI)

Enable/disable state, categories, notes and provenance live in
`$AGH_HOME/state/skills-manager.json`; trashed skills move to
`$AGH_HOME/trash/skills-manager/<id>/` with a manifest; backups live in
`$AGH_HOME/backups/skills-manager/`. No tool rewrites a skill file that it did not create.

## Workflow

1. `skills_list` for the inventory, `skills_detail` for one body.
2. `skills_set_enabled` on a skill, source or category to switch things off without deleting.
3. `skills_categories` and `skills_note` to organise and annotate.
4. `skills_discover` then `skills_catalog_install` for ClawHub / skills.sh community skills.
5. `skills_repos`, `skills_repo_install` and `skills_repo_updates` for GitHub skill repositories.
6. `skills_import` (folder, single `SKILL.md` or ZIP), `skills_create`, `skills_trash`,
   `skills_restore`, `skills_purge`.
7. `skills_backup` before an update, then `skills_repo_install` with `delta: true`.

## Notes

- Third-party agent directories are only ever read, never edited.
- Enabling/disabling is a manager-level decision; the original files stay byte-identical.
- Catalog and repository tools touch the network; an unreachable catalog or repository returns
  readable error text instead of failing the session.

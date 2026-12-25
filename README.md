# Terrain knowledge for AGH

In-process port of the Terrain ACP knowledge surface. No native Terrain binary is
required for the read paths: the plugin resolves projects from the Terrain registry
(`~/.terrain/registry.json`) or the nearest `.terrain/` directory and reads the
Markdown knowledge assets directly.

## Tools

- Project: `terrain_list_projects`, `terrain_project_overview`, `terrain_project_remark`, `terrain_project_remove`
- Knowledge: `terrain_search_docs`, `terrain_list_docs`, `terrain_read_doc`, `terrain_read_context`, `terrain_ask_query`
- Agent pack: `terrain_pack_meta`, `terrain_grep_pack`, `terrain_read_pack_file`, `terrain_source_slice`
- Health: `terrain_freshness`, `terrain_codegraph_drift`, `terrain_graphify_status`, `terrain_env_status`, `terrain_sdd_status`
- Write: `terrain_scan` (local index only; Litho and model-based context generation still need the Terrain CLI)

## Skills

`agent-architecture-skill`, `agent-context-skill`, `codegraph-skill`, `graphify-skill`,
`litho-documents-skill`, `repomix-context-skill`, `rtk-skill`, `sdd-workflow-skill`,
`terrain-ask-skill`, `terrain-knowledge-skill`, `understand-skill`.

## Note

Paths and wire formats follow the Terrain knowledge layout (`.terrain/index.md`,
`.terrain/agent/context.md`, `.terrain/agent/repomix.md`, `.terrain/.meta/human.json`,
`.terrain/graphify-out/`, `~/.terrain/registry.json`, `~/.terrain/sdd/<project>`).

`terrain_sdd_status` follows the Terrain SDD contract: sessions live in
`~/.terrain/sdd/<project>/sessions/<session>/outputs/`, the active session is
`~/.terrain/sdd/<project>/active.json` (`{"session_id": ...}`), phase outputs are
`1.requirements.md`, `2.tech-design.md`, `3.implementation.md`, `4.code-review.md`, and
`skill_ready` reports whether the `sdd-workflow-skill` resolves (explicit
`TERRAIN_SDD_SKILL`, `~/.terrain/preset_skills`, a dev `preset_skills` tree, or the skill
bundled with this package).

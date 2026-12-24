---
name: expert-summoning
description: Pick the right domain expert or expert team from the bundled roster, brief it with a persona-accurate delegation prompt, and merge the findings without replacing the current session persona.
---

# Expert summoning

The package bundles 331 expert personas in 22 divisions and 5 built-in expert teams. Every tool is read-only: it returns text, and the session decides whether to start a child agent.

## Workflow

1. **Locate the expert.**
   - `agency_list_experts` with no arguments lists the whole roster by division.
   - Filter with `division`, `query`, or `limit` when the roster is too long.
   - `agency_recommend_expert` scores a task description against every persona when you do not know which division fits.
2. **Read the persona** with `agency_get_expert` before delegating. Check that the expert really covers the task; do not delegate to a specialist whose scope does not match.
3. **Build the briefing** with `agency_summon_expert` (one expert) or `agency_summon_experts` (two to eight). The result contains the persona, the task and the hand-off rules.
4. **Start the child.** Use the host subagent tool with the persona block as the prompt prefix and the task block as the body. One child per expert; do not inline several personas into a single child.
5. **Merge and attribute.** Combine the children's findings yourself, name which expert produced which judgement, and state what stayed unresolved.

## Teams

- `agency_list_teams` shows the five built-in teams: product review, technical review, content planning, data review and research.
- `agency_get_team` returns one team in full, including every member assignment.
- `agency_summon_team` returns the coordinator briefing for a specific task: goal, constraints, delivery requirements and one assignment block per member. Start one child per member, then merge.

## Rules

- Never replace the current session persona with an expert persona; the expert lives in a child agent.
- Never invent an expert id. Verify with `agency_list_experts` or `agency_get_expert` first.
- Keep delegation scoped: a child that returns "done" without evidence is not a result. Ask for the artefacts or claims you need.
- If a tool reports a missing or unreadable bundled data file, say so plainly and continue with the tools that still work.

## Enabling experts

- Every expert starts disabled. `agency_list_experts` with `status: "all"` shows the full roster; `agency_set_experts_enabled` with `experts: ["all"]` or a list of ids/names enables them.
- A disabled expert or team cannot be summoned; call `agency_set_experts_enabled` / `agency_set_teams_enabled` first.

## Creating an expert or team

1. Draft with `agency_propose_custom_expert` or `agency_propose_expert_team`; present the preview and invite changes.
2. After the user confirms in their own language, call `agency_open_custom_expert_editor` or `agency_open_expert_team_editor` with the proposal id (or no id to save the latest pending draft).
3. Custom teams enable their members; state is kept in the plugin-owned JSON store, not in the host home.

## Locales

Pass `locale` (`zh`, `en`, `es`, `pt`) to every tool. Briefings, previews and coordinator prompts are localised; personas use the Chinese text when available and English otherwise.

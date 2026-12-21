# Agency experts for Agnes Harness

331 domain experts in 22 divisions and 5 expert teams, bundled locally and exposed as tools plus one workflow skill. Experts are disabled by default and become summonable after they are enabled; custom experts and teams can be authored through a propose/confirm flow.

Upstream this package registered a `subagents` service, a settings tab and a web client. Agnes Harness plugins get `tools` and `skills`, so the conversion keeps the roster, the enable/disable gating, the team coordinator policy and the create-with-AI authoring flow, and leaves child creation to the host subagent tool. The web client (settings panel, composer trigger, editor modals) has no plugin surface in this host; every management action is available as a tool instead, and the removal is documented here rather than silently dropped.

## Tools

| Tool | Purpose |
| --- | --- |
| `agency_list_experts` | Browse the roster by division, free-text query, limit and `status` (`enabled` by default, `all` includes disabled experts). |
| `agency_get_expert` | Read one expert: division, description, vibe and the full persona text. |
| `agency_summon_expert` | Build a delegation briefing (persona + task + hand-off) for one enabled expert. |
| `agency_summon_experts` | Build one briefing per expert for two to eight enabled experts on the same task. |
| `agency_list_teams` | List the five built-in and any custom expert teams with members, tags and coordinator template. |
| `agency_get_team` | Read one team with goal, constraints, delivery rules, coordinator policy and member assignments. |
| `agency_summon_team` | Build the coordinator briefing for an enabled team and a specific task. |
| `agency_recommend_expert` | Score a task description against every enabled persona and return the best matches. |
| `agency_set_experts_enabled` | Enable or disable experts; pass `experts: ["all"]` for the whole roster (upstream starts with all 331 disabled). |
| `agency_set_teams_enabled` | Enable or disable teams; pass `teams: ["all"]` for every team. |
| `agency_propose_custom_expert` | Validate a custom expert draft and render a preview without saving it. |
| `agency_open_custom_expert_editor` | Save and enable a confirmed expert draft as a `custom-<uuid>` expert. |
| `agency_propose_expert_team` | Validate a 2-8 member team draft (fuzzy member resolution) and render a preview. |
| `agency_open_expert_team_editor` | Save and enable a confirmed team draft; its members are enabled with it. |

Skill: `expert-summoning` — pick, brief and merge expert delegations, including the propose/confirm authoring flow.

## Enable/disable gating

Upstream models every expert as disabled until the user enables it in the Agency settings tab, and teams are enabled separately. This package keeps that contract: `data/roster.json` and `data/teams.json` are the read-only base library, while the enabled sets and any custom experts or teams live in a plugin-owned JSON store (`AGH_AGENCY_DATA_DIR`, otherwise a temporary `agh-agency-agents` directory). `agency_summon_expert`, `agency_summon_experts`, `agency_summon_team` and `agency_recommend_expert` refuse a disabled expert or team with readable error text.

## Create-with-AI authoring flow

1. Call `agency_propose_custom_expert` or `agency_propose_expert_team` during ideation and every revision. The tool validates the draft, stores it as a pending proposal and returns a Markdown preview with a proposal id.
2. Present the preview in the user's language and invite changes. Do not save during ideation.
3. After the user explicitly confirms in their own language, call the matching `agency_open_*_editor` tool (with the proposal id, or without it to save the latest pending draft). Custom experts are saved and enabled, and custom teams enable their members.

Drafts are stored in the same plugin-owned store, so a restart keeps an unconfirmed draft. They are global rather than per-window, which is the only behavioural difference from the upstream per-session proposal registry.

## Team coordinator prompts

Each team carries `coordinatorMode`, `coordinatorTemplateId` and `coordinatorPrompt`. `agency_get_team` and `agency_summon_team` render the coordinator policy from `data/team-prompts.json` (templates `general`, `product`, `technical`, `content`, `data`, `research`) including preparation material, member hand-off specification, review checklist and synthesis; a custom prompt is used verbatim.

## Locales

Every tool accepts `locale` (`zh`, `en`, `es`, `pt`, default `zh`). Briefings, previews, error text and coordinator prompts are localised; persona text uses the Chinese persona where upstream ships one and English otherwise.

## Data

- `data/roster.json` — 331 personas: id, division, name, description (zh + en), emoji, colour, vibe and the full persona body, with the Chinese persona when the upstream package ships one.
- `data/teams.json` — the five built-in teams with member slug, duty, instructions and coordinator fields.
- `data/team-prompts.json` — coordinator prompt catalogs for zh, en, es and pt.
- `data/divisions.json` — the 22 division ids.

Everything is read from the package at call time. Nothing touches the network; a missing file returns readable error text.

## Notes

- Personas are upstream content under the MIT licence; see `NOTICE.md` and `LICENSE.agency-agents.txt`.
- Persona text is passed through unchanged apart from neutralising a few product-name references so the bundle stays host-neutral.
- The upstream web client (settings tab, roster panel, composer `@` trigger, expert/team editor modals, sidebar entry) is not shipped: this host exposes tools and skills to plugins, not web client modules. Every management action it offered is covered by the tools above.

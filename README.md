# agh-desktop-office

Bundled Word and Excel Office templates and business writing skills for AGH.

## What is ported

| Upstream | This package |
| --- | --- |
| Curated Office case catalogue (Word / Excel examples + design notes) | `templates/` read on demand by the `office_templates` tool |
| Template preparation that copies an example into the session workspace | `office_template_prepare` (workspace writes, per-file sha256 check) |
| Native DOCX paragraph editing that keeps the template layout | `office_docx_inspect` and `office_template_write` (pure Node ZIP + WordprocessingML, no Python) |
| Seven business writing skills | Seven bundled `SKILL.md` skills registered at activation |
| Office delivery procedure | `office-document` skill |

## Not ported

The upstream package is a desktop composer. These parts depend on the host
process and are not reproduced:

- the browser composer panel and its `/api/office-templates` client route;
- the session mode service that stores the selected template per session;
- the host sandbox/subprocess wrappers around a bundled Python runtime;
- the composer's profile-private personal-template store: import, rename,
  archive and preview now live in `office_personal_templates` and a workspace
  library, not in a browser panel.

Template selection therefore happens through the tool arguments instead of a
composer UI, and Word editing runs in-process on DOCX parts rather than through
a confined Python worker.

## Tools

- `office_templates` — list templates, or one template with its design notes.
- Workbench panel — the `client/agnes.client.json` descriptor registers a
  read-only `workbench.panel` view listing the bundled templates with mode and
  category; it is the browse surface the desktop composer provided.
- `office_template_prepare` — copy a verified template into the workspace.
- `office_docx_inspect` — list DOCX paragraphs with ids, run ids, fonts,
  sizes, bold and `can_remove` flags.
- `office_template_write` — replace paragraph text (optionally per run, for
  mixed fonts), insert new paragraphs cloned from a recorded style
  (`additions`), and remove only paragraphs marked `can_remove`, keeping
  styles, page setup, headers, footers and embedded fonts.
- `office_session_mode` — set/read this session's Word or Excel mode and
  selected template; `office_template_prepare` refuses a template that does not
  match the session choice.
- `office_personal_templates` — import a workspace .docx/.xlsx into the
  personal library, list, rename, archive/restore or preview entries; personal
  ids work with `office_template_prepare`.
- `office_docx_validate` — check paragraph/text counts, styles, header and
  footer parts and embedded fonts before delivery.

A `tool_call` hook refuses to present `.docx` files under `office-templates/`
that were not produced or validated by these tools, so an unedited template
copy cannot be delivered as the final document.

The bundled skills and template design notes are rewritten to this package's
tool names at activation, and the shipped Markdown is already rewritten, so no
guide tells a model to call a tool this package does not register.

## Skills

`gov-doc-writing`, `meeting-recap`, `work-report-writer`, `research-writer`,
`saas-metrics-coach`, `dataset-health-audit`, `data-viz-gen`, and
`office-document`. The business skills keep their original licences, which are
bundled next to each skill.

## Data

`templates/` is installation-owned and read-only. Every task copies the example
it needs into its own workspace; `office_template_write` refuses to overwrite
its source path.

## Licence

MIT for the plugin code. Bundled skills and template assets keep the licences
recorded in their own `LICENSE` files: MIT for most skills, Apache-2.0 for
`research-writer`, and SIL OFL-1.1 for the font subset in the government notice
template.

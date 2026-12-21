---
name: perfect-web-clone
description: >-
  Reproduce a live website from its URL as a clean, deployable Vite + React
  project: capture source evidence, plan the whole page, author every section,
  build, measure fingerprints/weight/visual similarity, repair the worst part,
  and hand the measured result to the user. Use whenever the user asks to
  clone, copy, reproduce, replicate, rebuild or 复刻 a website or web page,
  including a minimal request containing only an action and a URL.
---

# Perfect Web Clone

Pixel-perfect cloning is this skill. The current agent is the harness runtime:
it reads evidence, writes code, and chooses repairs. The `pwc_*` tools are the
deterministic hands and eyes. They never call a model, never guess, and never
invent a section.

A single natural-language request such as “复刻 https://example.com” authorizes
the whole local reproduction workflow. Do not ask for routine confirmation when
the request contains a usable URL; a full-page clone is the default. Continue
across phases without returning control merely to announce progress.

Deployment is never implicit. Produce a local build and preview by default;
deploy only when the user explicitly asks.

Use one owning agent for the whole page so global visual context survives across
sections. Do not delegate unless the user explicitly asks.

## Non-negotiable execution contract

1. **One request runs the whole loop.** Capture → plan → author every section →
   build → measure → repair → hand off. Do not stop after the first viewport.
2. **Never fake a result.** If a gate cannot run, report it as a residual with
   the reason. A screenshot is not a clone; a static look-alike with dead
   controls is not done.
3. **Evidence before claims.** Every claimed pass must point at a concrete tool
   output (`source_id`, plan section name, build `dist_dir`, gate report).
4. **Repair the worst measured thing first.** Use section-level scores, not a
   single page-wide impression.
5. **The plan is the contract.** Every planned section becomes a real component
   at its planned `component_path`. Do not merge, drop, or rename sections to
   make a build pass.

## Continuous workflow

### 1. Resolve and resume

- Extract the target URL from the request. Ask only when no URL can be inferred.
- Check the workspace for `.pwc/run.json` and an existing `clone/` project.
  Resume from the last recorded stage instead of restarting.
- Record the current phase and its evidence after every successful phase.

### 2. Capture trustworthy source evidence

- Run `pwc_extract` with the URL. Require `ok: true` and keep the returned
  `source_id` for every later call.
- Surface the captured `ceiling` entries. HTTP capture gives you markup, asset
  references and text; it does not give computed styles, screenshots, or
  runtime interactions. State that limitation up front.
- If the page is WebGL, canvas-rendered, or scroll-choreographed, say so before
  authoring: content still clones, the runtime-drawn look may not.
- If extraction fails (network, non-HTML, empty body), stop and report the
  failure with the tool's error text. Do not hand-write “captured” evidence.

### 3. Plan the complete page

- Run `pwc_plan` with the `source_id`. Require `ok: true` and a non-empty
  `sections` array; an empty plan is a blocker, not a licence to invent.
- Treat the ordered real sections as both authoring and repair units. Every
  entry carries `name`, `namespace`, `component_path`, `bounds`, `counts` and a
  `task_description`.
- Record all planned section names in `.pwc/run.json`.

### 4. Create the shell and author every section

- Run `pwc_assemble`. It writes the shared files (`src/App.jsx`,
  `src/index.css`, `.pwc/run.json`) and copies the base Vite + React +
  Tailwind template. It never writes section components.
- For each section, read `pwc_section` before writing code. Use its
  `raw_html`, `text`, `headings`, `images` and `links` as the source of truth
  for structure, copy, and destinations.
- Write the component at exactly the planned `component_path`, in clean React
  with Tailwind. Requirements:
  - reproduce every visible text block and heading level in order;
  - use localized or absolute asset URLs that actually resolve — never
    hotlink a source CDN when a local copy is available;
  - keep link and button destinations that the source exposes;
  - preserve sticky/fixed behavior without clipping sticky ancestors;
  - attach `data-pwc-section="<name>"` to the section root so gates and humans
    can map pixels back to the plan.
- Implement interactions that are visibly required (menus, tabs, accordions,
  carousels) as real state changes, not CSS-only tricks. Attach
  `data-pwc-interaction="<id>"` to the control and `data-pwc-controlled="<id>"`
  to the surface it changes.
- Never edit `src/App.jsx`, `src/index.css` or `.pwc/run.json` by hand; re-run
  `pwc_assemble` instead.

### 5. Build before judging fidelity

- Run `pwc_build`. Require `success: true` and a non-null `dist_dir`.
- On failure, read `stdout_tail` / `stderr_tail`, fix the owning component, and
  rebuild. Do not disable a gate or delete a section to get green.

### 6. Verify in gate order

Run gates in this order and record each result:

1. `pwc_build` — production build succeeds and produced `dist_dir`.
2. `pwc_fingerprints` on `dist_dir` — require `total: 0`. Any hit means source
   framework traces (class names, `original.css`, `template--` refs) leaked into
   the clone; remove them at the root cause.
3. `pwc_weight` on `dist_dir` — require `ok: true` under the code budget
   (default 120 KB gzipped). Binary assets are reported separately and only fail
   when an explicit asset budget is supplied.
4. `pwc_score` — SSIM between a reference screenshot and the clone screenshot.
   Screenshots are not produced by the capture tool: take them with the host's
   browser capability when available and say which viewport and state each
   screenshot represents. With a sections JSON you also get per-section scores
   and `worst_section`; repair that one first.
5. Interaction replay — for every required interaction, verify the controlled
   surface actually changes. If the host cannot drive a browser, record it as a
   residual instead of claiming a pass.

### 7. Repair automatically

- Repair the worst measured item, rebuild, and re-measure. One item per
  iteration keeps the comparison honest.
- Typical repairs: replace leaked framework markup with clean semantic markup;
  shrink oversized bundles; localize hotlinked assets; fix the section whose
  SSIM is lowest; restores a missing critical region.
- Stop when every gate passes or progress stalls. Record the stall as a
  residual with the exact failing evidence.

### 8. Hand off honestly

Deliver either `ready_for_user_review` or `failed_with_residuals`, with:

- `source_id` and source URL;
- the plan (section names and component paths);
- `dist_dir` from the successful build;
- every gate result verbatim;
- the residual table: what failed, the measured value, and what a human should
  decide.

## Residual ledger format

```json
{
  "status": "ready_for_user_review | failed_with_residuals",
  "source_id": "...",
  "source_url": "https://...",
  "sections": [{ "name": "hero", "component_path": "src/components/sections/hero/HeroSection.jsx" }],
  "gates": [
    { "gate": "build", "ok": true, "evidence": "dist_dir=..." },
    { "gate": "fingerprints", "ok": true, "evidence": "total=0" },
    { "gate": "weight", "ok": true, "evidence": "code_kb=..." },
    { "gate": "score", "ok": false, "evidence": "ssim=0.71, worst_section=reviews" }
  ],
  "residuals": [{ "item": "reviews", "measured": "ssim 0.71", "decision_needed": "provide a reference crop or accept" }]
}
```

## Tool map

| Tool | Purpose |
| --- | --- |
| `pwc_extract` | HTTP-capture a URL into `.pwc/sources/<source_id>/`; returns `source_id` and ceiling. |
| `pwc_plan` | Deterministic section plan for a `source_id`; writes `plan.json`. |
| `pwc_section` | Raw HTML slice, text, headings, images and links for one planned section. |
| `pwc_assemble` | Write the shared Vite + React shell and copy the base template into `clone/`. |
| `pwc_build` | `npm install` when needed, then `npm run build`; returns `dist_dir` and output tails. |
| `pwc_fingerprints` | Scan a tree for source-framework traces; hard gate on any hit. |
| `pwc_weight` | Gzipped code weight vs. a KB budget, assets reported separately. |
| `pwc_score` | PNG SSIM, optionally per section, with `worst_section`. |

# Reasoning effort

Reasoning-effort guidance for AGH, converted from the upstream reasoning-effort
slider package (MIT). Two halves:

- **Host half** — the `reasoning_effort_guide` tool and the
  `reasoning.effort.guide` profile query service. Both run the same knowledge
  base and indentation-aware YAML generator: known wire maps for `glm-5.2` and
  `kimi/kimi-k3`, a commented template for unknown models, `replace` versus
  `insert` paste modes, and the Aliyun MaaS developer-role caveat. Nothing here
  writes configuration.
- **Browser half** — a profile page in the sidebar that reads that declaration
  for a typed provider/model, steps through the offered levels, draws the
  model-family runner as a horizontal 16-frame sprite sheet (720 ms idle cycle,
  420 ms while dragging) with a particle trail canvas, and copies the
  paste-ready block.

## Usage

1. Install and enable the package, then open **Reasoning effort** in the
   sidebar.
2. Enter the provider route and model id (defaults `custom` / `glm-5.2`),
   press **Read declaration**.
3. Choose a level on the slider with pointer, click or arrow keys and copy the
   YAML block. A cancelled pointer gesture is discarded and selects nothing.
4. Paste `replace` blocks over the whole model entry; paste `insert` blocks
   under the existing `- id:` line only.

The same diagnosis is available to the agent as the `reasoning_effort_guide`
tool and as the `reasoning-effort` skill.

## Notes

- The upstream slider read the composer model directory; AGH exposes no client
  model-directory API to plugin pages, so the page takes the provider/model
  explicitly. It keeps the level control, runner animation, themes and copy
  interaction.
- Levels are never invented: an unknown model gets the template block, and a
  deliberately disabled model (`reasoningEfforts: false`) gets no block.

## License

MIT — see `LICENSE`. Original copyright HanaAyane.

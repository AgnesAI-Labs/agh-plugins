# Mermaid diagrams

A mermaid code fence in the transcript is rendered in place as an SVG diagram by the
package's browser module. Nothing has to be configured, and nothing extra is downloaded
for a session that shows no diagrams.

## What renders

- Only mermaid content is touched. A fence labelled `mermaid` renders, and so does a fence
  whose label is a placeholder (localized `代码块` / `Code block` / `plain` / empty) when its
  source starts with a mermaid DSL head (`flowchart`, `graph`, `sequenceDiagram`, `classDiagram`,
  `erDiagram`, `gantt`, `pie`, `C4Context`, …). A fence carrying a real language label
  (`typescript`, `json`, …) is never claimed.
- A fence is rendered once it is finished (`data-state="done"` on its `code` element), so a
  reply that is still streaming keeps showing the source.
- Scans are serialised and each fence is claimed before the render is awaited, so one block
  never gets two diagrams. A fence whose source failed is not retried until that source
  actually changes.
- The source block is hidden, never deleted: the transcript's copy action still reads it.
- A rendered diagram carries `data-agh-plugin="diagrams"` and `data-agh-part="diagram"`.

## What stays a code block

- A missing runtime, a fence the parser rejects, a half-written fence, or markup that fails
  the second sanitizing pass (script-capable elements, `on*` handlers, `javascript:` URLs).
- Rendering uses mermaid's strict security level with `suppressErrorRendering` and
  `htmlLabels: false`: a failed parse never paints mermaid's own error diagram into the shell,
  and labels stay SVG text instead of `<foreignObject>` (which sanitising removes).
- Rendering never throws into the transcript: every failure leaves the original block.

## Runtime

The mermaid runtime ships inside this package's served client directory
(`client/assets/mermaid/`) and is imported from the same origin, so no CDN is contacted and
the runtime is never fetched twice. `diagram_runtime_inventory`
reports the bundled version, file count, total bytes and module list; pass
`verbose: true` for the complete list.

## Limitations

- The browser module reads the web client's markdown fence hooks (`pre > code` with
  `data-lang`/`language-*`). A client that renames those hooks makes diagrams stop
  rendering; the fences simply fall back to plain code blocks.
- Diagrams follow the shell's light/dark state. There is no per-diagram theme setting.
- Layouts such as ELK and diagrams whose module is absent from the bundle report a parse or
  import failure and fall back to the code block.

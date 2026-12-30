# Mermaid diagrams

A ```mermaid code fence in the transcript is rendered in place as an SVG diagram instead of
a code block.

## What it does

- **Renders where you read**: a profile-lifetime browser module watches the transcript for
  finished mermaid fences and replaces each one with its diagram.
- **Renders on demand**: the mermaid runtime ships inside this package's client directory
  (`client/assets/mermaid/`) and is imported from the same origin only when a page actually
  shows a mermaid block, so it stays inside the tree the host serves to the browser module.
- **Follows the shell theme**: a light/dark switch re-renders diagrams from their stored
  source, because mermaid paints colors into the SVG itself.
- **Never damages the document**: a missing runtime, a streaming fence, or a diagram the
  parser rejects all fall back to the untouched code block. The source block is hidden,
  never deleted, so the copy action still reads it.

## Config

None. The package registers one read-only inventory tool, one usage skill and one browser
module.

## Security model

Rendering runs mermaid with its strict security level plus `suppressErrorRendering` (a failed
parse never paints mermaid's own error diagram into the shell) and `htmlLabels: false` (labels
stay SVG text instead of `<foreignObject>`, which sanitising removes). Rendered SVG passes a
second sanitizing pass beyond that level:
script-capable elements, `on*` handlers and `javascript:` URLs are stripped, and markup that
still carries an executable token after cleaning is rejected — the block then stays a code
block. No CDN is contacted; the runtime is served from the installed package.

## Known limitations

- The browser module reads the web client's markdown fence hooks: a `pre > code` element
  whose `data-lang` (or `language-*` class) says `mermaid`, or whose label is a placeholder
  while the source starts with a mermaid DSL head, and whose `data-state` is absent or `done`
  (a streaming fence is left alone). If a future client renames those hooks, diagrams stop
  rendering and the fences simply stay code blocks.
- Diagrams follow the shell's light/dark state; mermaid theme variables are not exposed.
- A diagram whose module is absent from the bundled runtime reports a failure and falls
  back to the code block.

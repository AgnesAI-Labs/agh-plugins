# De-anthropocentric Research Engine v4

A 271-node research skill graph packaged for AGH. Each node is a self-contained
`SKILL.md` describing a research operation with an input contract, a procedure,
an output contract, quality gates, and a provenance map.

## What it covers

- Product entry points that orchestrate the tactics and SOPs below.
- Research tactics that select, sequence, and gate the SOPs they need.
- Standard operating procedures for evidence extraction, auditing, hypothesis
  generation, scenario analysis, ranking, and research planning.

## Install

```sh
agh plugins add <package.tgz>
agh skills list
```

On install the plugin registers every bundled `SKILL.md` through the AGH
`ctx.skills` surface, using the `name` and `description` from each file's
frontmatter and the full Markdown body as the skill instructions.

## License

Apache-2.0. See [LICENSE](LICENSE).

# agh-i18n · family Russian dictionaries for AGH

A dictionary pack for the AGH plugin family. It centrally carries the Russian
copy for the family plugin namespaces and serves it through AGH surfaces.

## What it does

- Carries one `ru` dictionary per family namespace (18 namespaces, 2689 keys).
- Resolves a key per key through the chain namespace -> `common` -> en -> key, so
  an uncovered family namespace or key shows English, never another language.
- Exposes the data as tools: `i18n_ru_translate` (lookup with the answering
  layer), `i18n_ru_namespaces` (inventory), `i18n_ru_parity` (source key list
  versus ru: missing, extra, placeholder mismatches) and `i18n_ru_audit`
  (non-empty strings, no CJK, no emoji, balanced placeholders).
- Bundles the `ru-dictionary-maintenance` skill with the contribution contract.

## Conversion notes

The upstream package was a pure browser bundle: an empty host half plus a client
half that registered one `ru` dictionary per family namespace into the web
client locale registry (`ctx.locale.register`). AGH has no web-client locale
registry surface, so this package keeps the dictionary data and the lookup and
maintenance rules, and serves them through `tools` and `skills`. Language
selection and shell copy remain a host concern here as well: this package adds
no language definition and overrides no shared namespace.

Namespace ids and family package names use the `agh-` prefix (`agents`, `market`,
`preset-center`, `session-archive`, `skill-explorer`, `ssh`, `usage` were
prefixed upstream), and the Russian copy addresses AGH instead of the upstream
product name.

## Covered namespaces

`agents`, `browser-view`, `liangshen`, `market`, `pet`,
`settings.pluginManager`, `preset-center`, `remote-bridge`, `session-id`,
`session-archive`, `skill-explorer`, `ssh`, `task-board`,
`task-board-github`, `task-board-ssh`, `task-board-team`, `usage`,
`web-ui-plugins`.

## Known limitations

- Shared shell namespaces are outside this pack; only family namespaces are
  carried.
- A namespace served by another owner keeps that owner's dictionary.
- Placeholder names are shared with the source copy and must be reused verbatim.

## License

Apache-2.0.

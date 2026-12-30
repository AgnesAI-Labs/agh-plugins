---
name: ru-dictionary-maintenance
description: Use when a family plugin key set changes and its Russian copy must be mirrored, or when Russian copy must be resolved for a family namespace. Covers the namespace inventory, the namespace -> common -> en -> key fallback, the parity gate and the placeholder rules.
---

# Russian dictionary maintenance

This package carries the Russian dictionaries of the AGH family plugin
namespaces. It owns copy only: no language definition, no shared shell namespace
and no settings of its own.

## Namespaces carried

`agents`, `browser-view`, `liangshen`, `market`, `pet`,
`settings.pluginManager`, `preset-center`, `remote-bridge`, `session-id`,
`session-archive`, `skill-explorer`, `ssh`, `task-board`,
`task-board-github`, `task-board-ssh`, `task-board-team`, `usage`,
`web-ui-plugins`, `win-bash`.

Use `i18n_ru_namespaces` for the live inventory with key counts.

## Lookup order

A key resolves per key, not per namespace: the owning namespace dictionary is
consulted first, then the shared `common` layer, then the English layer, and
finally the key itself is returned unchanged. A family namespace or key that
this pack does not cover therefore shows English, never another language.
`i18n_ru_translate` reports which layer answered, so a missing translation is
visible instead of silently replaced.

## Maintenance contract

1. When a source package adds or changes a source-language key, mirror the same
   key in the matching namespace of this pack.
2. Run `i18n_ru_parity` with the source package key list. Missing keys and extra
   keys must both be zero before the change is accepted. Pass the source entries
   as `key=value` strings in `entries` to compare `{placeholder}` names as well;
   without them only presence is checked.
3. Placeholder names (`{count}`, `{time}`, `{alias}`, ...) are shared with the
   source copy and must be reused verbatim. Never rename or translate a
   placeholder name; report grammar oddities around a placeholder instead of
   editing it.
4. `i18n_ru_audit` must stay clean: every value is a non-empty string, carries no
   CJK or fullwidth punctuation, no emoji, and has balanced braces.
5. A namespace is added by importing one dictionary entry into
   `dictionaries/ru.json` and one line in the inventory above; a removed
   namespace is deleted from both.

## Ownership

One owner per namespace. If another pack already serves a namespace, that owner
keeps it and this pack leaves the namespace untouched rather than overwriting its
copy. Namespaces are independent, so one conflicting namespace never blocks the
others.

## Wording

Copy addresses AGH, and identifiers use the `agh-` prefix (`agh-agents`,
`agh-ssh`, `$AGH_HOME`). Keep that wording when mirroring a new key; do not
reintroduce the upstream product name.

# OpenPets Plugin Authoring (`@open-pets/cli` 5.0.0)

The author-time half of the OpenPets CLI, running inside Agnes Harness.

Upstream `@open-pets/cli` is the developer command line for OpenPets v5. Most of its
commands talk to the running desktop app over IPC or rewrite editor configuration
(`configure`, `status`, `say`, `react`, `pet …`, `plugin install`, `provider`, `settings`,
`mcp`, `hook`). Those need the OpenPets desktop app, its daemon, and the `claude` /
`openclaw` executables, so they are not ported. Three flows are plain local filesystem
work and are ported unchanged in behaviour:

| Surface | Upstream source | Tool |
| --- | --- | --- |
| `openpets plugin validate <dir>` | `src/plugin-validate.ts` | `openpets_plugin_validate` |
| `openpets plugin new <name> --template <t>` | `src/plugin-templates.ts`, `scaffoldPlugin()` in `src/index.ts` | `openpets_plugin_scaffold` |
| `openpets plugin pack <dir>` | `src/plugin-pack.ts` (`packPluginFolder`, `collectAllowedPluginFiles`, `buildDeterministicZip`) | `openpets_plugin_pack` |

A bundled skill, `openpets-plugin-author`, carries the manifest rules so the model can
repair a folder by issue path.

## Tools

### `openpets_plugin_validate`

Read-only. Takes `dir` and optional `profile` (`local` or `marketplace`), returns
`{ dir, profile, ok, issues[], summary }`. It checks manifestVersion 3 fields, the
reverse-DNS id, canonical semver, SDK protocol 4, `minOpenPetsVersion`, the entry file
(safe relative path, no runtime imports), the v3 permission list, `network.hosts`
against the permissions, OAuth scopes, config field types and sprite-grid previews,
declared assets with extension and size caps plus decoded WebP sprite dimensions,
HTML panels, and `$t:` keys against `locales/en.json`.

### `openpets_plugin_scaffold`

Writes a new plugin folder from the upstream SDK4 templates (`blank`, `reminder`,
`ambient`, `ai-chat`, `tamagotchi`, `calendar`): `openpets.plugin.json`, `index.js`,
`test.js`, `package.json`, `README.md`, and `locales/en.json` when the template
localizes. It refuses to overwrite an existing plugin and validates the generated
manifest before returning the file list.

### `openpets_plugin_pack`

Validates the folder with the `marketplace` profile, then writes the deterministic
marketplace ZIP: only the manifest, the entry, declared assets and panels, `locales/*.json`
and the root LICENSE are included (no `test.js`, README, `node_modules` or dotfiles), with
a fixed DOS timestamp so identical inputs hash identically. It reports the output path,
SHA-256, byte size, id, version and packed file list. The upstream publish step needs an
OpenPets Studio token and is not included.

## Install

```bash
agh plugins install ./openpets-plugin-author
```

Requires Node 18+; the package has no runtime dependencies.

## Not ported

`install`, `configure` (Claude / OpenCode / Cursor / Zed / Devin / OpenClaw), `doctor`,
`status`, `pets`, `react`, `say`, `mcp`, `hook`, `plugin dev|reload|unload|logs|publish|
login|whoami|logout`, `settings`, `provider` — all of them drive the desktop app or
require a Studio account.

## License

MIT, as in upstream OpenPets. The ported validator and templates keep upstream
behaviour; the OpenPets desktop app remains the source of truth at install time.

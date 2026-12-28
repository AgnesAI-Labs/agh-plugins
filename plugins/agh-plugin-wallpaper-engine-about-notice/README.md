# Wallpaper Engine: About & Update Notice (AGH plugin)

Host half of the Wallpaper Engine desktop shell's About tab, converted to AGH
native surfaces. Upstream source: <https://github.com/elysia395/dsh-wallpaper-engine>
(the `packages/about-notice` sub-package), MIT, version 1.5.6.

## What the upstream package did

It was not a tool set: it registered two HTTP routes on a host web server and was
loaded from the shell's bundle manifest.

| Upstream route | Behaviour |
| --- | --- |
| `GET <base>/star-count` | Read-only, unauthenticated GitHub API call for the star count, 10 minute memory TTL, atomic on-disk cache, concurrent reads merged, 8 s timeout, failure answered with the last known value (`stale: true`) instead of an error |
| `GET/HEAD <base>/about-qr/<name>` | Serves three whitelisted static images (`qq-group.png`, `douyin-group.png`, `update-notice.jpg`); every other name is 404; no path concatenation from the URL |

## What this plugin does

AGH has no HTTP route surface, so the behaviour is exposed where an AGH agent can
actually reach it, keeping the original invariants:

| AGH surface | Item | Maps to |
| --- | --- | --- |
| tool | `wallpaper_engine_about` | the star-count route plus an inventory of the About images |
| tool | `wallpaper_engine_about_asset` | one whitelisted image: metadata, optionally base64 bytes |
| skill | `wallpaper-engine-about-notice` | when to use them, freshness and missing-image rules |

Deliberately not carried over:

- **no HTTP listener**: AGH renders no About panel, and a plugin-owned server
  would be a new attack surface with no consumer;
- **no one-click star**: starring needs user credentials; the plugin stores no
  token and sends no write request;
- **no ETag / Range / 304 handling**: those are HTTP transport details for the
  three static files; the tool returns size and modification time so a caller can
  tell when an image changed;
- **no bundle patch file**: AGH loads plugins from the manifest, so the upstream
  renderer patch has no role here.

## Configuration

All keys are optional; the second `apply(ctx, config)` argument is used when the
host or profile supplies a config object, and environment variables work as a
fallback.

| Config key | Environment variable | Default |
| --- | --- | --- |
| `aboutDir` | `WALLPAPER_ENGINE_ABOUT_DIR` | `<package>/assets/about` |
| `cacheDir` | `WALLPAPER_ENGINE_CACHE_DIR` | `<AGH_HOME>/cache/wallpaper-engine-about-notice`, else the OS temp directory |
| `repo` (`"owner/name"`) | `WALLPAPER_ENGINE_REPO` | the `repository` field of this package's `package.json` |
| `ttlMs` | - | `600000` (10 minutes) |
| `timeoutMs` | - | `8000` |

`aboutDir` is the directory that holds the three images
(`assets/about/` in this package, which carries a short placement note). The
upstream package never shipped the images either: the desktop shell placed them
next to the host runtime. Point `aboutDir` at the directory that holds them.
Until then the inventory reports each image as `present: false` and the asset
tool answers `NOT_FOUND` - it never substitutes a placeholder.

`locale/en.json` and `locale/zh.json` are the upstream About-tab titles and
descriptions, kept verbatim as provenance; the same strings are registered in
the manifest as `zh-CN` locale metadata.

## Data contract

`wallpaper_engine_about` returns, as JSON text:

```json
{
  "ok": true,
  "plugin": { "name": "...", "version": "1.5.6", "aboutDir": "/abs/path", "aboutDirSource": "config|env|package" },
  "repository": "owner/name",
  "stars": { "ok": true, "count": 123, "fetchedAt": 1700000000000, "stale": false, "source": "network|memory|disk|cache" },
  "assets": {
    "dir": "/abs/path",
    "entries": [{ "name": "qq-group.png", "path": "/abs/path/qq-group.png", "mimeType": "image/png", "present": true, "bytes": 1234, "modifiedAt": "2026-01-01T00:00:00.000Z" }],
    "present": ["qq-group.png"],
    "missing": ["douyin-group.png", "update-notice.jpg"]
  }
}
```

`stars.ok: false` carries `error: "no-repository"` when no GitHub repository can
be derived, otherwise the network error text. A failed read never fails the tool:
the About payload is still usable.

`wallpaper_engine_about_asset` returns `{ ok, name, path, mimeType, bytes, modifiedAt, aboutDir, inline? }`
and errors with `NOT_WHITELISTED`, `ESCAPES_DIRECTORY`, `NOT_FOUND`,
`TOO_LARGE` (inline output above 4 MiB) or `ASSET_READ_FAILED`.

## Safety notes

- Read-only tools only; `isDestructive` is `false` on both, and neither tool opens
  a world-writable surface.
- The only outbound request is `GET https://api.github.com/repos/<owner>/<name>`
  with the plugin's own user agent. No credentials, no redirects to other hosts,
  no writes.
- The only file written is `star-count.json` (and its `.tmp` sibling) inside the
  cache directory, atomically.
- Image names are matched against a fixed three-entry table before any path is
  built, and containment is re-checked with `path.relative()` (separator
  agnostic), mirroring the upstream guard.
- Inline base64 is capped at 4 MiB so a tool result cannot balloon.

## License

MIT, see `LICENSE` (copyright elysia395, 2026).

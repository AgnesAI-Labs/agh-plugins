# Wallpaper Engine: About & Update Notice

Use this skill when the user asks about the Wallpaper Engine About tab: the
repository star count, the two contact QR codes, or the update-notice image.

## What the feature is

The desktop shell's About tab is two pieces of data:

- a star count for the repository the shell was installed from, fetched with one
  read-only, unauthenticated GitHub API call;
- two contact QR images (`qq-group.png`, `douyin-group.png`) and the
  update-notice image (`update-notice.jpg`) shipped as static files.

## Tools

`wallpaper_engine_about`

- Returns the About payload: `stars`, `repository`, and the image inventory
  (`assets.entries[]` with `present`, `bytes`, `modifiedAt`, `path`).
- `stars.ok: true, stale: false` - fresh value, network or cache within the TTL.
- `stars.ok: true, stale: true` - last known value; the network read failed and
  `stars.error` says why. Show the number and say it is the last known one.
- `stars.ok: false` - no value at all (`error: "no-repository"` when the package
  manifest has no GitHub repository, otherwise the network error).
- `refresh: true` forces a new read; `repository: "owner/name"` reads another
  repository (for example to compare projects).

`wallpaper_engine_about_asset`

- `name` must be exactly one of the three names above; anything else is refused
  with `NOT_WHITELISTED` before any path is built.
- Returns the absolute `path`, `mimeType`, `bytes` and `modifiedAt`; with
  `inline: true` it also returns the bytes as base64 (refused above 4 MiB).
- A whitelisted name that is not installed returns `NOT_FOUND`, never a stand-in
  image.

## Rules

1. Report freshness. A `stale: true` count is the previous value, not the
   current one; say so instead of presenting it as live.
2. Report missing images as missing. Never generate, substitute or describe a QR
   code that is not in the inventory: a wrong contact code is worse than none.
3. Only the three whitelisted names exist. Do not probe other filenames, other
   directories or parent paths for this feature; the plugin refuses them by
   design and there is nothing to discover.
4. Starring the repository is a user action in a browser. This plugin is
   read-only, sends no credentials and stores no token; do not promise a
   one-click star.
5. The star count is cached for 10 minutes in memory and mirrored to an atomic
   cache file. Consecutive calls inside that window are answered from the cache;
   do not loop on `refresh: true` (unauthenticated GitHub access is limited to
   60 requests per hour per IP and the quota is shared by the whole machine).

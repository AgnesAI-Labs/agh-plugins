---
name: better-sidebar-workbench
description: Use the read-only sidebar workbench tools to explore the session workspace, preview files, search text, read git state and inspect raster images.
---

# Better sidebar workbench

These tools read the session workspace the same way the sidebar panes did. They never write,
delete, checkout, fetch or execute project code. All paths are relative to the workspace root
and cannot escape it; pass `root` only when the workspace itself must be overridden.

## Pick a tool

| Question | Tool |
| --- | --- |
| What is in this folder? | `sidebar_files` |
| What does this file say? | `sidebar_read` |
| Where is this string used? | `sidebar_search` |
| What branch is checked out and what changed? | `sidebar_git_status` |
| Which commits exist, and which are merges? | `sidebar_git_log` |
| How large is this raster image? | `sidebar_image_info` |

## `sidebar_files`

Arguments: `path` (default root), `depth` 1-5 (default 2), `maxEntries` 1-2000 (default 500),
`exclude` (names, `dir/name`, or globs such as `*.map`).

Noise directories are always hidden: `.git`, `node_modules`, `dist`, `build`, `out`, `coverage`,
`target`, `.next`, `.venv`, `__pycache__` and similar. Directories are listed first, then files
by name. A capped listing says so; lower `depth` or raise `maxEntries` instead of asking again
for the same level.

## `sidebar_read`

Arguments: `path` (required), `startLine` (default 1), `maxLines` 1-2000 (default 200),
`maxBytes` up to 262144.

Text is shown with line numbers. Only the requested window is rendered. A binary file returns
its size and detected image format instead of garbage. A directory is refused with a hint to use
`sidebar_files`.

## `sidebar_search`

Arguments: `query` (required literal text), `path` (scope directory), `maxResults` 1-200 (default
100), `caseSensitive` (default false), `extensions` (for example `["ts", ".md"]`).

Matching is literal, not a regular expression. Traversal starts at `path` (the root by default),
so a scoped request only returns matches under that directory, with result paths shown relative
to the workspace root. Files larger than 1 MB and binary files are skipped, and the walk stops in
noise directories.

Two bounds are disclosed rather than hidden: the walk descends at most 12 levels and visits at
most 20000 entries. The header always states the depth bound, adds a `+` to the match count when
a bound or `maxResults` cut the result, and a closing notice names the 20000-entry cap when the
walk stopped early. Narrow `path` or `extensions` before raising `maxResults`.

## `sidebar_git_status`

Arguments: `path` (repository or subdirectory, default root).

Reads `git status --porcelain=v2 --branch --untracked-files=all` without modifying the index. The
answer starts with the branch name and object id, ahead/behind counts, then totals for staged,
unstaged, untracked and conflicted paths, then up to 300 changed paths with their two-letter
status. A non-repository or missing git binary is a readable tool error, not a crash.

## `sidebar_git_log`

Arguments: `path`, `limit` 1-100 (default 20), `all` (default false).

Each row carries the short hash, decorated refs, subject, author, date and, for merge commits,
the parent count. `all: true` covers every ref, like the graph's multi-lane view. There is no
fetch, checkout or lane layout: parent hashes are the topology data, and a UI can draw lanes
from them.

## `sidebar_image_info`

Arguments: `path` (required).

Supports PNG, JPEG, GIF, WebP, BMP and ICO. Dimensions come from the file header, so the image is
never decoded. Large images are safe to inspect. SVG deliberately stays with the host preview,
and any other extension is refused.

## Reporting

Quote the tool's own numbers (entry counts, branch, ahead/behind, commit hashes, dimensions).
If a tool returns `isError`, relay its text rather than guessing the answer. When a path is
missing, ask the user for the correct location instead of searching outside the workspace.

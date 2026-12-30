# Better sidebar workbench (AGH)

Read-only workbench tools converted from the `better-sidebar` package. The upstream plugin was a
browser workbench whose host half served the panes: a file tree with git colours, editable and
read-only previews, source control, a read-only commit graph, text/image viewers and a task
topology. AGH has no equivalent browser client runtime, so this package keeps the portable
host-side half and exposes it to the agent as six tools and one skill.

| Tool | What it answers |
| --- | --- |
| `sidebar_files` | Indented directory tree with sizes, default noise excludes and glob excludes. |
| `sidebar_read` | Numbered text preview with a line window, byte cap and binary/image detection. |
| `sidebar_search` | Literal, bounded workspace search that reports files read and skipped. |
| `sidebar_git_status` | Branch, object id, ahead/behind and `git status --porcelain=v2` changes. |
| `sidebar_git_log` | Commit rows with short hash, refs, author, date and merge parent count. |
| `sidebar_image_info` | Header-only dimensions for PNG, JPEG, GIF, WebP, BMP and ICO. |

Every tool is read-only, local, concurrency safe and non-destructive. Paths must stay inside the
workspace root (the session working directory by default); nothing is written, checked out,
fetched or executed. Missing paths, non-repositories, missing git and unsupported image formats
return readable error text.

## Install

```sh
agh plugins add ./agh-better-sidebar-0.37.0.tgz --yes
```

The `better-sidebar-workbench` skill explains how to pick a tool and how to report its numbers.

## Scope

The upstream browser UI (React panes, CodeMirror editor, xterm terminals, drag-and-drop upload
and the per-session layout) belongs to a client that AGH does not host. Editing, uploading and
terminal sessions are deliberately absent here: this package only answers read questions about
the workspace.

# 100x Engineer Skill

One sentence in, finished product out. This bundle makes the 14 modes of the
100x Engineer Skill model-invocable in Agnes Harness.

A mode is a Skill, and you pick it by name. The main one sizes the job and does
no more than it needs: a fix, a feature or an app.

| Skill | What it is for |
|---|---|
| `100x` | A fix, a feature or an app, sized before anything is built |
| `100x-cook` | List what a product needs, build it, try a fresh copy |
| `100x-mockup` | A first look in about 15 minutes, review skipped by design |
| `100x-wrapup` | A deadline is close: the main path works, the rest is hidden |
| `100x-overnight` | You are leaving: one idea or several, for a set time |
| `100x-grind` | Review, fix and review again until a judge says ready |
| `100x-judge` | Judge what is already built, and build nothing new |
| `100x-solo` | The whole run in one chat, no subagents, no second model |
| `100x-report` | What finished, best first, and builds nothing |
| `100x-status` | Where a run is, in six lines or fewer |
| `100x-continue` | Pick up a run that stopped |
| `100x-setup` | Choose which model does which job |
| `100x-adhd` | A short back and forth that turns an idea into a plan |
| `100x-bakeoff` | Test 100x itself, blind, and build no prototype |

## What the package registers

`index.mjs` reads each `skills/<name>/SKILL.md` and registers it through
`ctx.skills.register({ name, description, body })`. Every skill body is
prefixed with a short Agnes Harness adapter that maps the generic "your app's
subagent tool" wording onto `subagent_spawn` and `subagent_collect`, and maps
model discovery onto `list_subagent_models`. The checked-in `SKILL.md` files
stay unchanged, so the same instructions still load in other apps.

## Requirement: the 100x command line tool

These Skills drive a project through the `100x` command line tool. That tool is
not bundled and is never installed by this plugin: the owner installs it from
the pinned 100x release and keeps it on `PATH` (or at `~/.100x/bin/100x`). When
`100x version` is not available, a skill asks the owner to install it and stops
before writing project files. The shared stage guides are printed by
`100x ref <name>`, which reads them from that same install.

## What it touches

These Skills run the project's own commands with the owner's permissions. A run
keeps its work in `.100x/` and its check ledger in `verify/` inside the project
being worked on. The package itself writes no files outside the project.

## License

MIT. Upstream project: DeadInternetStudios/100x-engineer-skill.

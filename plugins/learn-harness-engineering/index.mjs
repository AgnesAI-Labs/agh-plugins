// Agnes community plugin: harness engineering for coding agents.
//
// Registers the bundled `harness-creator` skill: the five-subsystem method
// (instructions, state, verification, scope, lifecycle), the scaffold and
// audit workflows, and optional references loaded only when a specific
// problem calls for them.

import { readFileSync } from 'node:fs'

const SKILL_PATH = new URL('./skills/harness-creator/SKILL.md', import.meta.url)

const SKILL_DESCRIPTION =
  'Build, audit, and improve harnesses that make coding agents reliable: AGENTS.md/CLAUDE.md instructions, feature/state tracking, verification gates, scope boundaries, session handoff, memory persistence, context budgets, tool-permission safety, and multi-agent coordination.'

export const main = {
  inject: ['skills'],
  apply(ctx) {
    const body = readFileSync(SKILL_PATH, 'utf8')
    ctx.skills.register({
      name: 'harness-creator',
      description: SKILL_DESCRIPTION,
      body,
    })
  },
}

import { readFileSync } from 'node:fs'

export const main = {
  inject: ['skills'],
  apply(ctx) {
    ctx.skills.register({
      name: 'skill-mcp-panel',
      description:
        'Use when a task asks to inspect or add workspace Skills, or to connect, verify or remove MCP servers through the host approval flow instead of hand-edited configuration.',
      body: readFileSync(new URL('./skills/skill-mcp-panel/SKILL.md', import.meta.url), 'utf8'),
    })
  },
}

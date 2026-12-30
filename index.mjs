// Entry point: registers the squad tools and the bundled formation playbook skill.
import { readFileSync } from 'node:fs'
import { registerTools } from './core.mjs'
import { squadTools } from './tools-squads.mjs'
import { formationTools } from './formation-tools.mjs'

const SKILL_NAME = 'squad-formation-playbook'

const SKILL_DESCRIPTION = 'Plan and run a squad formation: pick relay, pincer, race or cover, answer the briefing gate, claim a slot, and report what ran, what it showed and what stayed unverified.'

function readSkillBody() {
  try {
    return readFileSync(new URL('./SKILL.md', import.meta.url), 'utf8')
  } catch (error) {
    throw new Error('the bundled formation playbook could not be read: ' + String(error?.code || 'unknown error'))
  }
}

export const main = {
  inject: ['tools', 'skills', 'self'],
  apply(ctx) {
    registerTools(ctx, [...squadTools, ...formationTools])
    const body = readSkillBody()
    if (body.trim() !== '') ctx.skills.register({ name: SKILL_NAME, description: SKILL_DESCRIPTION, body })
  },
}

export { squadTools, formationTools }

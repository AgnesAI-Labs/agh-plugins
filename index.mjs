/**
 * The plugin mounts the card board tools, a durable board projection and the
 * bundled skill. Nothing here contacts a host at load time: every remote call
 * happens inside a tool call, so a missing ssh client or an unreachable host
 * becomes readable text at runtime.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeSettings, stateRootFrom } from './src/settings.mjs'
import { setStateRoot } from './src/store.mjs'
import { registerTools } from './src/tools.mjs'
import { createBoardProjection, PROJECTION_NAME } from './src/projection.mjs'
import { setProjectionState } from './src/runtime.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

export const PACKAGE_NAME = '@linxin666/agh-client-ui-task-board-ssh'

export const SKILL_NAME = 'task-board-ssh'

export { PROJECTION_NAME }

function skillBody() {
  return readFileSync(path.join(here, 'SKILL.md'), 'utf8')
}

export const main = {
  inject: ['tools', 'skills', 'projections'],
  apply(ctx, config) {
    const settings = normalizeSettings(config)
    setStateRoot(stateRootFrom(settings))
    if (settings.enabled === false) return

    registerTools(ctx, settings)

    // The board projection replaces the source's card-badge half; it is optional
    // so the tools still mount on a host that does not serve projections.
    if (ctx.projections === undefined || typeof ctx.projections.register !== 'function') {
      setProjectionState('unavailable: the projections surface is not mounted')
    } else {
      ctx.projections.register(createBoardProjection())
      setProjectionState('registered as ' + PROJECTION_NAME)
    }

    ctx.skills.register({
      name: SKILL_NAME,
      description: 'Run a task board card on a host alias over ssh, then read its status, log and follow-up back without keeping a local session.',
      body: skillBody(),
    })
  },
}

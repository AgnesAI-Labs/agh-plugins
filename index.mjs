import { registerTools } from './src/tools.mjs'

/**
 * Claude Code delegation plugin.
 *
 * The upstream package registered a Claude Code adapter into a host
 * agent-harness service. AGH has no such service, so the adapter's two real
 * behaviours — building the headless command line and reading the JSON result
 * envelope — are exposed as tools that work on their own.
 */
export const main = {
  name: 'agh-agents-claude-code',
  inject: ['tools'],
  apply(ctx) {
    registerTools(ctx)
  },
}

export default main

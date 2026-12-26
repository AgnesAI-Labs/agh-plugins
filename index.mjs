import { readFileSync } from 'node:fs'
import { adapterSpec } from './src/adapter.mjs'
import { registerTools } from './src/tools.mjs'

// The host resolves this bare specifier for installed plugins. It is imported
// dynamically so the module graph also loads under a plain `node` import (the
// factory's tool probe), where the SDK is not on the resolution path: there the
// pool tools are still registered and the provider registration is skipped.
let sdk = null
try {
  sdk = await import('@agnes/plugin-runtime')
} catch {
  sdk = null
}

const SKILL_PATH = new URL('./skills/xdpool-pool-guide/SKILL.md', import.meta.url)

const FALLBACK_BODY =
  '# XD Pool\n\n本机 WorkBuddy 桌面 App 里登录过的账号合成一个池：`xdpool_status` 看池健康与切换顺序，' +
  '`xdpool_accounts` 看账号，`xdpool_settings` 改分配方式与冷却，`xdpool_doctor` 诊断发现，`xdpool_checkin_status` 查签到。'

function skillBody() {
  try {
    const body = readFileSync(SKILL_PATH, 'utf8')
    return body.trim() === '' ? FALLBACK_BODY : body
  } catch {
    return FALLBACK_BODY
  }
}

export const main = {
  inject: ['tools', 'skills', 'providers'],
  apply(ctx) {
    registerTools(ctx)
    ctx.skills.register({
      name: 'xdpool-pool-guide',
      description:
        '本机 WorkBuddy 多账号额度池的操作手册：发现账号、看池健康、清冷却、改分配方式、签到与积分，以及哪些现象不是故障。',
      body: skillBody(),
    })
    // The pool itself is the provider: registered here so the accounts power
    // the model picker, not only the management tools. The SDK is the host's own
    // external; when it resolves, registration is unconditional (a missing
    // providers port is a host contract violation and is allowed to surface).
    if (sdk !== null) {
      ctx.providers.register(sdk.modelAdapterKind, sdk.defineModelAdapter(adapterSpec))
    } else {
      ctx.logger?.warn?.('[xdpool] @agnes/plugin-runtime unavailable: pool tools are registered, model provider is not')
    }
  },
}

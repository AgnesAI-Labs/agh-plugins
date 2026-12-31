import { createElement } from 'react'

/** Bounded preview text for a WorkBuddy tool call; never reads private state. */
export function resultText(block) {
  const raw = block?.resultPreview ?? block?.summary ?? '等待 WorkBuddy 工具结果'
  const text = String(raw)
  return text.length > 4000 ? `${text.slice(0, 4000)}\n…（已截断）` : text
}

import { summarize } from './summarize.js'

/** Tool name for the heading, when the host exposes it. */
export function toolName(owner, block) {
  return block?.name ?? owner?.tool?.name ?? owner?.call?.name ?? 'WorkBuddy'
}

export function apply(ctx, config = {}) {
  const remove = ctx.slots.inject('tool.call.toolview', () =>
    ctx.slots.register(
      { name: 'tool.call.toolview', key: 'workbuddy_tool_result', id: 'workbuddy-result' },
      function WorkBuddyResultPanel({ owner }) {
        const block = owner?.block
        return createElement(
          'section',
          {
            'aria-label': config?.publicConfig?.label ?? 'WorkBuddy',
            'data-agh-market-preview': 'sample',
            style: { display: 'flex', flexDirection: 'column', gap: 6 },
          },
          createElement('strong', null, toolName(owner, block)),
          createElement('p', { role: 'status', style: { margin: 0 } }, block?.status ?? '完成'),
          ...(() => {
            const rows = summarize(resultText(block))
            if (rows.length === 0) {
              return [createElement('pre', { key: 'raw', style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0 } }, resultText(block))]
            }
            return [createElement('dl', { key: 'rows', style: { display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '4px 12px', margin: 0 } },
              ...rows.flatMap(([label, value]) => [createElement('dt', { key: `${label}-t` }, label), createElement('dd', { key: `${label}-d`, style: { margin: 0 } }, value)]))]
          })(),
        )
      },
    ),
  )

  const removeSettings = ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      { name: 'settings.section', key: 'workbuddy_settings', id: 'workbuddy-settings' },
      function WorkBuddySettingsPanel() {
        return createElement(
          'section',
          { 'aria-label': 'WorkBuddy 设置说明' },
          createElement('h3', { style: { margin: '0 0 6px' } }, (config && config.publicConfig && config.publicConfig.settingsTitle) || 'WorkBuddy'),
          createElement('p', { style: { margin: 0 } }, (config && config.publicConfig && config.publicConfig.settingsBody) || '凭据来自环境变量或插件 token 文件；也可用 workbuddy_login 完成浏览器登录。'),
          createElement('p', { style: { margin: '6px 0 0' } }, '用 workbuddy_status 查看状态，用 workbuddy_credits 查看实测余额。'),
        )
      },
    ),
  )

  const removeComposer = ctx.slots.inject('conversation.composer.dock', () =>
    ctx.slots.register(
      { name: 'conversation.composer.dock', key: 'workbuddy_composer', id: 'workbuddy-composer' },
      function WorkBuddyComposerHint() {
        return createElement(
          'span',
          { style: { fontSize: '12px', opacity: 0.72 } },
          (config && config.publicConfig && config.publicConfig.hint) || 'WorkBuddy',
        )
      },
    ),
  )

  const removeWorkBuddySettingsIcon = ctx.slots.inject('settings.section.icon', () =>
    ctx.slots.register(
      { name: 'settings.section.icon', key: 'workbuddy_settings_icon', id: 'WorkBuddySettingsIcon' },
      function () { return createElement('span', { style: { fontSize: '12px', opacity: 0.72 } }, (config.publicConfig && config.publicConfig.icon) || 'WB') },
    ),
  )








  ctx.effect(() => () => { remove(); removeSettings(); removeComposer(); removeWorkBuddySettingsIcon(); removeWorkBuddySettingsIcon() })
}

import { createElement } from 'react'

// Browser half of the remote bridge: one row in the tool view that renders the
// page ui_present announced. The markup is the caller's own document, so it is
// framed with sandbox="allow-scripts" and never injected into the host DOM.

export const CARD_HEIGHT_MIN = 120
export const CARD_HEIGHT_MAX = 4096

export function clampHeight(height) {
  if (!Number.isFinite(height)) return 360
  return Math.min(CARD_HEIGHT_MAX, Math.max(CARD_HEIGHT_MIN, Math.round(height)))
}

export function cardOf(block) {
  const ui = block?.details?.ui ?? block?.ui ?? {}
  return {
    label: ui.title ?? 'ui_present',
    state: ui.state ?? 'open',
    key: ui.key ?? null,
    callId: ui.callId ?? null,
    sessionId: ui.sessionId ?? null,
    html: typeof ui.html === 'string' ? ui.html : '',
    height: clampHeight(ui.height),
    delivered: typeof ui.delivered === 'number' ? ui.delivered : 0,
  }
}

export function apply(ctx, config) {
  const remove = ctx.slots.inject('tool.call.toolview', () =>
    ctx.slots.register(
      { name: 'tool.call.toolview', key: 'ui_present', id: 'ui-present-card' },
      function UiPresentRow({ owner }) {
        const card = cardOf(owner?.block)
        const frame = card.html === ''
          ? createElement('p', { role: 'status' }, `card ${card.state}; no page attached`)
          : createElement('iframe', {
              title: card.label,
              srcDoc: card.html,
              sandbox: 'allow-scripts',
              referrerPolicy: 'no-referrer',
              style: { width: '100%', height: `${card.height}px`, border: '0' },
            })
        return createElement(
          'section',
          { 'aria-label': config?.publicConfig?.label ?? 'ui_present card' },
          createElement('strong', null, card.label),
          createElement('p', { role: 'status' }, `card ${card.state}, delivered to ${card.delivered} paired client(s)`),
          card.key === null ? null : createElement('code', null, card.key),
          frame,
        )
      },
    ),
  )
  const removeSettings = ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      { name: 'settings.section', key: 'remote_bridge_pairing', id: 'pairing' },
      function PairingSection() {
        return createElement(
          'section',
          { 'aria-label': 'Remote bridge pairing' },
          createElement('strong', null, 'Remote bridge pairing'),
          createElement(
            'p',
            { role: 'status' },
            'Mint a one-shot pairing ticket with the remote_bridge_pair_start tool, or read GET /remote-bridge/pair/token from this machine. The ticket lives 30 seconds and is single use.',
          ),
          createElement('code', null, '/ios/v1'),
          createElement('p', { role: 'note' }, 'Dial the listener with the ticket as ?token=; a paired client then receives ui.request cards.'),
        )
      },
    ),
  )
  ctx.effect(() => {
    remove()
    removeSettings()
  })
}

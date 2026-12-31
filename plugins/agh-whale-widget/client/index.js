// 小鲸鱼挂件客户端组件（AGH 客户端模块）。
//
// AGH 调用本模块导出的 apply(ctx, config) 装配它：注册 homeEntries 页面与声明式插槽
// conversation.chat.turnTail，数据来自声明的 profile 服务 `whale.state`。
// React 走模块导入（宿主把 react 作为模块提供），不再依赖全局 React。
// 样式只有一份：client/index.css（descriptor 里声明），本模块不注入内联样式。

import { createElement as h, useCallback, useEffect, useState } from 'react'

const NS = 'whale-widget'
const SERVICE = 'whale.state'
const SLOT = 'conversation.chat.turnTail'
const asset = (name) => new URL(`../assets/${name}`, import.meta.url).href

const THEMES = {
  classic: { whale: asset('whale-classic.png'), bubble: asset('whale-classic-bubble.png'), sound: asset('entry-deep.wav') },
  winter: { whale: asset('whale-winter.png'), bubble: asset('whale-winter-bubble.png'), sound: asset('entry-snow.wav') },
}
const ALERT_ART = { low: asset('whale-winter-bubble.png'), budget: asset('whale-classic-bubble.png') }

const DICT = {
  'zh-CN': {
    nav: '小鲸鱼余额挂件',
    balance: '账户余额',
    today: '今日已观测消费',
    reminders: '提醒',
    refresh: '刷新',
    pending: '正在读取账本…',
    empty: '账本还没有观测记录：等待挂件在宿主里取到第一次余额。',
    error: '上次取数失败',
    sample: '示例数据（虚构值）',
  },
  en: {
    nav: 'Whale balance widget',
    balance: 'Balance',
    today: 'Observed spend today',
    reminders: 'Reminders',
    refresh: 'Refresh',
    pending: 'Reading the ledger…',
    empty: 'No observation yet: waiting for the first balance reading inside the host.',
    error: 'Last reading failed',
    sample: 'Sample data (fictional)',
  },
}

const SAMPLE = {
  ok: true,
  balance: { amount: 128.4, currency: 'CNY' },
  today: { amount: 1.86, currency: 'CNY', partial: true, reason: '从 09:12 才开始观测' },
  alert: { below: 5, budget: 10, low: true },
  reminders: ['余额低于 5 CNY'],
  lastError: null,
}

const money = (v, currency) => {
  const n = Number(v)
  return Number.isFinite(n) ? `${n.toFixed(2)} ${currency || ''}`.trim() : '—'
}

/** 客户端入口：AGH 调用 apply(ctx, config) 装配本模块，返回卸载函数。 */
export function apply(ctx, config = {}) {
  const settings = { ...((config && config.publicConfig && config.publicConfig.settings) || {}), ...((config && config.settings) || {}) }
  const disposers = []
  const keep = (fn) => {
    if (typeof fn === 'function') disposers.push(fn)
  }

  let locale = 'zh-CN'
  if (ctx.locale && typeof ctx.locale.register === 'function') {
    keep(ctx.locale.register(NS, DICT))
    try {
      locale = ctx.locale.locale || locale
    } catch {
      /* 用默认词典 */
    }
  }
  const t = (key) => (DICT[locale] || DICT['zh-CN'])[key] || key

  // 快照来自插件内核注册的 profile 服务；客户端不自己算账。
  const services = ctx.profile && ctx.profile.services
  const readState = async () => {
    if (!services || typeof services.query !== 'function') return null
    try {
      const value = await services.query(SERVICE, {})
      return value && typeof value === 'object' ? value : null
    } catch {
      return null
    }
  }

  const preview = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('agh-market-preview') === 'sample'

  function useSnapshot() {
    const [state, setState] = useState(preview ? SAMPLE : null)
    const [busy, setBusy] = useState(!preview)
    const load = useCallback(async () => {
      setBusy(true)
      setState(preview ? SAMPLE : await readState())
      setBusy(false)
    }, [])
    useEffect(() => {
      let timer
      let stopped = false
      const tick = async () => {
        if (stopped) return
        await load()
        timer = setTimeout(tick, 20000)
      }
      tick()
      return () => {
        stopped = true
        clearTimeout(timer)
      }
    }, [load])
    return { state, busy, load }
  }

  function Widget() {
    const { state, busy, load } = useSnapshot()
    // 主题只由用户选择：初值取 settings.theme，之后本地切换，轮询不会把它冲掉。
    const [theme, setTheme] = useState(THEMES[settings && settings.theme] ? settings.theme : 'winter')

    useEffect(() => {
      // 提醒泡泡出现时播放所选角色的切入音效（受设置 sound 开关约束）。
      if (!state || !state.reminders || !state.reminders.length) return undefined
      if (settings && settings.sound === false) return undefined
      try {
        const audio = new globalThis.Audio((THEMES[theme] || THEMES.winter).sound)
        audio.volume = 0.35
        const attempt = audio.play()
        if (attempt && typeof attempt.catch === 'function') attempt.catch(() => {})
        return () => audio.pause()
      } catch {
        return undefined
      }
    }, [state, theme])

    const art = THEMES[theme] || THEMES.winter
    const low = Boolean(state && state.alert && (state.alert.low || state.reminders.length))
    const rows = []
    if (state) {
      rows.push([t('balance'), state.balance ? money(state.balance.amount, state.balance.currency) : '—'])
      rows.push([
        t('today'),
        state.today ? `${money(state.today.amount, state.today.currency)}${state.today.partial ? `（${state.today.reason || '部分数据'}）` : ''}` : '—',
      ])
    }

    return h(
      'div',
      { className: `agh-whale agh-whale--${theme}`, 'data-agh-market-preview': preview ? 'sample' : undefined },
      h(
        'div',
        { className: 'agh-whale__head' },
        h('img', { className: 'agh-whale__whale', src: art.whale, alt: '' }),
        h(
          'div',
          null,
          h('div', { className: 'agh-whale__title' }, t('nav')),
          h('div', { className: 'agh-whale__note' }, preview ? t('sample') : busy ? t('pending') : ''),
        ),
      ),
      rows.length
        ? h(
            'dl',
            { className: 'agh-whale__grid' },
            rows.flatMap(([k, v]) => [h('dt', { key: k }, k), h('dd', { key: k + '-value' }, v)]),
          )
        : h('div', { className: 'agh-whale__note' }, t('empty')),
      state && state.lastError
        ? h('div', { className: 'agh-whale__note' }, `${t('error')}：${state.lastError.model || ''}`)
        : null,
      state && state.reminders && state.reminders.length
        ? h(
            'div',
            { className: 'agh-whale__bubble' },
            h('img', { src: low ? ALERT_ART.low : ALERT_ART.budget, alt: '' }),
            h('div', { className: 'agh-whale__note' }, t('reminders')),
            h('ul', null, state.reminders.map((r) => h('li', { key: r }, r))),
          )
        : null,
      h(
        'div',
        { className: 'agh-whale__actions' },
        h('button', { type: 'button', onClick: load }, t('refresh')),
        h('button', { type: 'button', onClick: () => setTheme(theme === 'winter' ? 'classic' : 'winter') }, theme === 'winter' ? '冬装' : '普通款'),
      ),
    )
  }

  function Tail() {
    const { state } = useSnapshot()
    const art = THEMES[settings && settings.theme] || THEMES.winter
    const today = state && state.today ? money(state.today.amount, state.today.currency) : '—'
    return h('span', { className: 'agh-whale__tail', title: t('nav') }, h('img', { src: art.whale, alt: '' }), `${t('today')} ${today}`)
  }

  if (ctx.homeEntries && typeof ctx.homeEntries.register === 'function') {
    keep(
      ctx.homeEntries.register({
        id: 'whale-widget',
        placement: 'secondary',
        icon: 'sparkles',
        titleKey: 'whale-widget.nav',
        order: 70,
        component: Widget,
      }),
    )
  }

  if (ctx.slots && typeof ctx.slots.inject === 'function' && typeof ctx.slots.register === 'function') {
    keep(ctx.slots.inject(SLOT, () => ctx.slots.register({ name: 'whale-widget.turnTail', id: 'whale-widget', order: 70 }, Tail)))
  }

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        /* 卸载失败不影响其他条目 */
      }
    }
  }
}

export const inject = ['slots', 'locale']
export { THEMES, ALERT_ART, SERVICE, SLOT }

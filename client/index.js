// 客户端 UI：Trae 设置卡片、输入框积分读数与用量页。
//
// 上游 src/client 的用户界面在 AGH 的落点：
//   - TraeUsageCard（设置卡片：账号池、区域开关、到期阶梯、签到、促销说明）
//     → slot `settings.cards`；
//   - ComposerPoints / ComposerPointsGate（输入框积分读数）
//     → slot `conversation.input.right`；
//   - TraeAccountPanel / AccountPool（账号池、区域开关）
//     → 设置卡片里的账号表 + 区域开关（浏览器不接触 Token）；
//   - promo / 模型徽标 → 设置卡片里的促销区与用量页头；
//   - 整页 → home entry。
//
// 浏览器侧不读凭据、也不打 Trae 网关：数据一律经宿主服务端口
// `trae.accounts` / `trae.usage`（query）与 `trae.checkin` / `trae.settings`（effect）取得，
// 凭据始终留在宿主进程里。签到是显式操作：只有用户点按钮才发 effect。

import React from 'react'

const h = React.createElement
const SETTINGS_SLOT = 'settings.cards'
const COMPOSER_SLOT = 'conversation.input.right'

const strings = {
  en: {
    title: 'Trae usage',
    subtitle: 'Accounts, credits and daily check-in',
    loading: 'Reading Trae usage…',
    retry: 'Refresh',
    claim: 'Claim today’s check-in',
    claiming: 'Claiming…',
    failed: 'Request failed',
    empty: 'No Trae account found on this machine.',
    hint: 'Sign in with the Trae desktop app once, then refresh.',
    accounts: 'Accounts',
    account: 'Account',
    region: 'Region',
    expires: 'Token expires',
    noExpiry: 'unknown',
    deviceId: 'Device id',
    yes: 'yes',
    no: 'no',
    settings: 'Settings',
    autoCheckin: 'Automatic daily check-in',
    composerPoints: 'Show credits beside the composer',
    regions: 'Enabled providers',
    cn: 'Trae (CN)',
    ai: 'Trae Global',
    enterprise: 'Trae Enterprise',
    checkin: 'Check-in',
    promo: 'New-user promo models are billed at the discount rate Trae shows.',
    saved: 'Saved for this session. Persist it in the plugin config to keep it after restart.',
    notes: 'Desktop installs',
  },
  'zh-CN': {
    title: 'Trae 用量',
    subtitle: '账号池、积分与每日签到',
    loading: '正在读取 Trae 用量…',
    retry: '刷新',
    claim: '领取今日签到',
    claiming: '领取中…',
    failed: '请求失败',
    empty: '本机没有找到 Trae 账号。',
    hint: '先用 Trae 桌面版登录一次，再刷新。',
    accounts: '账号池',
    account: '账号',
    region: '区域',
    expires: 'Token 到期',
    noExpiry: '未知',
    deviceId: '设备号',
    yes: '有',
    no: '无',
    settings: '设置',
    autoCheckin: '每日自动签到',
    composerPoints: '在输入框旁显示积分',
    regions: '启用的供应商',
    cn: 'Trae（国内版）',
    ai: 'Trae Global（国际版）',
    enterprise: 'Trae Enterprise（租户）',
    checkin: '签到',
    promo: '新用户促销模型按 Trae 显示的折扣价计费。',
    saved: '仅对本次会话生效；要在重启后保留请写进插件配置。',
    notes: '桌面版安装',
  },
}

function regionLabel(region, t) {
  if (region === 'ai') return t.ai
  if (region === 'us') return 'US'
  return t.cn
}

function formatExpiry(ms, t) {
  if (typeof ms !== 'number' || ms <= 0) return t.noExpiry
  const left = ms - Date.now()
  if (left <= 0) return `${new Date(ms).toISOString().slice(0, 10)} · expired`
  const hours = Math.floor(left / 3_600_000)
  if (hours < 48) return `${new Date(ms).toISOString().slice(0, 10)} · ${hours}h`
  return `${new Date(ms).toISOString().slice(0, 10)} · ${Math.floor(hours / 24)}d`
}

function useLocale(ctx) {
  return React.useSyncExternalStore(ctx.locale.subscribe, () => ctx.locale.locale)
}

/** 一次读数：账号池 + 用量文本；任一端失败都保留可渲染的错误。 */
function useTraeData(services) {
  const [state, setState] = React.useState({ busy: true, accounts: null, usage: null, error: '' })
  const live = React.useRef(false)
  const load = React.useCallback(async () => {
    setState((prev) => ({ ...prev, busy: true }))
    try {
      const [accounts, usage] = await Promise.all([
        services.query('trae.accounts', {}).catch(() => null),
        services.query('trae.usage', {}).catch((error) => ({ text: error instanceof Error ? error.message : String(error), level: 'error' })),
      ])
      if (!live.current) return
      setState({ busy: false, accounts, usage, error: '' })
    } catch (error) {
      if (!live.current) return
      setState({ busy: false, accounts: null, usage: null, error: error instanceof Error ? error.message : String(error) })
    }
  }, [services])
  React.useEffect(() => {
    live.current = true
    void load()
    return () => {
      live.current = false
    }
  }, [load])
  return { ...state, reload: load }
}

function Toggle({ label, checked, onChange }) {
  return h(
    'label',
    { style: { display: 'flex', gap: 8, alignItems: 'center', margin: '4px 0' } },
    h('input', { type: 'checkbox', checked: checked === true, onChange: (event) => onChange(event.target.checked) }),
    h('span', null, label),
  )
}

function AccountTable({ rows, t }) {
  if (!Array.isArray(rows) || rows.length === 0) return h('p', null, t.empty)
  return h(
    'table',
    { style: { width: '100%', borderCollapse: 'collapse', fontSize: 12 } },
    h(
      'thead',
      null,
      h('tr', null, [t.account, t.region, t.deviceId, t.expires].map((head) => h('th', { key: head, style: { textAlign: 'left', padding: 4 } }, head))),
    ),
    h(
      'tbody',
      null,
      rows.map((row) => h(
        'tr',
        { key: `${row.region}-${row.id}`, style: { opacity: row.enabled === false ? 0.5 : 1 } },
        h('td', { style: { padding: 4 } }, row.label),
        h('td', { style: { padding: 4 } }, regionLabel(row.region, t)),
        h('td', { style: { padding: 4 } }, row.hasDeviceId ? t.yes : t.no),
        h('td', { style: { padding: 4 } }, formatExpiry(row.expiresAtMs, t)),
      )),
    ),
  )
}

export function apply(ctx) {
  const services = ctx.profile.services

  function TraeUsageCard() {
    const locale = useLocale(ctx)
    const t = strings[locale] ?? strings.en
    const { busy, accounts, usage, error, reload } = useTraeData(services)
    const [saved, setSaved] = React.useState('')
    const [checkin, setCheckin] = React.useState('')
    const settings = accounts?.settings ?? { regions: { cn: true, ai: true, enterprise: true }, autoCheckin: false, composerPoints: true }

    const patch = React.useCallback(async (input) => {
      try {
        const result = await services.effect('trae.settings', input)
        setSaved(t.saved)
        if (result?.settings) await reload()
      } catch (cause) {
        setSaved(cause instanceof Error ? cause.message : t.failed)
      }
    }, [reload, t.failed, t.saved])

    const claim = React.useCallback(async () => {
      try {
        const result = await services.effect('trae.checkin', { claim: true })
        setCheckin(typeof result?.text === 'string' ? result.text : '')
        await reload()
      } catch (cause) {
        setCheckin(cause instanceof Error ? cause.message : t.failed)
      }
    }, [reload, t.failed])

    return h(
      'section',
      { 'aria-label': t.title, style: { display: 'grid', gap: 10 } },
      h('header', null, h('h3', { style: { margin: 0 } }, t.title), h('small', null, t.subtitle)),
      busy && h('p', { role: 'status' }, t.loading),
      error !== '' && h('p', { role: 'alert' }, `${t.failed}: ${error}`),
      usage?.level === 'error' && h('p', { role: 'alert' }, usage.text),

      h('h4', { style: { margin: '6px 0 0' } }, t.accounts),
      h(AccountTable, { rows: accounts?.accounts, t }),

      h('h4', { style: { margin: '6px 0 0' } }, t.settings),
      h(Toggle, { label: t.autoCheckin, checked: settings.autoCheckin === true, onChange: (value) => void patch({ autoCheckin: value }) }),
      h(Toggle, { label: t.composerPoints, checked: settings.composerPoints !== false, onChange: (value) => void patch({ composerPoints: value }) }),
      h('div', null, h('strong', null, t.regions)),
      h(Toggle, { label: t.cn, checked: settings.regions?.cn !== false, onChange: (value) => void patch({ cnEnabled: value }) }),
      h(Toggle, { label: t.ai, checked: settings.regions?.ai !== false, onChange: (value) => void patch({ aiEnabled: value }) }),
      h(Toggle, { label: t.enterprise, checked: settings.regions?.enterprise !== false, onChange: (value) => void patch({ enterpriseEnabled: value }) }),

      h('h4', { style: { margin: '6px 0 0' } }, t.checkin),
      h('p', { style: { margin: 0 } }, typeof accounts?.checkin?.detail === 'string' ? accounts.checkin.detail : ''),
      h(
        'div',
        { style: { display: 'flex', gap: 8 } },
        h('button', { type: 'button', disabled: busy, onClick: () => void reload() }, t.retry),
        h('button', { type: 'button', disabled: busy, onClick: () => void claim() }, busy ? t.claiming : t.claim),
      ),
      checkin !== '' && h('p', { role: 'status', style: { margin: 0 } }, checkin),
      saved !== '' && h('small', { role: 'status' }, saved),
      typeof usage?.text === 'string' && usage.text !== '' ? h('pre', { style: { whiteSpace: 'pre-wrap', margin: 0, fontSize: 12 } }, usage.text) : null,
      h('small', { style: { opacity: 0.75 } }, t.promo),
      Array.isArray(accounts?.notes) && accounts.notes.length > 0
        ? h(
          'details',
          null,
          h('summary', null, t.notes),
          h('ul', null, accounts.notes.map((note) => h('li', { key: note.path }, `${note.edition} · ${note.deviceIdReadable ? t.yes : t.no}`))),
        )
        : null,
    )
  }

  function ComposerPoints() {
    const locale = useLocale(ctx)
    const t = strings[locale] ?? strings.en
    const [text, setText] = React.useState('')
    const [visible, setVisible] = React.useState(true)
    const live = React.useRef(false)

    React.useEffect(() => {
      live.current = true
      const load = async () => {
        try {
          const [accounts, usage] = await Promise.all([services.query('trae.accounts', {}), services.query('trae.usage', {})])
          if (!live.current) return
          setVisible(accounts?.settings?.composerPoints !== false)
          const first = typeof usage?.text === 'string' ? usage.text.split('\n')[0] : ''
          setText(usage?.level === 'ok' && first !== '' ? first.slice(0, 80) : '')
        } catch {
          if (live.current) setText('')
        }
      }
      void load()
      const timer = setInterval(() => void load(), 60_000)
      return () => {
        live.current = false
        clearInterval(timer)
      }
    }, [])

    if (!visible || text === '') return null
    return h('span', { title: t.composerPoints, style: { fontSize: 11, opacity: 0.8, padding: '0 4px', whiteSpace: 'nowrap' } }, `Trae · ${text}`)
  }

  function TraeUsagePage() {
    const locale = useLocale(ctx)
    const t = strings[locale] ?? strings.en
    const { busy, usage, error, reload } = useTraeData(services)
    return h(
      'section',
      { 'aria-label': t.title },
      h('h1', null, t.title),
      busy && h('p', { role: 'status' }, t.loading),
      error !== '' && h('p', { role: 'alert' }, error),
      usage?.level === 'empty' && h('p', null, t.hint),
      typeof usage?.text === 'string' && usage.text !== '' ? h('pre', { style: { whiteSpace: 'pre-wrap' } }, usage.text) : null,
      h('button', { type: 'button', disabled: busy, onClick: () => void reload() }, t.retry),
    )
  }

  ctx.homeEntries.register({
    id: 'trae-usage',
    icon: 'plugin',
    titleKey: 'trae-usage',
    order: 60,
    placement: 'secondary',
    component: TraeUsagePage,
  })

  const registerSlot = (slot, key, component) => {
    if (!ctx.slots || typeof ctx.slots.register !== 'function') return
    try {
      const dispose = ctx.slots.register({ name: slot, key, id: key }, component)
      if (typeof ctx.effect === 'function' && typeof dispose === 'function') ctx.effect(() => dispose)
    } catch {
      // 宿主没有该 slot 时只少一个入口，不影响其余界面。
    }
  }

  registerSlot(SETTINGS_SLOT, 'trae-usage-card', TraeUsageCard)
  registerSlot(COMPOSER_SLOT, 'trae-composer-points', ComposerPoints)
}

// Browser half: the settings sidebar shell and its trigger.
// Plain ESM; React comes from the host import map, so only createElement is used.
import {
  createElement as h,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'

const PLUGIN_ID = 'agh-tauri-ui'
const RAIL_WIDTH_MIN = 264
const RAIL_WIDTH_MAX = 420
const RAIL_WIDTH_DEFAULT = 280

const DEFAULTS = {
  open: false,
  activeId: undefined,
  query: '',
  railWidth: RAIL_WIDTH_DEFAULT,
}

let state = { ...DEFAULTS }
let snapshot = { ...state }
const listeners = new Set()

function emit() {
  snapshot = { ...state }
  for (const listener of listeners) listener()
}

function subscribe(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function getSnapshot() {
  return snapshot
}

export const settingsStore = {
  open() {
    state = { ...state, open: true }
    emit()
  },
  openAt(sectionId) {
    state = {
      ...state,
      open: true,
      activeId: typeof sectionId === 'string' && sectionId ? sectionId : state.activeId,
    }
    emit()
  },
  close() {
    state = { ...state, open: false, activeId: undefined, query: '', railWidth: RAIL_WIDTH_DEFAULT }
    emit()
  },
  select(id) {
    state = { ...state, activeId: id }
    emit()
  },
  setQuery(query) {
    state = { ...state, query }
    emit()
  },
  setRailWidth(width) {
    const value = Number(width)
    const next = Number.isFinite(value)
      ? Math.min(RAIL_WIDTH_MAX, Math.max(RAIL_WIDTH_MIN, Math.round(value)))
      : RAIL_WIDTH_DEFAULT
    state = { ...state, railWidth: next }
    emit()
  },
}

const COPY = {
  zh: {
    back: '返回应用',
    search: '搜索设置…',
    settings: '设置',
    noResults: '没有匹配的设置项',
    desktopSettings: '桌面端设置',
    desktopSettingsHint: '桌面壳提供新窗口、在文件夹显示与开机自启动等选项；这些通道在当前 AGH 主机不可用，路径校验由 desktop_path_check 工具完成。',
    openDesktopSettings: '打开设置',
    railWidth: '侧栏宽度',
    resetWidth: '恢复默认宽度',
    generalTitle: '桌面设置侧栏',
    generalBody: '这是从桌面设置侧栏移植的导航外壳：按 order 排序、按标签或 id 搜索、激活项回退到第一个可见分区，并可拖拽调整 264–420 像素的栏宽。',
    appearanceBody: '拖动分隔条或使用滑块调整栏宽；关闭设置后宽度恢复默认 280 像素。',
    shortcutsTitle: '快捷键',
    shortcutsBody: '点击侧栏的设置按钮打开；Escape 或“返回应用”关闭；拖动分隔条调整宽度。',
    unavailable: '当前主机没有桌面壳桥接，因此不会打开新窗口或在文件管理器中显示。',
  },
  en: {
    back: 'Back to app',
    search: 'Search settings…',
    settings: 'Settings',
    noResults: 'No matching settings',
    desktopSettings: 'Desktop settings',
    desktopSettingsHint: 'The desktop shell provides new-window, show-in-folder and launch-at-startup options; those channels are unavailable on this AGH host, and path validation is done by the desktop_path_check tool.',
    openDesktopSettings: 'Open settings',
    railWidth: 'Rail width',
    resetWidth: 'Reset width',
    generalTitle: 'Desktop settings sidebar',
    generalBody: 'A settings navigation shell ported from the desktop sidebar: sections order by their order field, search matches label or id, the active section falls back to the first visible row, and the rail can be dragged between 264 and 420 px.',
    appearanceBody: 'Drag the separator or use the slider to resize the rail; closing settings restores the default 280 px.',
    shortcutsTitle: 'Shortcuts',
    shortcutsBody: 'Open from the sidebar settings button; Escape or Back to app closes it; drag the separator to resize.',
    unavailable: 'This host has no desktop shell bridge, so no new window opens and no folder is revealed in a file manager.',
  },
}

function copyFor() {
  const lang = typeof document !== 'undefined'
    ? document.documentElement?.lang || navigator?.language || 'en'
    : 'en'
  return /^zh\b/i.test(lang) ? COPY.zh : COPY.en
}

function railWidthState() {
  return snapshot.railWidth
}

function defaultRows(t) {
  return [
    { id: 'general', label: t.generalTitle, order: 0 },
    { id: 'appearance', label: t.railWidth, order: 10 },
    { id: 'shortcuts', label: t.shortcutsTitle, order: 20 },
  ]
}

function labelOf(value) {
  try {
    return typeof value === 'function' ? String(value()) : typeof value === 'string' ? value : ''
  }
  catch {
    return ''
  }
}

/** Merge built-in sections with sections other client modules registered. */
export function collectSections(ctx, t) {
  const rows = defaultRows(t)
  let entries = []
  try {
    entries = typeof ctx?.slots?.entries === 'function' ? ctx.slots.entries('settings.section') : []
  }
  catch {
    entries = []
  }
  entries.forEach((entry) => {
    const options = entry?.options ?? {}
    const id = typeof options.id === 'string' && options.id ? options.id : typeof entry?.id === 'string' ? entry.id : ''
    if (!id) return
    const label = labelOf(options.label) || id
    const order = Number.isFinite(Number(options.order)) ? Number(options.order) : 0
    rows.push({ id, label, order, component: entry?.component })
  })
  const seen = new Set()
  return rows
    .map((row, index) => ({ ...row, index }))
    .filter((row) => (seen.has(row.id) ? false : (seen.add(row.id), true)))
    .sort((a, b) => (a.order - b.order) || (a.index - b.index))
}

function settingsContent(row, t) {
  if (row?.component) {
    try {
      return h(row.component, { close: () => settingsStore.close() })
    }
    catch {
      // Fall through to the built-in description when a foreign renderer fails.
    }
  }
  if (row?.id === 'appearance') {
    return h('div', { style: { display: 'grid', gap: '10px', maxWidth: '520px' } },
      h('p', { style: { margin: 0 } }, t.appearanceBody),
      h('input', {
        type: 'range',
        min: RAIL_WIDTH_MIN,
        max: RAIL_WIDTH_MAX,
        value: railWidthState(),
        'aria-label': t.railWidth,
        'data-agh-tauri-ui': 'width-slider',
        onChange: (event) => settingsStore.setRailWidth(Number(event.currentTarget.value)),
      }),
      h('button', {
        type: 'button',
        onClick: () => settingsStore.setRailWidth(RAIL_WIDTH_DEFAULT),
        'data-agh-tauri-ui': 'width-reset',
        style: { justifySelf: 'start', cursor: 'pointer', font: 'inherit' },
      }, t.resetWidth),
      h('p', { style: { margin: 0, opacity: 0.72 } },
        `${t.railWidth}: ${railWidthState()} px (${RAIL_WIDTH_MIN}-${RAIL_WIDTH_MAX})`),
    )
  }
  if (row?.id === 'shortcuts') {
    return h('div', { style: { display: 'grid', gap: '10px' } },
      h('p', { style: { margin: 0 } }, t.shortcutsBody),
      h('p', { style: { margin: 0, opacity: 0.72 } }, t.unavailable),
    )
  }
  return h('div', { style: { display: 'grid', gap: '10px' } },
    h('p', { style: { margin: 0 } }, t.generalBody),
    h('p', { style: { margin: 0, opacity: 0.72 } }, t.unavailable),
  )
}

function SettingsOverlay(ctx) {
  return function SettingsOverlayView() {
    const live = useSyncExternalStore(subscribe, getSnapshot)
    const t = copyFor()
    const rows = useMemo(() => collectSections(ctx, t), [ctx, t])
    const query = live.query.trim().toLowerCase()
    const visible = query
      ? rows.filter(row => row.label.toLowerCase().includes(query) || row.id.toLowerCase().includes(query))
      : rows
    const activeId = visible.some(row => row.id === live.activeId) ? live.activeId : visible[0]?.id
    const row = visible.find(item => item.id === activeId)
    const [dragging, setDragging] = useState(false)
    const dragRef = useRef(null)

    useEffect(() => {
      if (!live.open) return undefined
      const onKey = (event) => {
        if (event.key === 'Escape') settingsStore.close()
      }
      window.addEventListener('keydown', onKey)
      return () => window.removeEventListener('keydown', onKey)
    }, [live.open])

    useEffect(() => {
      if (!dragging) return undefined
      const move = (event) => {
        const origin = dragRef.current
        if (origin) settingsStore.setRailWidth(origin.width + event.clientX - origin.x)
      }
      const stop = () => setDragging(false)
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', stop)
      return () => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', stop)
      }
    }, [dragging])

    if (!live.open) return null

    const startDrag = (event) => {
      event.preventDefault()
      dragRef.current = { width: live.railWidth, x: event.clientX }
      setDragging(true)
    }

    return h('div', {
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': t.settings,
      'data-agh-tauri-ui': 'overlay',
      style: {
        position: 'fixed',
        inset: 0,
        zIndex: 1000,
        display: 'flex',
        background: 'var(--agnes-bg-base, #141416)',
        color: 'var(--agnes-text-primary, inherit)',
      },
    },
    h('div', {
      'data-agh-tauri-ui': 'rail',
      style: {
        flex: 'none',
        width: `${live.railWidth}px`,
        boxSizing: 'border-box',
        display: 'grid',
        gridTemplateRows: 'auto auto 1fr',
        gap: '14px',
        padding: '12px',
        background: 'var(--agnes-bg-sidebar, var(--agnes-bg-base, #141416))',
        overflow: 'hidden',
      },
    },
    h('button', {
      type: 'button',
      onClick: () => settingsStore.close(),
      'data-agh-tauri-ui': 'back',
      style: { justifySelf: 'start', cursor: 'pointer', font: 'inherit', padding: '6px 10px' },
    }, `← ${t.back}`),
    h('input', {
      type: 'search',
      value: live.query,
      placeholder: t.search,
      'aria-label': t.search,
      'data-agh-tauri-ui': 'search',
      onChange: (event) => settingsStore.setQuery(event.currentTarget.value),
      style: { font: 'inherit', padding: '6px 8px' },
    }),
    h('nav', { 'aria-label': t.settings, style: { display: 'grid', alignContent: 'start', gap: '4px', overflowY: 'auto' } },
      visible.length === 0
        ? h('p', { 'data-agh-tauri-ui': 'empty', style: { margin: 0, opacity: 0.72 } }, t.noResults)
        : visible.map(item => h('button', {
          key: item.id,
          type: 'button',
          onClick: () => settingsStore.select(item.id),
          'aria-current': item.id === activeId ? 'true' : undefined,
          'data-agh-tauri-ui': 'section',
          'data-active': item.id === activeId ? 'true' : 'false',
          style: {
            textAlign: 'start',
            cursor: 'pointer',
            font: 'inherit',
            padding: '9px 12px',
            border: 'none',
            borderRadius: '10px',
            background: item.id === activeId ? 'var(--agnes-bg-hover, rgba(127,127,127,0.22))' : 'transparent',
            color: 'inherit',
          },
        }, item.label)),
    )),
    h('div', {
      role: 'separator',
      'aria-orientation': 'vertical',
      'aria-label': t.railWidth,
      'data-agh-tauri-ui': 'resize',
      onPointerDown: startDrag,
      style: {
        flex: 'none',
        alignSelf: 'stretch',
        width: '8px',
        cursor: 'col-resize',
        touchAction: 'none',
        background: dragging ? 'var(--agnes-line-primary, rgba(127,127,127,0.35))' : 'transparent',
      },
    }),
    h('div', {
      'data-agh-tauri-ui': 'content',
      style: {
        flex: 1,
        minWidth: 0,
        height: '100%',
        boxSizing: 'border-box',
        overflowY: 'auto',
        padding: '28px 32px 48px',
        background: 'var(--agnes-bg-base, #141416)',
      },
    },
    h('div', { style: { maxWidth: '960px', margin: '0 auto', display: 'grid', gap: '14px' } },
      h('h2', { style: { margin: 0, fontSize: '20px' } }, row?.label ?? t.settings),
      settingsContent(row, t),
    )),
    )
  }
}

function SettingsTrigger() {
  return function SettingsTriggerView() {
    const t = copyFor()
    return h('button', {
      type: 'button',
      onClick: () => settingsStore.open(),
      'aria-label': t.settings,
      title: t.settings,
      'data-agh-tauri-ui': 'trigger',
      style: { cursor: 'pointer', font: 'inherit', display: 'inline-flex', alignItems: 'center', gap: '6px' },
    }, '⚙', h('span', null, t.settings))
  }
}

function DesktopSettingsItem() {
  return function DesktopSettingsItemView() {
    const t = copyFor()
    return h('section', {
      'data-agh-tauri-ui': 'desktop-settings',
      style: { display: 'grid', gap: '6px', padding: '10px 0' },
    },
    h('strong', null, t.desktopSettings),
    h('p', { style: { margin: 0, opacity: 0.72 } }, t.desktopSettingsHint),
    h('button', {
      type: 'button',
      onClick: () => settingsStore.openAt('general'),
      'data-agh-tauri-ui': 'open-desktop-settings',
      style: { justifySelf: 'start', cursor: 'pointer', font: 'inherit' },
    }, t.openDesktopSettings))
  }
}

export function apply(ctx, config) {
  const slots = ctx?.slots
  if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
  const cleanups = []
  const register = (name, id, component, extra = {}) => {
    try {
      cleanups.push(slots.inject(name, () => slots.register({ name, id, registrant: PLUGIN_ID, ...extra }, component)))
    }
    catch {
      // A host without this slot skips the contribution cleanly.
    }
  }
  register('sidebar.settings', 'agh-tauri-ui-trigger', SettingsTrigger(), { priority: -1 })
  register('shell.overlay', 'agh-tauri-ui-settings', SettingsOverlay(ctx))
  register('settings.general.item', 'agh-tauri-ui-desktop', DesktopSettingsItem(), { order: Number.MIN_SAFE_INTEGER })
  const onOpen = (event) => {
    const section = event?.detail?.section
    if (typeof section === 'string' && section) settingsStore.openAt(section)
    else settingsStore.open()
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('agh:settings:open', onOpen)
    cleanups.push(() => window.removeEventListener('agh:settings:open', onOpen))
  }
  ctx.effect?.(() => () => {
    for (const cleanup of cleanups.splice(0)) {
      try {
        if (typeof cleanup === 'function') cleanup()
      }
      catch {}
    }
  })
}

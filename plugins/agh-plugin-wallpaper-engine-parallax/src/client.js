/**
 * Wallpaper engine parallax — browser half.
 *
 * Ports the reference behaviour of the source plugin onto the public UI regions of
 * this host:
 *
 *   · pointer offsets: `offset(axis) = -1 * (pointer - centre) * pct / 50`, so a
 *     pointer in a screen corner moves a layer by exactly `pct%` of the screen's
 *     longest diagonal;
 *   · easing: every frame moves `1 - smooth/100` of the remaining distance, scaled
 *     by the real frame delta, so a dropped frame does not change the feel;
 *   · visible-only motion: the frame loop stops once the remaining displacement is
 *     below 0.25px (1px after 180ms of pointer stillness) and no frame is scheduled
 *     while the page is hidden;
 *   · UI regions are snapped to whole device pixels with hysteresis (0.25px dead
 *     band, 0.75px sticky start) and their `translate` is removed at zero, because a
 *     present `translate` — even `0px` — becomes the containing block of any
 *     `position: fixed` descendant;
 *   · the sidebar and the composer use `position: relative` + `left`/`top` instead,
 *     which does not create that containing block;
 *   · a group holding a `position: fixed` descendant never moves; subtrees above 400
 *     nodes are treated as "not verified" and keep moving;
 *   · nested groups move once (outermost wins), except user bubbles which ride on
 *     top of the transcript on purpose, capped to the most recent 24;
 *   · groups contributed by other plugins are discovered from `[data-slot]` anchors
 *     and have their own switch plus one distance per slot.
 *
 * Only public region anchors are queried (`data-agnes-region`, `data-slot`); no
 * host-internal class name, id or turn marker is used, and no DOM node is created.
 */

import { createElement as h, useEffect, useState } from 'react'

const SETTINGS_KEY = 'agh.parallax.settings'
const ATTR = 'data-agh-parallax'
const MOVING_CLASS = 'agh-parallax--moving'
const TRANSLATE = 'translate'
const OFFSET_LEFT = 'left'
const OFFSET_TOP = 'top'
const POSITION = 'position'

const DIRECTION = -1
const STEP_DIVISOR = 50
const BG_MIN = 0
const BG_MAX = 10
const SMOOTH_MIN = 0
const SMOOTH_MAX = 98
const BG_DEFAULT = 1
const SMOOTH_DEFAULT = 85
const GROUP_DEPTH_MIN = 0
const GROUP_DEPTH_MAX = 10
const GROUP_CHAT_DEFAULT = 1.2
const GROUP_COMPOSER_DEFAULT = 1.8
const GROUP_SIDEBAR_DEFAULT = 1.6
const GROUP_BUBBLE_DEFAULT = 1.4
const PLUGIN_DEFAULT = 1
const SETTLE_PX = 0.02
const FRAME_MS = 1000 / 60
const DT_MAX = 64
const SETTLE_VISIBLE_PX = 0.25
const IDLE_MS = 180
const IDLE_VISIBLE_PX = 1
const DEAD_PX = 0.25
const STICK_PX = 0.75
const BUBBLE_MAX = 24
const SCAN_MAX = 400
const SCAN_COOLDOWN_MS = 1000
const BOX_MAX_UP = 3
const TARGETS_MS = 250

/** Public region anchors of this host (skin contract), not internal class names. */
const TRANSCRIPT_SELECTOR = '[data-agnes-region="transcript"]'
const COMPOSER_SELECTOR = '[data-agnes-region="composer"]'
const SIDEBAR_SELECTOR = '[data-agnes-region="sidebar"]'
const BUBBLE_SELECTOR = '[data-chat-flow-kind="user"], [data-chat-flow-kind="steering"]'
const GROUP_SELECTOR = `${COMPOSER_SELECTOR}, ${TRANSCRIPT_SELECTOR}, ${SIDEBAR_SELECTOR}, ${BUBBLE_SELECTOR}`
const PLUGIN_SELECTOR = '[data-slot]'
const PLUGIN_SKIP = ['composer', 'sidebar', 'conversation.view', 'conversation', 'workbench.panel']
const PLUGIN_SKIP_PREFIX = ['settings.', 'plugins.', 'shell.']
const PLUGIN_SKIP_SCOPE = '[data-agnes-region="settings-pane"]'

/* ── settings ─────────────────────────────────────────────────────────────── */

export const DEFAULT_SETTINGS = Object.freeze({
  parallaxEnabled: false,
  parallaxBg: BG_DEFAULT,
  parallaxMascot: false,
  parallaxUi: false,
  parallaxUiChatDepth: GROUP_CHAT_DEFAULT,
  parallaxUiComposerDepth: GROUP_COMPOSER_DEFAULT,
  parallaxUiSidebarDepth: GROUP_SIDEBAR_DEFAULT,
  parallaxUiBubbleDepth: GROUP_BUBBLE_DEFAULT,
  parallaxPlugin: false,
  parallaxPluginDepths: {},
  parallaxSmooth: SMOOTH_DEFAULT,
})

function clamp(value, min, max, fallback) {
  const n = Number(value)
  if (value === null || value === undefined || value === '' || !Number.isFinite(n)) return fallback
  if (n <= min) return min
  if (n >= max) return max
  return n
}

let current = { ...DEFAULT_SETTINGS }
const listeners = new Set()

export function readSettings() {
  return {
    ...current,
    bg: clamp(current.parallaxBg, BG_MIN, BG_MAX, BG_DEFAULT),
    chatDepth: clamp(current.parallaxUiChatDepth, GROUP_DEPTH_MIN, GROUP_DEPTH_MAX, GROUP_CHAT_DEFAULT),
    composerDepth: clamp(current.parallaxUiComposerDepth, GROUP_DEPTH_MIN, GROUP_DEPTH_MAX, GROUP_COMPOSER_DEFAULT),
    sidebarDepth: clamp(current.parallaxUiSidebarDepth, GROUP_DEPTH_MIN, GROUP_DEPTH_MAX, GROUP_SIDEBAR_DEFAULT),
    bubbleDepth: clamp(current.parallaxUiBubbleDepth, GROUP_DEPTH_MIN, GROUP_DEPTH_MAX, GROUP_BUBBLE_DEFAULT),
    smooth: clamp(current.parallaxSmooth, SMOOTH_MIN, SMOOTH_MAX, SMOOTH_DEFAULT),
  }
}

function load() {
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY)
    if (raw) current = { ...DEFAULT_SETTINGS, ...JSON.parse(raw) }
  } catch {
    current = { ...DEFAULT_SETTINGS }
  }
}

function save() {
  try {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(current))
  } catch {
    /* private mode: keep the session value only */
  }
}

export function updateSettings(patch) {
  current = { ...current, ...patch }
  save()
  for (const listener of listeners) listener(current)
  engine.sync()
}

function subscribe(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/* ── engine ───────────────────────────────────────────────────────────────── */

const engine = {
  on: false,
  bound: false,
  raf: 0,
  x: 0,
  y: 0,
  seen: false,
  stepX: 0,
  stepY: 0,
  lastMs: 0,
  moveMs: 0,
  vw: 0,
  vh: 0,
  dpr: 1,
  targets: [],
  targetsMs: 0,
  stale: false,
  ratioKey: '',
  sizes: new WeakMap(),

  settings() {
    const raw = current
    const plugin = raw.parallaxPluginDepths && typeof raw.parallaxPluginDepths === 'object' &&
      !Array.isArray(raw.parallaxPluginDepths) ? raw.parallaxPluginDepths : {}
    return {
      on: raw.parallaxEnabled === true,
      bg: clamp(raw.parallaxBg, BG_MIN, BG_MAX, BG_DEFAULT),
      mascot: raw.parallaxMascot === true,
      ui: raw.parallaxUi === true,
      pluginOn: raw.parallaxPlugin === true,
      plugin,
      chatDepth: clamp(raw.parallaxUiChatDepth, GROUP_DEPTH_MIN, GROUP_DEPTH_MAX, GROUP_CHAT_DEFAULT),
      composerDepth: clamp(raw.parallaxUiComposerDepth, GROUP_DEPTH_MIN, GROUP_DEPTH_MAX, GROUP_COMPOSER_DEFAULT),
      sidebarDepth: clamp(raw.parallaxUiSidebarDepth, GROUP_DEPTH_MIN, GROUP_DEPTH_MAX, GROUP_SIDEBAR_DEFAULT),
      bubbleDepth: clamp(raw.parallaxUiBubbleDepth, GROUP_DEPTH_MIN, GROUP_DEPTH_MAX, GROUP_BUBBLE_DEFAULT),
      smooth: clamp(raw.parallaxSmooth, SMOOTH_MIN, SMOOTH_MAX, SMOOTH_DEFAULT),
    }
  },

  pluginDepth(st, slot) {
    const own = st.plugin && Object.prototype.hasOwnProperty.call(st.plugin, slot) ? st.plugin[slot] : undefined
    return clamp(own, GROUP_DEPTH_MIN, GROUP_DEPTH_MAX, PLUGIN_DEFAULT)
  },

  ratio(rec, st) {
    if (rec.group) {
      if (rec.kind === 'plugin') return st.pluginOn ? this.pluginDepth(st, rec.slot) : 0
      if (!st.ui) return 0
      let coef = st.chatDepth
      if (rec.kind === 'composer') coef = st.composerDepth
      else if (rec.kind === 'sidebar') coef = st.sidebarDepth
      else if (rec.kind === 'bubble') coef = st.bubbleDepth
      return coef
    }
    if (rec.kind === 'mascot') return st.mascot ? st.bg : 0
    return st.bg
  },

  maxPercent(st) {
    let max = st.bg
    if (st.ui) {
      max = Math.max(max, st.chatDepth, st.composerDepth, st.sidebarDepth, st.bubbleDepth)
    }
    if (!st.pluginOn) return max
    max = Math.max(max, PLUGIN_DEFAULT)
    for (const key in st.plugin) {
      if (!Object.prototype.hasOwnProperty.call(st.plugin, key)) continue
      max = Math.max(max, this.pluginDepth(st, key))
    }
    return max
  },
}

/* ── frame loop ───────────────────────────────────────────────────────────── */

function body() {
  return typeof document === 'undefined' ? null : document.body || null
}

function hidden() {
  return typeof document !== 'undefined' && document != null &&
    (document.hidden === true || document.visibilityState === 'hidden')
}

function readViewport() {
  const win = typeof window === 'undefined' ? null : window
  engine.vw = win ? Math.round(Number(win.innerWidth)) || 0 : 0
  engine.vh = win ? Math.round(Number(win.innerHeight)) || 0 : 0
  const dpr = win ? Number(win.devicePixelRatio) : 1
  engine.dpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1
}

function setStyle(el, prop, value) {
  const style = el && el.style
  if (!style || typeof style.setProperty !== 'function') return
  if (typeof style.getPropertyValue === 'function' && style.getPropertyValue(prop) === value) return
  style.setProperty(prop, value)
}

function lift(el, on) {
  const list = el && el.classList
  if (!list) return
  if (on) list.add(MOVING_CLASS)
  else list.remove(MOVING_CLASS)
}

function kindOf(el) {
  if (!el || typeof el.getAttribute !== 'function') return 'chat'
  const flow = el.getAttribute('data-chat-flow-kind')
  if (flow === 'user' || flow === 'steering') return 'bubble'
  if (el.matches && el.matches(SIDEBAR_SELECTOR)) return 'sidebar'
  if (el.matches && el.matches(COMPOSER_SELECTOR)) return 'composer'
  if (el.matches && el.matches(TRANSCRIPT_SELECTOR)) return 'chat'
  return 'chat'
}

function pluginKey(el) {
  if (!el || typeof el.getAttribute !== 'function') return ''
  const key = String(el.getAttribute('data-slot') || '')
  if (!key || PLUGIN_SKIP.indexOf(key) >= 0) return ''
  for (const prefix of PLUGIN_SKIP_PREFIX) if (key.indexOf(prefix) === 0) return ''
  if (typeof el.closest === 'function' && el.closest(PLUGIN_SKIP_SCOPE)) return ''
  return key
}

function boxOf(el) {
  if (!el) return null
  const root = typeof document === 'undefined' ? null : document.documentElement
  const b = body()
  if (typeof getComputedStyle !== 'function') return el.parentElement || null
  let node = el
  for (let up = 0; up < BOX_MAX_UP && node; up += 1) {
    if (node === b || node === root) break
    let cs = null
    try { cs = getComputedStyle(node) } catch { cs = null }
    if (!cs || cs.display !== 'contents') return node
    node = node.parentElement || null
  }
  const parent = el.parentElement || null
  if (!parent || parent === b || parent === root) return null
  return parent
}

function nodesOf(el) {
  if (!el || typeof el.querySelectorAll !== 'function') return null
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
  const slot = engine.sizes.get(el)
  if (slot && slot.big === true && now - slot.at < SCAN_COOLDOWN_MS) return null
  const nodes = el.querySelectorAll('*')
  engine.sizes.set(el, { big: nodes.length > SCAN_MAX, at: now, n: nodes.length })
  return nodes
}

function blocked(el) {
  if (!el || typeof el.querySelectorAll !== 'function' || typeof getComputedStyle !== 'function') return false
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
  const slot = engine.sizes.get(el)
  if (slot && slot.blockedAt !== undefined && now - slot.blockedAt < SCAN_COOLDOWN_MS) return slot.blocked
  let result = false
  const nodes = nodesOf(el)
  if (nodes && nodes.length <= SCAN_MAX) {
    for (let i = 0; i < nodes.length; i += 1) {
      let cs = null
      try { cs = getComputedStyle(nodes[i]) } catch { cs = null }
      if (cs && cs.position === 'fixed') { result = true; break }
    }
  }
  engine.sizes.set(el, { ...(engine.sizes.get(el) || {}), blocked: result, blockedAt: now })
  return result
}

function needsRelative(el) {
  if (!el || typeof getComputedStyle !== 'function') return true
  let cs = null
  try { cs = getComputedStyle(el) } catch { cs = null }
  if (!cs) return true
  return cs.position === 'static' || !cs.position
}

function isOffset(rec) {
  return !!(rec && rec.group === true && (rec.kind === 'sidebar' || rec.kind === 'composer'))
}

function addTarget(next, prev, el, group, inFrame, kind, slot) {
  if (next.some((rec) => rec.el === el)) return
  const old = prev.find((rec) => rec.el === el && rec.group === group)
  if (old) {
    old.kept = true
    if (slot) old.slot = String(slot)
    if (group && !inFrame) {
      if (isOffset(old)) {
        old.blocked = false
        old.rel = old.rel === true || needsRelative(el)
      } else {
        old.blocked = blocked(el)
      }
    }
    next.push(old)
    return
  }
  const recKind = group ? kind : 'bg'
  const offsets = group && (recKind === 'sidebar' || recKind === 'composer')
  next.push({
    el,
    key: '',
    dx: 0,
    dy: 0,
    group: !!group,
    kind: recKind,
    slot: slot ? String(slot) : '',
    rel: offsets ? (inFrame ? true : needsRelative(el)) : false,
    blocked: group && !offsets ? (inFrame ? true : blocked(el)) : false,
  })
}

function pluginGroups() {
  const out = []
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return out
  const anchors = document.querySelectorAll(PLUGIN_SELECTOR)
  for (let i = 0; i < anchors.length; i += 1) {
    const slot = pluginKey(anchors[i])
    if (!slot) continue
    const kids = anchors[i].children
    if (!kids) continue
    for (let j = 0; j < kids.length; j += 1) if (kids[j]) out.push({ el: kids[j], slot })
  }
  return out
}

export function discoveredGroups() {
  const st = engine.settings()
  const out = []
  if (!st.pluginOn) return out
  for (const group of pluginGroups()) {
    const box = boxOf(group.el) || group.el
    if (!box) continue
    if (out.indexOf(group.slot) < 0) out.push(group.slot)
  }
  return out
}

function refreshTargets(now, inFrame) {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return
  const prev = engine.targets
  const next = []
  const st = engine.settings()
  const candidates = []
  if (st.ui) {
    const groups = document.querySelectorAll(GROUP_SELECTOR)
    const bubbles = []
    for (let i = 0; i < groups.length; i += 1) {
      const kind = kindOf(groups[i])
      if (kind === 'bubble') bubbles.push({ el: groups[i], kind })
      else candidates.push({ el: groups[i], kind })
    }
    const from = Math.max(0, bubbles.length - BUBBLE_MAX)
    for (let i = from; i < bubbles.length; i += 1) candidates.push(bubbles[i])
  }
  if (st.pluginOn) {
    for (const group of pluginGroups()) {
      const box = boxOf(group.el) || group.el
      if (box) candidates.push({ el: box, kind: 'plugin', slot: group.slot })
    }
  }
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]
    let nested = false
    for (let j = 0; j < candidates.length && !nested; j += 1) {
      if (i === j) continue
      const outer = candidates[j].el
      if (outer && typeof outer.contains === 'function' && outer.contains(candidate.el)) nested = true
    }
    if (nested && candidate.kind !== 'bubble') continue
    addTarget(next, prev, boxOf(candidate.el) || candidate.el, true, inFrame, candidate.kind, candidate.slot)
  }
  for (const rec of prev) {
    if (rec.kept) { rec.kept = false; continue }
    clearTarget(rec)
  }
  engine.targets = next
  engine.targetsMs = now
  engine.stale = false
}

function clearTarget(rec) {
  const el = rec && rec.el
  if (!el) return
  lift(el, false)
  const style = el.style
  if (!style || typeof style.removeProperty !== 'function') { rec.key = ''; return }
  try {
    style.removeProperty(TRANSLATE)
    if (isOffset(rec)) {
      style.removeProperty(OFFSET_LEFT)
      style.removeProperty(OFFSET_TOP)
      if (rec.rel === true) style.removeProperty(POSITION)
    }
  } catch {
    /* detached node */
  }
  rec.key = ''
  rec.dx = 0
  rec.dy = 0
}

function unsetTarget(rec) {
  if (!rec || !rec.key) return
  rec.key = ''
  rec.dx = 0
  rec.dy = 0
  const style = rec.el && rec.el.style
  if (!style || typeof style.removeProperty !== 'function') return
  try {
    if (isOffset(rec)) {
      style.removeProperty(OFFSET_LEFT)
      style.removeProperty(OFFSET_TOP)
    } else {
      style.removeProperty(TRANSLATE)
    }
  } catch {
    /* detached node */
  }
}

function snapAxis(value, prev) {
  const dpr = engine.dpr > 0 ? engine.dpr : 1
  const raw = (Number.isFinite(value) ? value : 0) * dpr
  const mag = Math.abs(raw)
  const sign = raw < 0 ? -1 : 1
  if (prev && (prev > 0) !== (raw > 0)) return 0
  let next = Math.round(mag)
  if (!prev) {
    if (mag < STICK_PX) next = 0
  } else if (next === 0 && mag >= DEAD_PX) {
    next = 1
  }
  return sign * next
}

function applyFrame(st) {
  let writes = 0
  for (const rec of engine.targets) {
    const el = rec.el
    if (!el || el.isConnected === false) { engine.stale = true; continue }
    const ratio = rec.group && rec.blocked === true ? 0 : engine.ratio(rec, st)
    if (rec.group) {
      const dx = snapAxis(engine.stepX * ratio, rec.dx)
      const dy = snapAxis(engine.stepY * ratio, rec.dy)
      if (dx === 0 && dy === 0) { unsetTarget(rec); continue }
      const dpr = engine.dpr > 0 ? engine.dpr : 1
      const x = dx / dpr
      const y = dy / dpr
      const value = `${x.toFixed(2)}px ${y.toFixed(2)}px`
      if (value === rec.key) continue
      rec.key = value
      rec.dx = dx
      rec.dy = dy
      if (isOffset(rec)) {
        if (rec.rel === true) setStyle(el, POSITION, 'relative')
        setStyle(el, OFFSET_LEFT, `${x.toFixed(2)}px`)
        setStyle(el, OFFSET_TOP, `${y.toFixed(2)}px`)
      } else {
        setStyle(el, TRANSLATE, value)
      }
      writes += 1
      continue
    }
    const value = `${(engine.stepX * ratio).toFixed(2)}px ${(engine.stepY * ratio).toFixed(2)}px`
    if (value === rec.key) continue
    rec.key = value
    lift(el, true)
    setStyle(el, TRANSLATE, value)
    writes += 1
  }
  return writes
}

function kick() {
  if (engine.raf) return
  if (typeof requestAnimationFrame !== 'function') return
  if (hidden()) return
  const now = performance.now()
  if (engine.vw <= 0 || engine.vh <= 0) readViewport()
  if (engine.vw <= 0 || engine.vh <= 0) return
  if (!engine.targetsMs || now - engine.targetsMs >= TARGETS_MS) refreshTargets(now)
  engine.raf = requestAnimationFrame(frame)
}

function frame(ms) {
  engine.raf = 0
  if (!engine.on) return
  const st = engine.settings()
  if (!st.on) { stopEngine(); return }
  const now = typeof ms === 'number' ? ms : performance.now()
  if (engine.vw <= 0 || engine.vh <= 0) return
  const cx = engine.seen ? engine.x : engine.vw / 2
  const cy = engine.seen ? engine.y : engine.vh / 2
  const targetX = DIRECTION * (cx - engine.vw / 2) / STEP_DIVISOR
  const targetY = DIRECTION * (cy - engine.vh / 2) / STEP_DIVISOR
  const pctMax = engine.maxPercent(st)
  if (pctMax <= 0) {
    engine.stepX = targetX
    engine.stepY = targetY
    applyFrame(st)
    settle()
    return
  }
  const a = 1 - st.smooth / 100
  const dt = engine.lastMs ? Math.min(DT_MAX, Math.max(1, now - engine.lastMs)) : FRAME_MS
  engine.lastMs = now
  const f = a <= 0 ? 1 : 1 - Math.pow(1 - a, dt / FRAME_MS)
  engine.stepX += (targetX - engine.stepX) * f
  engine.stepY += (targetY - engine.stepY) * f
  const idle = engine.moveMs > 0 && now - engine.moveMs >= IDLE_MS
  const settlePx = Math.max(SETTLE_PX, (idle ? IDLE_VISIBLE_PX : SETTLE_VISIBLE_PX) / pctMax)
  const doneX = Math.abs(targetX - engine.stepX) <= settlePx
  const doneY = Math.abs(targetY - engine.stepY) <= settlePx
  if (doneX) engine.stepX = targetX
  if (doneY) engine.stepY = targetY
  applyFrame(st)
  if (engine.stale) {
    refreshTargets(now, true)
    applyFrame(st)
  }
  if (!doneX || !doneY) kick()
  else settle()
}

function settle() {
  for (const rec of engine.targets) if (!rec.group) lift(rec.el, false)
}

function onPointerMove(e) {
  if (!engine.on) return
  engine.x = e.clientX
  engine.y = e.clientY
  engine.seen = true
  engine.moveMs = performance.now()
  kick()
}

function onResize() {
  if (!engine.on) return
  readViewport()
  kick()
}

function onVisibility() {
  if (!engine.on) return
  if (hidden()) {
    if (engine.raf) cancelAnimationFrame(engine.raf)
    engine.raf = 0
    engine.lastMs = 0
    return
  }
  kick()
}

function bind() {
  if (engine.bound || typeof document === 'undefined') return
  document.addEventListener('pointermove', onPointerMove, { passive: true })
  document.addEventListener('visibilitychange', onVisibility, { passive: true })
  window.addEventListener('resize', onResize, { passive: true })
  engine.bound = true
}

function unbind() {
  if (!engine.bound) return
  document.removeEventListener('pointermove', onPointerMove)
  document.removeEventListener('visibilitychange', onVisibility)
  window.removeEventListener('resize', onResize)
  engine.bound = false
}

function startEngine() {
  if (typeof requestAnimationFrame !== 'function') return
  if (engine.on) { kick(); return }
  engine.on = true
  readViewport()
  bind()
  const b = body()
  if (b && typeof b.setAttribute === 'function') b.setAttribute(ATTR, 'on')
  kick()
}

function stopEngine() {
  engine.on = false
  if (engine.raf) cancelAnimationFrame(engine.raf)
  engine.raf = 0
  unbind()
  for (const rec of engine.targets) clearTarget(rec)
  engine.targets = []
  engine.targetsMs = 0
  engine.stepX = 0
  engine.stepY = 0
  engine.seen = false
  engine.lastMs = 0
  engine.moveMs = 0
  const b = body()
  if (b && typeof b.removeAttribute === 'function') b.removeAttribute(ATTR)
}

engine.sync = function sync() {
  if (current.parallaxEnabled !== true) { stopEngine(); return }
  startEngine()
}

/* ── settings panel ───────────────────────────────────────────────────────── */

const LABELS = {
  title: '3D 效果',
  enabled: '启用 3D 效果',
  background: '背景',
  bgDepth: '背景缓动距离',
  mascot: '吉祥物跟随',
  ui: '界面元素跟随',
  chat: '会话文本区距离',
  composer: '输入卡片距离',
  sidebar: '侧栏距离',
  bubble: '用户气泡距离',
  plugin: '插件前端跟随',
  smooth: '缓动平滑',
  unit: '%',
}

function Slider({ label, value, onChange, max = 10, step = 0.1 }) {
  return h('label', { style: { display: 'grid', gap: '4px', margin: '6px 0' } },
    h('span', null, `${label} ${Number(value).toFixed(1)}${LABELS.unit}`),
    h('input', {
      type: 'range',
      min: 0,
      max,
      step,
      value: Number(value) || 0,
      onChange: (event) => onChange(Number(event.target.value)),
    }),
  )
}

function Toggle({ label, checked, onChange }) {
  return h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center', margin: '6px 0' } },
    h('input', {
      type: 'checkbox',
      checked: checked === true,
      onChange: (event) => onChange(event.target.checked),
    }),
    h('span', null, label),
  )
}

function Section({ title, children }) {
  return h('section', { style: { margin: '10px 0' } },
    h('h4', { style: { margin: '0 0 4px' } }, title),
    children,
  )
}

function ParallaxPanel() {
  const [settings, setSettings] = useState(() => ({ ...current }))
  useEffect(() => subscribe(setSettings), [])
  const on = settings.parallaxEnabled === true
  const uiOn = on && settings.parallaxUi === true
  const pluginOn = on && settings.parallaxPlugin === true
  const slots = pluginOn ? discoveredGroups() : []
  return h('div', { style: { padding: '10px', display: 'grid', gap: '4px' } },
    h('h3', { style: { margin: '0 0 6px' } }, LABELS.title),
    h(Toggle, { label: LABELS.enabled, checked: on, onChange: (v) => updateSettings({ parallaxEnabled: v }) }),
    on && h(Section, { title: LABELS.background },
      h(Slider, {
        label: LABELS.bgDepth,
        value: settings.parallaxBg,
        onChange: (v) => updateSettings({ parallaxBg: v }),
      }),
      h(Toggle, { label: LABELS.mascot, checked: settings.parallaxMascot, onChange: (v) => updateSettings({ parallaxMascot: v }) }),
    ),
    on && h(Section, { title: '原生前端' },
      h(Toggle, { label: LABELS.ui, checked: settings.parallaxUi, onChange: (v) => updateSettings({ parallaxUi: v }) }),
      uiOn && h(Slider, { label: LABELS.chat, value: settings.parallaxUiChatDepth, onChange: (v) => updateSettings({ parallaxUiChatDepth: v }) }),
      uiOn && h(Slider, { label: LABELS.composer, value: settings.parallaxUiComposerDepth, onChange: (v) => updateSettings({ parallaxUiComposerDepth: v }) }),
      uiOn && h(Slider, { label: LABELS.sidebar, value: settings.parallaxUiSidebarDepth, onChange: (v) => updateSettings({ parallaxUiSidebarDepth: v }) }),
      uiOn && h(Slider, { label: LABELS.bubble, value: settings.parallaxUiBubbleDepth, onChange: (v) => updateSettings({ parallaxUiBubbleDepth: v }) }),
    ),
    on && h(Section, { title: '插件前端' },
      h(Toggle, { label: LABELS.plugin, checked: settings.parallaxPlugin, onChange: (v) => updateSettings({ parallaxPlugin: v }) }),
      pluginOn && (slots.length
        ? slots.map((slot) => h(Slider, {
          key: slot,
          label: slot,
          value: settings.parallaxPluginDepths && settings.parallaxPluginDepths[slot] !== undefined
            ? settings.parallaxPluginDepths[slot] : PLUGIN_DEFAULT,
          onChange: (v) => updateSettings({
            parallaxPluginDepths: { ...(settings.parallaxPluginDepths || {}), [slot]: v },
          }),
        }))
        : h('p', { style: { opacity: 0.7 } }, '还没认到别的插件注册的前端元素组。')),
    ),
    on && h(Slider, {
      label: LABELS.smooth,
      value: settings.parallaxSmooth,
      max: 98,
      step: 1,
      onChange: (v) => updateSettings({ parallaxSmooth: v }),
    }),
  )
}

/* ── plugin entry ─────────────────────────────────────────────────────────── */

export const inject = ['slots']

export function apply(ctx) {
  load()
  engine.sync()
  const disposes = []
  try {
    if (ctx && ctx.workbenchPanels && typeof ctx.workbenchPanels.register === 'function') {
      disposes.push(ctx.workbenchPanels.register({
        id: 'parallax',
        order: 70,
        edge: 'right',
        title: () => LABELS.title,
        component: ParallaxPanel,
      }))
    }
  } catch {
    /* the effect still runs without the settings panel */
  }
  return () => {
    for (const dispose of disposes.reverse()) {
      try { dispose() } catch { /* already gone */ }
    }
    stopEngine()
  }
}

export default engine

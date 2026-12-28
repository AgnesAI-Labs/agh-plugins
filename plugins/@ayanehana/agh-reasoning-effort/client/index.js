/**
 * agh-reasoning-effort — browser page module.
 *
 * The upstream slider sat in the composer model seat and only offered levels the
 * active model directory declared. AGH exposes no client model-directory API to
 * plugin pages, so this page shows the same control over an explicitly named
 * provider/model, reads the declaration from the plugin's own profile query
 * service, and copies the paste-ready block. The runner art keeps its
 * 16-frame sprite animation, drag acceleration and trail.
 */
import React from 'react'

export const FRAME_COUNT = 16
export const RUNNER_LOOP_MS = 720
export const RUNNER_DRAG_LOOP_MS = 420

const RUNNERS = ['deepseek', 'deepseek-winter', 'openai', 'claude', 'gemini', 'grok', 'kimi', 'glm', 'qwen', 'minimax']
const FAMILY_RULES = [
  ['deepseek', /deepseek/i], ['openai', /(gpt|openai|(^|\/)o[134](-|$))/i],
  ['claude', /(claude|anthropic)/i], ['gemini', /(gemini|google)/i],
  ['grok', /grok/i], ['kimi', /(kimi|moonshot)/i], ['glm', /(glm|chatglm|zhipu)/i],
  ['qwen', /(qwen|tongyi|qwq)/i], ['minimax', /(minimax|abab|hailuo)/i],
]
const THEMES = {
  deepseek: ['#4d6bfe', '#7aa2ff'], openai: ['#10a37f', '#5ce0b8'], claude: ['#d97757', '#f0b49b'],
  gemini: ['#4285f4', '#9b72cb'], grok: ['#111111', '#5a5a5a'], kimi: ['#6c5ce7', '#a29bfe'],
  glm: ['#2d9cdb', '#6fd3ff'], qwen: ['#7b3fe4', '#c084fc'], minimax: ['#ff7a45', '#ffb08a'],
}

const STRINGS = {
  en: {
    title: 'Reasoning effort', provider: 'Provider route', model: 'Model id',
    check: 'Read declaration', levels: 'Offered levels', copy: 'Copy YAML block',
    copied: 'Copied', copyFailed: 'Copy failed — select the block manually',
    loading: 'Reading declaration…', failed: 'Request failed', empty: 'No declaration yet.',
    missing: 'The directory declares no levels for this model.',
    mismatch: 'The directory declaration differs from this block.',
    matched: 'Known model in the knowledge base.', unknown: 'Unknown model: template block.',
    warn: 'This Aliyun MaaS endpoint rejects the developer role; keep supportsDeveloperRole off.',
    appearance: 'Character', size: 'Size',
  },
  'zh-CN': {
    title: '推理强度', provider: '提供方路由', model: '模型 ID',
    check: '读取声明', levels: '可选档位', copy: '复制 YAML 块',
    copied: '已复制', copyFailed: '复制失败，请手动选择该块',
    loading: '正在读取声明…', failed: '请求失败', empty: '尚未读取声明。',
    missing: '模型目录未为该模型声明档位。',
    mismatch: '目录声明与本块不一致。',
    matched: '知识库中已知的模型。', unknown: '未知模型：模板块。',
    warn: '该阿里云 MaaS 端点拒绝 developer 角色，请保持 supportsDeveloperRole 关闭。',
    appearance: '角色', size: '大小',
  },
}

function familyOf(value) {
  const text = String(value ?? '')
  for (const [family, rule] of FAMILY_RULES) if (rule.test(text)) return family
  return 'deepseek'
}

/** Module-relative sprite URL: the sheet is served next to this module. */
export function spriteUrl(runner) {
  const id = RUNNERS.includes(runner) ? runner : 'deepseek'
  return new URL(`./assets/runners/${id}.png`, import.meta.url).href
}

/** One frame of a horizontal 16-frame sheet, drawn by background positioning. */
export function frameStyle(runner, frame) {
  const index = Math.max(0, Math.min(FRAME_COUNT - 1, Math.round(frame)))
  return {
    backgroundImage: `url(${spriteUrl(runner)})`,
    backgroundSize: `${FRAME_COUNT * 100}% 100%`,
    backgroundPosition: `${(index / (FRAME_COUNT - 1)) * 100}% 0`,
    backgroundRepeat: 'no-repeat',
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const area = document.createElement('textarea')
      area.value = text
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      const ok = document.execCommand('copy')
      area.remove()
      return ok
    } catch {
      return false
    }
  }
}

export function apply(ctx, config) {
  const services = ctx.profile.services
  const entryId = config?.homeEntries?.[0]?.id ?? 'reasoning-effort'
  const h = React.createElement

  function EffortPage() {
    const locale = React.useSyncExternalStore(ctx.locale.subscribe, () => ctx.locale.locale)
    const t = STRINGS[locale] ?? STRINGS.en
    const [provider, setProvider] = React.useState('custom')
    const [model, setModel] = React.useState('glm-5.2')
    const [guide, setGuide] = React.useState(null)
    const [busy, setBusy] = React.useState(true)
    const [error, setError] = React.useState('')
    const [status, setStatus] = React.useState('')
    const [selected, setSelected] = React.useState(0)
    const [draft, setDraft] = React.useState(null)
    const [dragging, setDragging] = React.useState(false)
    const [frame, setFrame] = React.useState(0)
    const [size, setSize] = React.useState(100)
    const live = React.useRef(false)
    const draggingRef = React.useRef(false)
    const trackRef = React.useRef(null)
    const canvasRef = React.useRef(null)

    draggingRef.current = dragging

    const load = React.useCallback(async () => {
      setBusy(true)
      setError('')
      try {
        const result = await services.query('reasoning.effort.guide', { provider, model })
        if (!live.current) return
        setGuide(result)
        setSelected(0)
        setDraft(null)
      } catch (failure) {
        if (!live.current) return
        setError(failure instanceof Error ? failure.message : String(failure))
      } finally {
        if (live.current) setBusy(false)
      }
    }, [provider, model])

    React.useEffect(() => {
      live.current = true
      void load()
      return () => { live.current = false }
    }, [load])

    const levels = guide?.levels ?? []
    const shown = draft ?? levels[selected] ?? ''
    const family = familyOf(model)
    const runner = RUNNERS.includes(family) ? family : 'deepseek'

    // 16-frame loop: the sheet steps faster while a gesture is in flight.
    React.useEffect(() => {
      let handle = 0
      let start = Date.now()
      let last = -1
      const tick = () => {
        const step = draggingRef.current ? RUNNER_DRAG_LOOP_MS : RUNNER_LOOP_MS
        const next = Math.floor((Date.now() - start) / step) % FRAME_COUNT
        if (next !== last) {
          last = next
          setFrame(next)
        }
        handle = window.requestAnimationFrame(tick)
      }
      handle = window.requestAnimationFrame(tick)
      return () => window.cancelAnimationFrame(handle)
    }, [])

    // Particle trail behind the knob; skipped when no 2d context exists.
    React.useEffect(() => {
      const canvas = canvasRef.current
      const context = canvas?.getContext?.('2d')
      if (!canvas || !context) return
      const ratio = Math.min(window.devicePixelRatio || 1, 2)
      const width = Math.max(1, canvas.clientWidth || 1)
      const height = Math.max(1, canvas.clientHeight || 1)
      canvas.width = Math.round(width * ratio)
      canvas.height = Math.round(height * ratio)
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
      context.clearRect(0, 0, width, height)
      const origin = levels.length > 1 ? ((draft ?? levels[selected] ?? levels[0]) === undefined ? 0 : selected / (levels.length - 1)) * width : 0
      const [from, to] = THEMES[family] ?? THEMES.deepseek
      const sparks = dragging ? 16 : 8
      for (let i = 0; i < sparks; i += 1) {
        const travel = (i * 17 + frame * 9) % Math.max(30, origin + 40)
        const x = origin - travel
        if (x < -20) continue
        context.fillStyle = i % 2 === 0 ? from : to
        context.globalAlpha = Math.max(0.08, 0.6 - travel / Math.max(40, origin + 40))
        context.fillRect(x, (i * 7) % height, dragging ? 10 : 6, 1)
      }
      context.globalAlpha = 1
    }, [draft, selected, levels, family, dragging, frame])

    const indexAt = (clientX) => {
      const track = trackRef.current
      if (!track || levels.length < 2) return 0
      const bounds = track.getBoundingClientRect()
      if (!(bounds.width > 0)) return selected
      const ratio = Math.min(1, Math.max(0, (clientX - bounds.left) / bounds.width))
      return Math.round(ratio * (levels.length - 1))
    }

    const commit = (index) => {
      setSelected(index)
      setDraft(null)
    }

    function onPointerDown(event) {
      if (busy || levels.length < 2) return
      if (event.button !== undefined && event.button !== 0) return
      event.currentTarget.setPointerCapture?.(event.pointerId)
      setDragging(true)
      setDraft(levels[indexAt(event.clientX)])
    }
    function onPointerMove(event) {
      if (!dragging) return
      setDraft(levels[indexAt(event.clientX)])
    }
    function onPointerUp(event) {
      if (!dragging) return
      setDragging(false)
      event.currentTarget.releasePointerCapture?.(event.pointerId)
      commit(indexAt(event.clientX))
    }
    // A cancelled gesture is discarded: it must not select a level.
    function onPointerCancel(event) {
      if (!dragging) return
      setDragging(false)
      event.currentTarget.releasePointerCapture?.(event.pointerId)
      setDraft(null)
    }
    function onKeyDown(event) {
      if (levels.length < 2 || busy) return
      const step = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? 1
        : event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -1 : 0
      if (step === 0) return
      event.preventDefault()
      commit(Math.min(levels.length - 1, Math.max(0, selected + step)))
    }

    async function onCopy() {
      const ok = await copyText(String(guide?.snippet ?? ''))
      setStatus(ok ? t.copied : t.copyFailed)
    }

    const ratio = levels.length > 1 ? selected / (levels.length - 1) : 0
    const knobLeft = `calc(${Math.round(ratio * 100)}% - ${Math.round(9 * (size / 100))}px)`

    return h(
      'section',
      { className: 'are-page', 'data-family': family, 'aria-label': t.title },
      h('h1', null, t.title),
      h(
        'form',
        {
          className: 'are-form',
          onSubmit(event) {
            event.preventDefault()
            void load()
          },
        },
        h('label', null, t.provider, h('input', {
          value: provider, maxLength: 128, disabled: busy,
          onInput: (event) => setProvider(event.currentTarget.value),
        })),
        h('label', null, t.model, h('input', {
          value: model, maxLength: 256, disabled: busy,
          onInput: (event) => setModel(event.currentTarget.value),
        })),
        h('button', { type: 'submit', disabled: busy }, t.check),
      ),
      busy && h('p', { role: 'status' }, t.loading),
      error ? h('p', { role: 'alert' }, `${t.failed}: ${error}`) : null,
      guide
        ? h(
            'div',
            { className: 'are-body' },
            h('p', { className: 'are-note' }, guide.matched ? t.matched : t.unknown,
              guide.warning === 'developerRole' ? ` ${t.warn}` : ''),
            h(
              'div',
              { className: 'are-slider', style: { '--are-a': THEMES[family]?.[0] ?? '#4d6bfe', '--are-b': THEMES[family]?.[1] ?? '#7aa2ff' } },
              h('span', {
                className: 'are-sprite',
                'aria-hidden': 'true',
                'data-frame': frame,
                style: { ...frameStyle(runner, frame), width: `${Math.round(28 * (size / 100))}px`, height: `${Math.round(28 * (size / 100))}px` },
              }),
              h('div', {
                className: 'are-track', ref: trackRef, role: 'slider', tabIndex: 0,
                'aria-label': t.levels, 'aria-valuemin': 0, 'aria-valuemax': levels.length - 1,
                'aria-valuenow': selected, 'aria-valuetext': shown, 'aria-disabled': busy,
                onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onKeyDown,
              },
              h('span', { className: 'are-fill', style: { width: `${Math.round(ratio * 100)}%` } }),
              h('canvas', { ref: canvasRef, className: 'are-trail', 'aria-hidden': 'true' }),
              h('span', { className: 'are-knob', style: { left: knobLeft } })),
              h('div', { className: 'are-ticks', 'aria-hidden': 'true' },
                ...levels.map((level, index) => h('span', {
                  key: level, className: index === selected ? 'are-tick is-selected' : 'are-tick',
                  style: { left: `${levels.length > 1 ? (index / (levels.length - 1)) * 100 : 0}%` },
                }, '·'))),
            ),
            h('p', { className: 'are-value', role: 'status' }, shown),
            h('pre', { className: 'are-block' }, guide.snippet),
            h('button', { type: 'button', disabled: busy, onClick: () => void onCopy() }, t.copy),
            status ? h('p', { role: 'status' }, status) : null,
            h('label', { className: 'are-size' }, `${t.size} · ${size}%`,
              h('input', {
                type: 'range', min: 50, max: 125, step: 5, value: size,
                onInput: (event) => setSize(Number(event.currentTarget.value)),
              })),
          )
        : null,
    )
  }

  ctx.homeEntries.register({
    id: entryId,
    icon: 'plugin',
    titleKey: config?.homeEntries?.[0]?.navigation?.title ?? 'Reasoning effort',
    order: config?.homeEntries?.[0]?.navigation?.order ?? 50,
    placement: 'secondary',
    component: EffortPage,
  })
}

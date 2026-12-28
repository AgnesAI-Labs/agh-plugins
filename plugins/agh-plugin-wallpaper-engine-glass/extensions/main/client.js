/**
 * Liquid glass — browser half: the Glass panel.
 *
 * The source's Appearance "玻璃 UI" section let the user tune the glaze per surface, add
 * extra fogging selectors, drive the pointer-light optics and manage presets. AGH has no
 * Appearance tab owned by packages, so the same controls ship as a home entry.
 *
 * The recipe, optics math and persisted snapshot live in glass-panel-model.js, which is
 * covered by test/skin.test.mjs; this file is the React shell plus the DOM side effects.
 */

import React from 'react'
import {
  DEFAULTS,
  GLASS_PROPERTIES,
  MODES,
  PRESET_KEY,
  SURFACES,
  declarationsFor,
  glareOpacity,
  glareShape,
  lensFilterMarkup,
  lensOpacity,
  loadTuning,
  opticsAllowed,
  opticsEnabled,
  regionState,
  resolveInitialTuning,
  saveTuning,
} from './glass-panel-model.js'

export const inject = ['homeEntries']

const h = React.createElement
const SELECTOR_RE = /^[a-zA-Z0-9_\-\s.#>+~:[\]="'()*,|^$]{1,180}$/

function applyState(state, skin, regions) {
  const root = document.documentElement
  for (const [name, value] of Object.entries(declarationsFor(state, skin))) root.style.setProperty(name, value)
  for (const surface of SURFACES) {
    const element = document.querySelector('[data-agnes-region="' + surface + '"]')
    const region = regions[surface] || {}
    const mode = region.mode || 'inherit'
    if (!element) continue
    if (mode === 'inherit') {
      element.removeAttribute('data-glass-native')
      for (const name of GLASS_PROPERTIES) element.style.removeProperty(name)
    } else if (mode === 'native') {
      // The sheet skips a region carrying this attribute, so the host's own background applies.
      for (const name of GLASS_PROPERTIES) element.style.removeProperty(name)
      element.setAttribute('data-glass-native', '')
    } else if (mode === 'solid') {
      element.removeAttribute('data-glass-native')
      const solid = declarationsFor({ ...regionState(state, region), transparency: 0, blur: 0, sheen: 0 }, skin)
      for (const [name, value] of Object.entries(solid)) element.style.setProperty(name, value)
    } else {
      element.removeAttribute('data-glass-native')
      const own = regionState(state, region)
      for (const [name, value] of Object.entries(declarationsFor(own, skin))) element.style.setProperty(name, value)
    }
  }
}

function ensureOpticsSvg() {
  let svg = document.getElementById('glass-optics')
  if (!svg) {
    svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.id = 'glass-optics'
    svg.setAttribute('width', '0')
    svg.setAttribute('height', '0')
    svg.setAttribute('aria-hidden', 'true')
    svg.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden'
    document.body.appendChild(svg)
  }
  return svg
}

export function applyOptics(regions, optics, renderMode = 'hardware') {
  const svg = ensureOpticsSvg()
  const enabled = opticsAllowed(renderMode) ? SURFACES.filter((surface) => opticsEnabled(regions[surface])) : []
  svg.innerHTML = enabled.map((surface) => lensFilterMarkup(surface, optics.scale)).join('')
  for (const surface of SURFACES) {
    const element = document.querySelector('[data-agnes-region="' + surface + '"]')
    if (!element) continue
    let lens = element.querySelector('.glass-lens')
    if (!enabled.includes(surface) || glareOpacity(optics) === 0) {
      if (lens) lens.remove()
      continue
    }
    if (!lens) {
      lens = document.createElement('div')
      lens.className = 'glass-lens'
      lens.style.cssText = 'position:absolute;inset:0;pointer-events:none;border-radius:inherit;'
      if (getComputedStyle(element).position === 'static') element.style.position = 'relative'
      element.appendChild(lens)
    }
    lens.style.filter = 'url(#glass-lens-' + surface + ')'
    lens.style.opacity = String(lensOpacity(optics))
    lens.style.background = 'radial-gradient(' + glareShape(optics.shape) + ', rgba(255,255,255,0.30), rgba(255,255,255,0.06) 55%, transparent 75%)'
  }
}

function ensureGlare() {
  let glare = document.getElementById('glass-glare')
  if (!glare) {
    glare = document.createElement('div')
    glare.id = 'glass-glare'
    glare.style.cssText = 'position: fixed; inset: 0; pointer-events: none; z-index: 2147483000; opacity: 0; background: radial-gradient(220px circle at var(--glass-pointer-x, 50%) var(--glass-pointer-y, 50%), rgba(255,255,255,0.20), rgba(255,255,255,0.05) 45%, transparent 70%); transition: opacity 120ms linear;'
    document.body.appendChild(glare)
  }
  return glare
}

function readPresets() {
  try {
    const raw = window.localStorage.getItem(PRESET_KEY)
    const list = raw ? JSON.parse(raw) : []
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

function writePresets(list) {
  try {
    window.localStorage.setItem(PRESET_KEY, JSON.stringify(list.slice(0, 32)))
  } catch {}
}

function validSelector(selector) {
  return Boolean(selector) && SELECTOR_RE.test(selector) && !/[{};@]/.test(selector) && !selector.includes('url(')
}

export function applyExtraFog(text) {
  const selectors = String(text || '').split(/[\n,]/).map((value) => value.trim()).filter(Boolean)
  const accepted = selectors.filter(validSelector)
  const rejected = selectors.filter((selector) => !validSelector(selector))
  let tag = document.getElementById('glass-extra-fog')
  if (!tag) {
    tag = document.createElement('style')
    tag.id = 'glass-extra-fog'
    ;(document.head || document.documentElement).appendChild(tag)
  }
  tag.textContent = accepted.map((selector) => selector + '::before { content: ""; position: absolute; inset: 0; pointer-events: none; border-radius: inherit; backdrop-filter: blur(calc(var(--glass-blur) * 0.5)) saturate(1.6); background-image: linear-gradient(180deg, rgba(255,255,255,0.06), transparent 60%); }').join('\n')
  return { accepted, rejected }
}

export function detectSoftwareRenderer() {
  try {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl')
    if (!gl) return true
    const info = gl.getExtension('WEBGL_debug_renderer_info')
    const renderer = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : ''
    return /swiftshader|llvmpipe|softpipe|software|mesa offscreen/i.test(renderer)
  } catch {
    return false
  }
}

function recipeText(state, skin, surfaces) {
  const root = declarationsFor(state, skin)
  const overrides = SURFACES.filter((surface) => (surfaces[surface]?.mode || 'inherit') !== 'inherit').map((surface) => {
    const region = surfaces[surface]
    if (region.mode === 'custom') {
      const own = declarationsFor(regionState(state, region), skin)
      return `[data-agnes-region="${surface}"] { ${Object.entries(own).map(([name, value]) => `${name}: ${value};`).join(' ')} }`
    }
    if (region.mode === 'solid') {
      const solid = declarationsFor({ ...regionState(state, region), transparency: 0, blur: 0, sheen: 0 }, skin)
      return `[data-agnes-region="${surface}"] { ${Object.entries(solid).map(([name, value]) => `${name}: ${value};`).join(' ')} }`
    }
    return `/* ${surface}: host-native, the sheet skips it via [data-glass-native] */`
  })
  return [`:root {`, ...Object.entries(root).map(([name, value]) => `  ${name}: ${value};`), `}`, ...overrides].join('\n')
}

function presetBody(state, skin, regions) {
  return { schemaVersion: 1, skin, settings: state, surfaces: regions }
}

function validPreset(preset) {
  const issues = []
  if (!preset || typeof preset !== 'object') return ['preset must be an object']
  if (preset.schemaVersion !== 1) issues.push('schemaVersion must be 1')
  const settings = preset.settings || {}
  for (const key of ['transparency', 'fidelity']) if (settings[key] !== undefined && !(settings[key] >= 0 && settings[key] <= 100)) issues.push(key + ' must be within 0..100')
  if (settings.blur !== undefined && !(settings.blur >= 0 && settings.blur <= 40)) issues.push('blur must be within 0..40')
  if (settings.sheen !== undefined && !(settings.sheen >= 0 && settings.sheen <= 200)) issues.push('sheen must be within 0..200')
  if (settings.colorLight !== undefined && !/^#[0-9a-fA-F]{6}$/.test(settings.colorLight)) issues.push('colorLight must be a hex colour')
  if (preset.skin !== undefined && !['liquid-glass', 'liquid-glass-lowpower'].includes(preset.skin)) issues.push('unknown skin')
  for (const [surface, region] of Object.entries(preset.surfaces || {})) {
    if (!SURFACES.includes(surface)) issues.push('unknown surface ' + surface)
    if (region && region.mode !== undefined && !MODES.includes(region.mode)) issues.push('unknown mode for ' + surface)
  }
  return issues
}

function slider(key, label, min, max, state, setState) {
  return h('label', { key, style: { display: 'grid', gap: 4, margin: '6px 0' } }, [
    h('span', { key: 'l' }, `${label}: ${state[key]}`),
    h('input', { key: 'i', type: 'range', min, max, value: state[key], onChange: (event) => setState({ ...state, [key]: Number(event.target.value) }) }),
  ])
}

function color(key, label, state, setState) {
  return h('label', { key, style: { display: 'flex', gap: 8, alignItems: 'center', margin: '6px 0' } }, [
    h('span', { key: 'l' }, label),
    h('input', { key: 'i', type: 'color', value: state[key], onChange: (event) => setState({ ...state, [key]: event.target.value }) }),
  ])
}

export function GlassControls() {
  const restored = React.useMemo(() => loadTuning(), [])
  const initial = React.useMemo(() => resolveInitialTuning(restored, detectSoftwareRenderer()), [restored])
  const [state, setState] = React.useState(restored.settings)
  const [skin, setSkin] = React.useState(initial.skin)
  const [surfaces, setSurfaces] = React.useState(restored.surfaces)
  const [optics, setOptics] = React.useState(initial.optics ? restored.optics : { ...restored.optics, brightness: 0 })
  const [renderMode, setRenderMode] = React.useState(initial.renderMode)
  const [recipe, setRecipe] = React.useState('')
  const [extra, setExtra] = React.useState('')
  const [extraReport, setExtraReport] = React.useState(null)
  const [presets, setPresets] = React.useState([])
  const [draftName, setDraftName] = React.useState('')
  const [selectedPreset, setSelectedPreset] = React.useState('')
  const [pendingDelete, setPendingDelete] = React.useState('')
  const [importText, setImportText] = React.useState('')
  const [message, setMessage] = React.useState('')
  const [renderNote, setRenderNote] = React.useState('')
  const ready = React.useRef(false)

  React.useEffect(() => {
    applyState(state, skin, surfaces)
    if (ready.current) saveTuning(undefined, { settings: state, skin, surfaces, optics })
    ready.current = true
  }, [state, skin, surfaces, optics])

  React.useEffect(() => {
    applyOptics(optics.regions || {}, optics, renderMode)
    if (ready.current) saveTuning(undefined, { settings: state, skin, surfaces, optics })
  }, [optics, renderMode])

  React.useEffect(() => {
    setPresets(readPresets())
    setRenderNote(initial.note)
    setRenderMode(initial.renderMode)
  }, [initial])

  React.useEffect(() => {
    setExtraReport(applyExtraFog(extra))
  }, [extra])

  React.useEffect(() => {
    const glare = ensureGlare()
    glare.style.opacity = String(glareOpacity(optics))
    const move = (event) => {
      document.documentElement.style.setProperty('--glass-pointer-x', event.clientX + 'px')
      document.documentElement.style.setProperty('--glass-pointer-y', event.clientY + 'px')
    }
    window.addEventListener('pointermove', move)
    return () => window.removeEventListener('pointermove', move)
  }, [optics])

  const applyPreset = (preset) => {
    setState({ ...DEFAULTS, ...(preset.settings || {}) })
    setSkin(preset.skin || 'liquid-glass')
    setSurfaces(preset.surfaces || {})
  }

  const savePreset = () => {
    const name = draftName.trim()
    if (!name) return setMessage('请先给预设起名 / name the preset first')
    const next = presets.filter((preset) => preset.name !== name).concat([{ name, ...presetBody(state, skin, surfaces) }])
    writePresets(next)
    setPresets(next)
    setDraftName('')
    setMessage('已保存 / saved: ' + name)
  }

  const deletePreset = () => {
    if (!selectedPreset) return setMessage('未选择预设 / no preset selected')
    if (pendingDelete !== selectedPreset) {
      setPendingDelete(selectedPreset)
      return setMessage('再次点击删除以确认 / click delete again to confirm: ' + selectedPreset)
    }
    const next = presets.filter((preset) => preset.name !== selectedPreset)
    writePresets(next)
    setPresets(next)
    setPendingDelete('')
    setMessage('已删除 / deleted: ' + selectedPreset)
  }

  const importPreset = () => {
    try {
      const parsed = JSON.parse(importText)
      const issues = validPreset(parsed)
      if (issues.length > 0) return setMessage('导入失败 / invalid preset: ' + issues.join('; '))
      applyPreset(parsed)
      setMessage('已应用导入的预设 / imported preset applied')
    } catch (error) {
      setMessage('导入失败 / parse error: ' + (error && error.message ? error.message : String(error)))
    }
  }

  const updateRegion = (surface, patch) => setSurfaces({ ...surfaces, [surface]: { ...(surfaces[surface] || {}), ...patch } })
  const toggleOptics = (surface, checked) => setOptics({ ...optics, regions: { ...(optics.regions || {}), [surface]: checked } })

  return h('section', { style: { display: 'grid', gap: 8, maxWidth: 760, padding: 16 } }, [
    h('h2', { key: 't' }, '液态玻璃 / Liquid glass'),
    h('p', { key: 'd', style: { opacity: 0.75 } }, '调节釉层、透镜折射、逐面策略与预设；停用本行回到原生外观。' + (renderNote ? ' ' + renderNote : '')),
    slider('transparency', '透明度 / Transparency', 0, 100, state, setState),
    slider('blur', '模糊 / Blur (px)', 0, 40, state, setState),
    slider('sheen', '釉光 / Sheen (%)', 0, 200, state, setState),
    slider('fidelity', '保真度 / Fidelity (%)', 0, 100, state, setState),
    h('div', { key: 'optics', style: { display: 'grid', gap: 6 } }, [
      renderMode === 'software' ? h('small', { key: 'soft' }, '当前使用软件渲染，无法开启折射与追光。/ software rendering: refraction and glare are unavailable.') : null,
      h('label', { key: 'b', style: { display: 'grid', gap: 4 } }, [
        h('span', { key: 'l' }, '追光亮度 / Glare brightness: ' + optics.brightness),
        h('input', { key: 'i', type: 'range', min: 0, max: 100, value: optics.brightness, disabled: !opticsAllowed(renderMode), onChange: (event) => setOptics({ ...optics, brightness: Number(event.target.value) }) }),
      ]),
      h('label', { key: 's', style: { display: 'grid', gap: 4 } }, [
        h('span', { key: 'l' }, '折射强度 / Lens scale: ' + optics.scale),
        h('input', { key: 'i', type: 'range', min: 40, max: 200, value: optics.scale, onChange: (event) => setOptics({ ...optics, scale: Number(event.target.value) }) }),
      ]),
      h('label', { key: 'sh', style: { display: 'flex', gap: 8, alignItems: 'center' } }, [
        h('span', { key: 'l' }, '眩光形状 / Glare shape'),
        h('select', { key: 'i', value: optics.shape, onChange: (event) => setOptics({ ...optics, shape: event.target.value }) }, ['wide', 'circle', 'tall'].map((shape) => h('option', { key: shape, value: shape }, shape))),
      ]),
    ]),
    color('colorLight', '浅色釉 / Light tint', state, setState),
    color('colorDark', '深色釉 / Dark tint', state, setState),
    h('label', { key: 'k', style: { display: 'flex', gap: 8, alignItems: 'center' } }, [
      h('span', { key: 'l' }, '皮肤 / Skin'),
      h('select', { key: 's', value: skin, onChange: (event) => setSkin(event.target.value) }, ['liquid-glass', 'liquid-glass-lowpower'].map((id) => h('option', { key: id, value: id }, id))),
    ]),
    h('label', { key: 'extra', style: { display: 'grid', gap: 4, marginTop: 8 } }, [
      h('span', { key: 'l' }, '额外补雾化的选择器 / Extra fog selectors (one per line)'),
      h('textarea', { key: 'i', rows: 3, value: extra, onChange: (event) => setExtra(event.target.value) }),
    ]),
    extraReport ? h('small', { key: 'r' }, '生效 / accepted ' + extraReport.accepted.length + ', 拒绝 / rejected ' + extraReport.rejected.length) : null,
    h('fieldset', { key: 'f', style: { marginTop: 8 } }, [
      h('legend', { key: 'g' }, '逐面策略 / Per-surface policy'),
      ...SURFACES.map((surface) => {
        const region = surfaces[surface] || {}
        const custom = (region.mode || 'inherit') === 'custom'
        return h('div', { key: surface, style: { display: 'flex', gap: 8, alignItems: 'center', borderTop: '1px solid rgba(127,127,127,0.2)', padding: '4px 0', flexWrap: 'wrap' } }, [
          h('span', { key: 's', style: { minWidth: 140 } }, surface),
          h('select', { key: 'm', value: region.mode || 'inherit', onChange: (event) => updateRegion(surface, { mode: event.target.value }) }, MODES.map((mode) => h('option', { key: mode, value: mode }, mode))),
          h('span', { key: 't' }, '透明度'),
          h('input', { key: 'tr', type: 'number', min: 0, max: 100, value: region.transparency ?? state.transparency, disabled: !custom, onChange: (event) => updateRegion(surface, { transparency: Number(event.target.value) }) }),
          h('span', { key: 'b' }, '模糊'),
          h('input', { key: 'br', type: 'number', min: 0, max: 40, value: region.blur ?? state.blur, disabled: !custom, onChange: (event) => updateRegion(surface, { blur: Number(event.target.value) }) }),
          h('input', { key: 'lc', type: 'color', value: region.colorLight ?? state.colorLight, disabled: !custom, onChange: (event) => updateRegion(surface, { colorLight: event.target.value }) }),
          h('input', { key: 'dc', type: 'color', value: region.colorDark ?? state.colorDark, disabled: !custom, onChange: (event) => updateRegion(surface, { colorDark: event.target.value }) }),
          h('label', { key: 'opt', style: { display: 'flex', gap: 4, alignItems: 'center' } }, [
            h('input', { key: 'c', type: 'checkbox', checked: opticsEnabled((optics.regions || {})[surface]) && opticsAllowed(renderMode), disabled: !opticsAllowed(renderMode), onChange: (event) => toggleOptics(surface, event.target.checked) }),
            h('span', { key: 'l' }, '透镜'),
          ]),
        ])
      }),
    ]),
    h('fieldset', { key: 'p', style: { marginTop: 8 } }, [
      h('legend', { key: 'g' }, '预设 / Presets'),
      h('div', { key: 'row', style: { display: 'flex', gap: 8, flexWrap: 'wrap' } }, [
        h('input', { key: 'n', placeholder: '预设名称 / preset name', value: draftName, onChange: (event) => setDraftName(event.target.value) }),
        h('button', { key: 'save', onClick: savePreset }, '保存 / Save'),
        h('select', { key: 'list', value: selectedPreset, onChange: (event) => setSelectedPreset(event.target.value) }, [h('option', { key: 'none', value: '' }, '选择预设 / choose'), ...presets.map((preset) => h('option', { key: preset.name, value: preset.name }, preset.name))]),
        h('button', { key: 'apply', onClick: () => { const preset = presets.find((entry) => entry.name === selectedPreset); if (preset) applyPreset(preset); else setMessage('未选择预设 / no preset selected') } }, '应用 / Apply'),
        h('button', { key: 'del', onClick: deletePreset }, pendingDelete === selectedPreset && selectedPreset ? '确认删除 / Confirm delete' : '删除 / Delete'),
      ]),
      h('div', { key: 'io', style: { display: 'grid', gap: 4, marginTop: 6 } }, [
        h('textarea', { key: 'json', rows: 3, placeholder: '粘贴预设 JSON / paste preset JSON', value: importText, onChange: (event) => setImportText(event.target.value) }),
        h('div', { key: 'b', style: { display: 'flex', gap: 8 } }, [
          h('button', { key: 'import', onClick: importPreset }, '导入 / Import'),
          h('button', { key: 'export', onClick: () => setImportText(JSON.stringify(presetBody(state, skin, surfaces), null, 2)) }, '导出当前 / Export current'),
        ]),
      ]),
    ]),
    h('div', { key: 'a', style: { display: 'flex', gap: 8, marginTop: 8 } }, [
      h('button', { key: 'reset', onClick: () => { setState(DEFAULTS); setSurfaces({}); setSkin('liquid-glass'); setOptics({ brightness: 0, scale: 100, shape: 'wide', regions: {} }); setExtra('') } }, '重置 / Reset'),
      h('button', { key: 'copy', onClick: () => setRecipe(recipeText(state, skin, surfaces)) }, '生成配方 / Recipe'),
    ]),
    message ? h('small', { key: 'msg' }, message) : null,
    recipe ? h('textarea', { key: 'r', readOnly: true, value: recipe, rows: 10, style: { width: '100%' } }) : null,
  ])
}

export function apply(ctx) {
  ctx.homeEntries.register({ id: 'glass.controls', placement: 'secondary', component: GlassControls })
}

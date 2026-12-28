import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as entry from '../index.mjs'

const root = new URL('../', import.meta.url)
const read = (relative) => readFileSync(new URL(relative, root), 'utf8')
const pkg = JSON.parse(read('package.json'))
const descriptorPath = pkg.agnes.clientDescriptors[0].path
const descriptor = JSON.parse(read(descriptorPath))
const descriptorDir = new URL(descriptorPath.slice(0, descriptorPath.lastIndexOf('/') + 1), root)
const cssFor = (skin) => readFileSync(new URL(skin.css, descriptorDir), 'utf8')

function parseRules(css) {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = []
  let index = 0
  while (index < source.length) {
    const open = source.indexOf('{', index)
    if (open === -1) break
    const selector = source.slice(index, open).trim()
    let depth = 1
    let cursor = open + 1
    while (cursor < source.length) {
      const char = source[cursor]
      if (char === '{') depth += 1
      else if (char === '}') depth -= 1
      if (depth === 0) break
      cursor += 1
    }
    rules.push({ selector, body: source.slice(open + 1, cursor) })
    index = cursor + 1
  }
  return rules
}

function declarations(body) {
  const out = {}
  for (const declaration of body.split(';')) {
    const match = /^\s*(--[a-z-]+)\s*:\s*(.+?)\s*$/.exec(declaration)
    if (match) out[match[1]] = match[2]
  }
  return out
}

const selectorsOf = (selector) => selector.split(',').map((part) => part.trim()).filter(Boolean)

test('descriptor wiring and catalog coverage agree with the painted regions', () => {
  const rowIds = pkg.agnes.plugins.map((row) => row.id)
  for (const ref of pkg.agnes.clientDescriptors) assert.ok(rowIds.includes(ref.rowId))
  assert.deepEqual(entry.CATALOG.map((preset) => preset.id), descriptor.skins.map((skin) => skin.id))
  const painted = new Set()
  for (const skin of descriptor.skins) {
    for (const rule of parseRules(cssFor(skin))) {
      for (const selector of selectorsOf(rule.selector)) {
        const match = /data-agnes-region="([a-z-]+)"/.exec(selector)
        if (match && /background-color/.test(rule.body)) painted.add(match[1])
      }
    }
  }
  assert.deepEqual([...painted].sort(), Object.keys(entry.SURFACES).sort())
})

test('selectors are well formed and every region has a scoped light and dark rule with the reported mix', () => {
  const reference = entry.resolve({})
  for (const skin of descriptor.skins) {
    const rules = parseRules(cssFor(skin))
    for (const rule of rules) {
      for (const selector of selectorsOf(rule.selector)) {
        if (selector.includes(':root')) assert.equal(selector, ':root')
        if (selector.includes('.dark')) assert.ok(selector.startsWith('.dark '))
      }
    }
    assert.ok(cssFor(skin).includes(':not([data-glass-native])'), skin.id + ': regions cannot opt out to the host surface')
    for (const surface of reference.surfaces) {
      const light = rules.filter((rule) => selectorsOf(rule.selector).some((selector) => selector.startsWith('[data-agnes-region="' + surface.surface + '"]'))).map((rule) => rule.body).join(';')
      const dark = rules.filter((rule) => selectorsOf(rule.selector).some((selector) => selector.startsWith('.dark [data-agnes-region="' + surface.surface + '"]'))).map((rule) => rule.body).join(';')
      assert.ok(light.includes(surface.light), skin.id + ': ' + surface.surface + ' light mix')
      assert.ok(dark.includes(surface.dark), skin.id + ': ' + surface.surface + ' dark mix')
      assert.equal(light.includes(surface.dark), false)
      assert.equal(dark.includes(surface.light), false)
    }
  }
})

test('each sheet declares exactly the recipe its skin resolves, and reads every property', () => {
  for (const skin of descriptor.skins) {
    const css = cssFor(skin)
    const rootRule = parseRules(css).find((rule) => rule.selector === ':root')
    assert.deepEqual(declarations(rootRule.body), entry.resolve({}, skin.id).declarations, skin.id + ' :root drift')
    for (const name of Object.keys(declarations(rootRule.body))) assert.ok(css.includes('var(' + name), skin.id + ': ' + name + ' never read')
  }
})

test('fidelity multiplies the floor, not the alpha; per-surface modes change only their region', () => {
  const full = entry.resolve({ fidelity: 100 })
  const half = entry.resolve({ fidelity: 50 })
  assert.equal(half.declarations['--glass-alpha'], full.declarations['--glass-alpha'])
  assert.equal(half.declarations['--glass-floor-light'], '23%')
  assert.equal(half.declarations['--glass-floor-dark'], '30%')
  assert.equal(entry.resolve({ transparency: 100 }).declarations['--glass-alpha'], '0.1')

  const resolved = entry.resolve({ surfaces: { sidebar: { mode: 'custom', transparency: 100, blur: 4, fidelity: 0 } } })
  const sidebar = resolved.surfaces.find((surface) => surface.surface === 'sidebar')
  const other = resolved.surfaces.find((surface) => surface.surface === 'rightbar')
  assert.equal(sidebar.mode, 'custom')
  assert.equal(sidebar.declarations['--glass-alpha'], '0.1')
  assert.equal(sidebar.declarations['--glass-blur'], '4px')
  assert.equal(sidebar.declarations['--glass-floor-light'], '0%')
  assert.equal(other.mode, 'inherit')
  assert.equal(other.declarations['--glass-alpha'], full.declarations['--glass-alpha'])
  assert.match(resolved.css, /\[data-agnes-region="sidebar"\] \{ --glass-alpha: 0.1;/)
  assert.equal(resolved.css.includes('[data-agnes-region="rightbar"]'), false)

  const off = entry.resolve({ surfaces: { topbar: { mode: 'off' } } })
  const offTopbar = off.surfaces.find((surface) => surface.surface === 'topbar').declarations
  assert.equal(offTopbar['--glass-alpha'], '0.25', 'off is the most opaque setting on the curve, not the most transparent')
  assert.equal(offTopbar['--glass-blur'], '0px')
  assert.equal(offTopbar['--glass-sheen'], '0')
  assert.equal(offTopbar['--glass-floor-light'], '45%')
})

test('a resolved snapshot becomes an installable, parseable skin', async () => {
  const tools = new Map()
  let service
  entry.main.apply({ tools: { register: (tool) => tools.set(tool.name, tool) }, services: { register: (def) => { service = def } } })
  assert.deepEqual([...tools.keys()].sort(), ['glass_catalog', 'glass_extra_css', 'glass_preset', 'glass_resolve', 'glass_skin', 'glass_skin_save'])
  for (const tool of tools.values()) {
    if (tool.name === 'glass_skin_save') {
      assert.equal(tool.meta.isReadOnly, false)
      assert.equal(tool.meta.isDestructive, false)
      assert.equal(tool.meta.isConcurrencySafe, false)
      assert.equal(tool.meta.isOpenWorld, false)
      continue
    }
    assert.equal(tool.meta.isReadOnly, true)
    assert.equal(tool.meta.isDestructive, false)
    assert.equal(tool.meta.isConcurrencySafe, true)
    assert.equal(tool.meta.isOpenWorld, false)
    assert.equal(tool.parameters[Symbol.for('TypeBox.Kind')], 'Object')
  }

  const rendered = JSON.parse((await tools.get('glass_skin').execute({ surfaces: { sidebar: { mode: 'custom', transparency: 100 } } })).content[0].text)
  const file = Object.keys(rendered.files)[0]
  const css = rendered.files[file]
  assert.ok(css.length > 1000, 'base sheet must be carried into the rendered skin')
  const rules = parseRules(css)
  const override = rules.filter((rule) => rule.selector === '[data-agnes-region="sidebar"]').map((rule) => declarations(rule.body))
  const custom = override.find((entryDeclarations) => entryDeclarations['--glass-alpha'] === '0.1')
  assert.ok(custom, 'override rule for the customised sidebar must be present')
  assert.ok(rules.some((rule) => rule.selector === ':root'))
  assert.equal(rendered.descriptor.skins[0].css, './skins/liquid-glass.css')

  const globalOnly = JSON.parse((await tools.get('glass_skin').execute({ transparency: 100, blur: 4 })).content[0].text)
  const globalCss = Object.values(globalOnly.files)[0]
  const globalRoot = declarations(parseRules(globalCss).filter((rule) => rule.selector === ':root').pop().body)
  assert.equal(globalRoot['--glass-alpha'], '0.1')
  assert.equal(globalRoot['--glass-blur'], '4px')

  assert.equal((await tools.get('glass_skin_save').execute({ path: '../escape' }, { fs: { write: async () => {} } })).isError, true)
  assert.equal((await tools.get('glass_skin_save').execute({ path: 'a/../../b' }, { fs: { write: async () => {} } })).isError, true)
  const writes = []
  const saved = JSON.parse((await tools.get('glass_skin_save').execute({ transparency: 100, blur: 4 }, { fs: { write: async (path, content) => writes.push({ path, content }) } })).content[0].text)
  assert.deepEqual(saved.written.sort(), [
    'glass-skins/liquid-glass-custom/extensions/main/agnes.client.json',
    'glass-skins/liquid-glass-custom/extensions/main/skins/liquid-glass.css',
    'glass-skins/liquid-glass-custom/index.mjs',
    'glass-skins/liquid-glass-custom/package.json',
  ])
  const savedCss = writes.find((file) => file.path.endsWith('.css')).content
  assert.match(savedCss, /--glass-alpha: 0.1;/)
  const savedManifest = JSON.parse(writes.find((file) => file.path.endsWith('package.json')).content)
  assert.equal(savedManifest.agnes.clientDescriptors[0].rowId, savedManifest.agnes.plugins[0].id)
  const noFs = JSON.parse((await tools.get('glass_skin_save').execute({}, {})).content[0].text)
  assert.equal(Object.keys(noFs.files).length, 4)
  assert.equal(Object.keys(noFs.written).length, 0)

  const lowpower = JSON.parse((await tools.get('glass_skin').execute({ skin: 'liquid-glass-lowpower' })).content[0].text)
  assert.equal(lowpower.skin, 'liquid-glass-lowpower')
  const lowCss = Object.values(lowpower.files)[0]
  assert.equal(declarations(parseRules(lowCss).find((rule) => rule.selector === ':root').body)['--glass-alpha'], '0.55')

  assert.equal((await tools.get('glass_resolve').execute({ surfaces: { nowhere: { mode: 'off' } } })).isError, true)
  assert.equal((await tools.get('glass_resolve').execute({ colorLight: 'white' })).isError, true)
  assert.equal((await tools.get('glass_resolve').execute({ mode: 'dark' })).content[0].text.includes('"enabled": false'), true)
  assert.equal((await tools.get('glass_preset').execute({ action: 'validate', preset: { blur: 99 } })).isError, true)
  assert.equal((await tools.get('glass_preset').execute({ action: 'validate', preset: { skin: 'nope' } })).isError, true)
  assert.equal((await tools.get('glass_preset').execute({ action: 'validate', preset: { surfaces: { nowhere: { mode: 'custom' } } } })).isError, true)
  assert.equal((await tools.get('glass_preset').execute({ action: 'validate', preset: { surfaces: { sidebar: { mode: 'weird' } } } })).isError, true)

  const catalog = JSON.parse((await tools.get('glass_catalog').execute({})).content[0].text)
  assert.deepEqual(catalog.surfaces.sort(), Object.keys(entry.SURFACES).sort())
  assert.equal((await service.handler({}, {})).surfaces.length, Object.keys(entry.SURFACES).length)
})

test('the glass panel is wired through the client entry and its home entry', () => {
  const client = descriptor.client
  assert.ok(client, 'descriptor must declare a client runtime entry')
  assert.equal(client.entry, './client.js')
  assert.equal(client.homeEntries[0].id, 'glass.controls')
  assert.ok(['primary', 'secondary'].includes(client.homeEntries[0].placement))
  const source = readFileSync(new URL(client.entry, descriptorDir), 'utf8')
  assert.match(source, /homeEntries\.register\(\{ id: 'glass\.controls'/)
  assert.match(source, /export const inject = \['homeEntries'\]/)
  const modelSource = readFileSync(new URL('./glass-panel-model.js', descriptorDir), 'utf8')
  for (const property of ['--glass-alpha', '--glass-blur', '--glass-sheen', '--glass-floor-light', '--glass-floor-dark', '--glass-tint-light', '--glass-tint-dark']) {
    assert.ok(modelSource.includes(property), 'glass model never writes ' + property)
  }
  for (const surface of Object.keys(entry.SURFACES)) assert.ok(modelSource.includes("'" + surface + "'"), 'glass model omits ' + surface)
  assert.match(source, /documentElement/)
  assert.match(source, /setProperty\(/)
  assert.match(source, /export function apply/)
  for (const mode of ['inherit', 'custom', 'native', 'solid']) assert.ok(source.includes("'" + mode + "'"), 'panel omits mode ' + mode)
  assert.match(source, /setAttribute\('data-glass-native', ''\)/)
  assert.match(source, /removeAttribute\('data-glass-native'\)/)
  assert.match(source, /type: 'number'/)
  const native = entry.resolve({ surfaces: { sidebar: { mode: 'native' } } })
  assert.match(native.css, /data-glass-native/)
  assert.equal(entry.resolve({ surfaces: { sidebar: { mode: 'custom' } } }).surfaces[0].declarations['--glass-alpha'], undefined)
})

test('the declared tool schema accepts exactly the modes the code resolves', async () => {
  const tools = new Map()
  entry.main.apply({ tools: { register: (tool) => tools.set(tool.name, tool) }, services: { register() {} } })
  for (const name of ['glass_resolve', 'glass_skin', 'glass_skin_save']) {
    const schema = tools.get(name).parameters
    const modes = schema.properties.surfaces.properties.sidebar.properties.mode.anyOf.map((option) => option.const)
    assert.deepEqual(modes.sort(), ['custom', 'inherit', 'native', 'solid'], name + ' schema modes')
    for (const mode of modes) {
      const args = { surfaces: { sidebar: { mode, transparency: mode === 'custom' ? 40 : undefined } } }
      const ctx = { fs: { write: async () => {} } }
      const result = await tools.get(name).execute(args, ctx)
      assert.notEqual(result.isError, true, name + ' rejects schema-valid mode ' + mode + ': ' + result.content[0].text.slice(0, 80))
    }
  }
})

test('extra fogging, pointer light, presets and software-render detection are wired', () => {
  const source = readFileSync(new URL(descriptor.client.entry, descriptorDir), 'utf8')
  assert.match(source, /applyExtraFog/)
  assert.match(source, /api\.localStorage|localStorage/)
  assert.match(source, /detectSoftwareRenderer/)
  assert.match(source, /swiftshader\|llvmpipe|llvmpipe/)
  assert.match(source, /glass-glare/)
  assert.match(source, /presets\.find|readPresets/)
  assert.match(source, /Confirm delete|确认删除/)

  assert.deepEqual(entry.sanitizeExtraSelectors(['.card', 'a{color:red}', 'div > p', 'url(evil)']).valid, ['.card', 'div > p'])
  assert.equal(entry.sanitizeExtraSelectors(['a{color:red}']).rejected.length, 1)
  assert.match(entry.extraFogCss(['.card']), /::before/)
  const extraTool = new Map()
  entry.main.apply({ tools: { register: (tool) => extraTool.set(tool.name, tool) }, services: { register() {} } })
  return extraTool.get('glass_extra_css').execute({ selectors: ['.card', 'x;y'] }).then((result) => {
    const parsed = JSON.parse(result.content[0].text)
    assert.deepEqual(parsed.accepted, ['.card'])
    assert.deepEqual(parsed.rejected, ['x;y'])
    assert.match(parsed.css, /::before/)
  })
})

import * as model from '../extensions/main/glass-panel-model.js'

test('lens optics: boolean toggles enable a region and the filter markup is self-contained', () => {
  assert.equal(model.opticsEnabled(true), true)
  assert.equal(model.opticsEnabled({ optics: true }), true)
  assert.equal(model.opticsEnabled(false), false)
  assert.equal(model.opticsEnabled({}), false)

  const enabled = model.SURFACES.filter((surface) => model.opticsEnabled({ sidebar: true }[surface]))
  assert.deepEqual(enabled, ['sidebar'])

  const markup = model.lensFilterMarkup('sidebar', 100)
  assert.match(markup, /<filter id="glass-lens-sidebar"/)
  assert.match(markup, /feDisplacementMap/)
  assert.match(markup, /in2="map"/)
  assert.equal(markup.includes('href='), false, 'the displacement map must not depend on an external href')
  const small = model.lensFilterMarkup('sidebar', 40)
  const large = model.lensFilterMarkup('sidebar', 200)
  assert.notEqual(small, large)
})

test('glare opacity and shape take the optics object, never NaN', () => {
  assert.equal(model.glareOpacity({ brightness: 0 }), 0)
  assert.equal(model.glareOpacity({ brightness: 50 }), 0.5)
  assert.equal(model.glareOpacity({ brightness: 200 }), 1)
  assert.equal(Number.isNaN(model.glareOpacity({ brightness: 10, scale: 100 })), false)
  assert.match(model.glareShape('circle'), /circle/)
  assert.match(model.glareShape('tall'), /ellipse/)
  assert.match(model.glareShape('wide'), /ellipse/)
})

test('tuning persists through save/load, including optics and per-region policy', () => {
  const memory = new Map()
  const storage = { getItem: (key) => (memory.has(key) ? memory.get(key) : null), setItem: (key, value) => memory.set(key, value) }
  const snapshot = {
    settings: { ...model.DEFAULTS, transparency: 40, blur: 12, fidelity: 60 },
    skin: 'liquid-glass-lowpower',
    surfaces: { sidebar: { mode: 'custom', transparency: 90 }, topbar: { mode: 'native' } },
    optics: { brightness: 70, scale: 150, shape: 'circle', regions: { sidebar: true } },
  }
  assert.equal(model.saveTuning(storage, snapshot), true)
  const restored = model.loadTuning(storage)
  assert.equal(restored.settings.transparency, 40)
  assert.equal(restored.settings.blur, 12)
  assert.equal(restored.skin, 'liquid-glass-lowpower')
  assert.equal(restored.surfaces.sidebar.mode, 'custom')
  assert.equal(restored.surfaces.topbar.mode, 'native')
  assert.equal(restored.optics.brightness, 70)
  assert.equal(restored.optics.shape, 'circle')
  assert.equal(restored.optics.regions.sidebar, true)
  assert.deepEqual(model.loadTuning({ getItem: () => null, setItem: () => {} }).settings, model.DEFAULTS)
})

test('panel is wired to the shared model and restores before it writes', () => {
  const source = readFileSync(new URL(descriptor.client.entry, descriptorDir), 'utf8')
  assert.match(source, /from '\.\/glass-panel-model\.js'/)
  assert.match(source, /opticsEnabled/)
  assert.match(source, /glareOpacity\(optics\)/)
  assert.match(source, /loadTuning\(\)/)
  assert.match(source, /ready\.current/)
  assert.equal(source.includes("optics / 100"), false)
  assert.equal(source.includes("(regions[surface] || {}).optics"), false)
})

test('software rendering selects the low-power skin and disables the optics opt-in', () => {
  const empty = { getItem: () => null, setItem: () => {} }
  const saved = (() => {
    const memory = new Map()
    const storage = { getItem: (key) => (memory.has(key) ? memory.get(key) : null), setItem: (key, value) => memory.set(key, value) }
    model.saveTuning(storage, { settings: model.DEFAULTS, skin: 'liquid-glass', surfaces: {}, optics: { brightness: 40, scale: 100, shape: 'wide', regions: { sidebar: true } } })
    return model.loadTuning(storage)
  })()

  assert.equal(model.loadTuning(empty).saved, false)
  assert.equal(saved.saved, true)

  const freshSoftware = model.resolveInitialTuning(model.loadTuning(empty), true)
  assert.equal(freshSoftware.skin, 'liquid-glass-lowpower')
  assert.equal(freshSoftware.renderMode, 'software')
  assert.equal(freshSoftware.optics, false)
  assert.match(freshSoftware.note, /software|软件渲染/)

  const freshHardware = model.resolveInitialTuning(model.loadTuning(empty), false)
  assert.equal(freshHardware.skin, 'liquid-glass')
  assert.equal(model.opticsAllowed(freshHardware.renderMode), true)

  const savedSoftware = model.resolveInitialTuning(saved, true)
  assert.equal(savedSoftware.skin, 'liquid-glass')
  assert.equal(savedSoftware.optics, false)
  assert.equal(model.opticsAllowed(savedSoftware.renderMode), false)

  const savedHardware = model.resolveInitialTuning(saved, false)
  assert.equal(savedHardware.optics, true)

  const panel = readFileSync(new URL(descriptor.client.entry, descriptorDir), 'utf8')
  assert.match(panel, /resolveInitialTuning\(restored, detectSoftwareRenderer\(\)\)/)
  assert.equal(panel.includes('if (!restored.skin)'), false, 'the unreachable guard must be gone')
  assert.match(panel, /opticsAllowed\(renderMode\)/)
  assert.match(panel, /applyOptics\(optics\.regions \|\| \{\}, optics, renderMode\)/)
})

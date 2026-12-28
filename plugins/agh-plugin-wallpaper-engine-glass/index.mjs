/**
 * Liquid glass — host half.
 *
 * The source plugin resolves glaze variables per surface (glass.js `glassModeOf` /
 * `glassValue` over settingsWindow, conversation, leftSidebar, rightSidebar, titlebar,
 * floaters …), multiplies the readability floor by fidelity, and paints the result into
 * CSS custom properties. This module is that resolver plus the bits AGH can actually ship:
 *
 *   · `glass_resolve` returns the `:root` block and one override rule per surface. The
 *     shipped skins read exactly those properties (`var(--glass-alpha)`,
 *     `var(--glass-blur)`, `var(--glass-floor-light|dark)`, `var(--glass-tint-*)`), so an
 *     override rule emitted per region takes effect in that region and nowhere else.
 *   · `glass_skin` renders an installable skin (base sheet with the resolved overrides
 *     appended), which is the apply path for a preset: no dead JSON.
 *
 * Math parity with the source:
 *   · transparency curve: alpha = max(0.10, 0.25 - transparency/100 * 0.15)
 *   · fidelity multiplies the floor (floor = base * fidelity), never the alpha
 *   · floors: 0.45 light / 0.59 dark; sheen 0.10/0.03/0.05 light, 0.07/0.02/0.03 dark
 *   · per-surface mode: inherit (global), custom (own keys), off (solid, no sheen/blur)
 */
import { readFileSync } from 'node:fs'

export const READABILITY_FLOOR = { light: 0.45, dark: 0.59 }
export const SHEEN = { light: [0.1, 0.03, 0.05], dark: [0.07, 0.02, 0.03] }

// Painted regions -> the surface token each rule glazes. Mirrors both sheets one-to-one.
export const SURFACES = Object.freeze({
  sidebar: '--agnes-surface-glass-soft',
  rightbar: '--agnes-surface-glass-soft',
  'workbench-right': '--agnes-surface-glass-soft',
  topbar: '--agnes-surface-glass-soft',
  'workbench-bottom': '--agnes-surface-glass-soft',
  conversation: '--agnes-bg-app-content',
  transcript: '--agnes-bg-app-content',
  'composer-input': '--agnes-input-surface',
  dialog: '--agnes-surface-glass-soft',
  'settings-pane': '--agnes-surface-glass-soft',
  approval: '--agnes-surface-glass-soft',
})

// Per-skin glaze constants. Each sheet spells its own :root block from these.
export const SKIN_RECIPES = Object.freeze({
  'liquid-glass': { alphaBoost: 1, blurScale: 1 },
  'liquid-glass-lowpower': { alphaBoost: 2.2, blurScale: 0 },
})

export const DEFAULTS = Object.freeze({
  transparency: 0,
  blur: 20,
  colorLight: '#ffffff',
  colorDark: '#0d1524',
  sheen: 100,
  fidelity: 100,
})

export const CATALOG = Object.freeze([
  Object.freeze({ id: 'liquid-glass', name: '液态玻璃 / Liquid glass', css: './skins/liquid-glass.css', summary: 'Glazed translucent surfaces with lens blur, sheen highlights and the author readability floor.', fallback: false }),
  Object.freeze({ id: 'liquid-glass-lowpower', name: '液态玻璃（低功耗）/ Liquid glass (low power)', css: './skins/liquid-glass-lowpower.css', summary: 'Same glaze with denser tint and no backdrop blur, for software rendering or long battery sessions.', fallback: true }),
])

const Kind = Symbol.for('TypeBox.Kind')
const obj = (properties, required = [], extra = {}) => ({ [Kind]: 'Object', type: 'object', properties, required, additionalProperties: false, ...extra })
const looseObj = (properties, required = []) => ({ [Kind]: 'Object', type: 'object', properties, required, additionalProperties: true })
const number = (extra = {}) => ({ [Kind]: 'Number', type: 'number', ...extra })
const integer = (extra = {}) => ({ [Kind]: 'Integer', type: 'integer', ...extra })
const string = (extra = {}) => ({ [Kind]: 'String', type: 'string', ...extra })
const literal = (value) => ({ [Kind]: 'Literal', type: typeof value, const: value, enum: [value] })
const union = (...anyOf) => ({ [Kind]: 'Union', anyOf })
const hexColor = (fallback) => string({ pattern: '^#[0-9a-fA-F]{6}$', default: fallback })

const META = Object.freeze({ isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false })
const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] })
const failure = (message) => ({ content: [{ type: 'text', text: message }], isError: true })
const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const MODES = ['inherit', 'custom', 'native', 'solid']

export function surfaceAlpha(transparency) {
  return Math.max(0.1, 0.25 - (clamp(Number(transparency) || 0, 0, 100) / 100) * 0.15)
}

export function hexToRgb(hex) {
  const match = /^#?([0-9a-fA-F]{6})$/.exec(String(hex || ''))
  return match ? [0, 2, 4].map((index) => parseInt(match[1].slice(index, index + 2), 16)) : null
}

export function recipeFor(skinId) {
  return SKIN_RECIPES[skinId] || SKIN_RECIPES['liquid-glass']
}

/** Resolve one surface: the mode decides whether its own keys or the global ones are read. */
export function resolveSurface(skinId, surface, globals, override = {}) {
  const recipe = recipeFor(skinId)
  // 'off' is the source-sheet name for the solid (no frost) setting; keep it as an alias.
  const requested = override.mode === 'off' ? 'solid' : override.mode
  const mode = MODES.includes(requested) ? requested : 'inherit'
  const token = SURFACES[surface]
  if (!token) return null
  if (mode === 'native') {
    // Host-native policy: the region keeps its own background, no glaze and no lens pass.
    return {
      surface, token, mode,
      declarations: {},
      // The sheets skip this region while it carries data-glass-native, so the host's own
      // background rule applies again instead of a revert that would discard it.
      css: `[data-agnes-region="${surface}"][data-glass-native] { /* host-native surface */ }`,
    }
  }
  if (mode === 'solid') {
    // Source semantics: off = transparency 0 / blur 0, i.e. the most opaque setting on the
    // curve, with no sheen and no lens blur. The floor stays on the surface.
    const fidelity = clamp(Number(override.fidelity ?? globals.fidelity), 0, 100) / 100
    const declarations = {
      '--glass-alpha': String(Number((surfaceAlpha(0) * recipe.alphaBoost).toFixed(3))),
      '--glass-blur': '0px',
      '--glass-sheen': '0',
      '--glass-floor-light': `${Math.round(READABILITY_FLOOR.light * fidelity * 100)}%`,
      '--glass-floor-dark': `${Math.round(READABILITY_FLOOR.dark * fidelity * 100)}%`,
      '--glass-tint-light': hexToRgb(globals.colorLight) ? globals.colorLight : DEFAULTS.colorLight,
      '--glass-tint-dark': hexToRgb(globals.colorDark) ? globals.colorDark : DEFAULTS.colorDark,
    }
    return {
      surface, token, mode, declarations,
      css: `[data-agnes-region="${surface}"] { ${Object.entries(declarations).map(([name, value]) => `${name}: ${value};`).join(' ')} }`,
    }
  }
  const own = mode === 'custom' ? override : {}
  // 'custom' must actually carry its own keys, otherwise it would silently equal 'inherit'.
  if (mode === 'custom' && !['transparency', 'blur', 'colorLight', 'colorDark', 'sheen', 'fidelity'].some((key) => own[key] !== undefined && own[key] !== null && own[key] !== '')) {
    return { surface, token, mode, declarations: {}, css: '', invalid: 'custom mode needs at least one of transparency, blur, colorLight, colorDark, sheen or fidelity' }
  }
  const read = (key) => (own[key] !== undefined && own[key] !== null && own[key] !== '' ? own[key] : globals[key])
  const transparency = clamp(Number(read('transparency')), 0, 100)
  const fidelity = clamp(Number(read('fidelity')), 0, 100) / 100
  const blur = clamp(Number(read('blur')), 0, 40) * recipe.blurScale
  const colorLight = hexToRgb(read('colorLight')) ? read('colorLight') : globals.colorLight
  const colorDark = hexToRgb(read('colorDark')) ? read('colorDark') : globals.colorDark
  const sheen = clamp(Number(read('sheen')), 0, 200) / 100
  const alpha = Number((surfaceAlpha(transparency) * recipe.alphaBoost).toFixed(3))
  const declarations = {
    '--glass-alpha': String(alpha),
    '--glass-blur': `${Number(blur.toFixed(2))}px`,
    '--glass-sheen': String(sheen),
    '--glass-floor-light': `${Math.round(READABILITY_FLOOR.light * fidelity * 100)}%`,
    '--glass-floor-dark': `${Math.round(READABILITY_FLOOR.dark * fidelity * 100)}%`,
    '--glass-tint-light': colorLight,
    '--glass-tint-dark': colorDark,
  }
  return {
    surface, token, mode, declarations,
    css: `[data-agnes-region="${surface}"] { ${Object.entries(declarations).map(([name, value]) => `${name}: ${value};`).join(' ')} }`,
  }
}

export function mix(theme, token) {
  // The exact string both sheets spell: floor under a tinted glaze at the local alpha.
  return `color-mix(in srgb, var(--agnes-bg-page) var(--glass-floor-${theme}), color-mix(in srgb, var(--glass-tint-${theme}) calc(var(--glass-alpha) * 100%), var(${token})))`
}

export function resolve(selection = {}, skinId = 'liquid-glass') {
  const skin = SKIN_RECIPES[skinId] ? skinId : 'liquid-glass'
  const mode = selection.mode === 'light' || selection.mode === 'dark' ? selection.mode : 'glass'
  if (mode !== 'glass') {
    return { enabled: false, skin, mode, reason: 'Explicit light/dark mode turns the glass recipe off; the host renders its native theme.' }
  }
  const globals = {
    transparency: clamp(Number(selection.transparency ?? DEFAULTS.transparency), 0, 100),
    blur: clamp(Number(selection.blur ?? DEFAULTS.blur), 0, 40),
    sheen: clamp(Number(selection.sheen ?? DEFAULTS.sheen), 0, 200),
    fidelity: clamp(Number(selection.fidelity ?? DEFAULTS.fidelity), 0, 100),
    colorLight: hexToRgb(selection.colorLight) ? selection.colorLight : DEFAULTS.colorLight,
    colorDark: hexToRgb(selection.colorDark) ? selection.colorDark : DEFAULTS.colorDark,
  }
  const overrides = selection.surfaces && typeof selection.surfaces === 'object' ? selection.surfaces : {}
  const base = resolveSurface(skin, 'sidebar', globals, {}).declarations
  const surfaces = Object.keys(SURFACES).map((surface) => resolveSurface(skin, surface, globals, overrides[surface] || {}))
  const overridden = surfaces.filter((entry) => entry.mode !== 'inherit' && entry.css)
  const root = [':root {', ...Object.entries(base).map(([name, value]) => `  ${name}: ${value};`), '}'].join('\n')
  return {
    enabled: true,
    skin,
    mode,
    globals,
    declarations: base,
    css: [root, ...overridden.map((entry) => entry.css)].join('\n'),
    surfaces: surfaces.map((entry) => ({
      surface: entry.surface,
      token: entry.token,
      mode: entry.mode,
      light: mix('light', entry.token),
      dark: mix('dark', entry.token),
      declarations: entry.declarations,
      invalid: entry.invalid,
    })),
    sheenTriple: {
      light: SHEEN.light.map((value) => Number((value * (globals.sheen / 100)).toFixed(3))),
      dark: SHEEN.dark.map((value) => Number((value * (globals.sheen / 100)).toFixed(3))),
    },
  }
}

const SELECTOR_RE = /^[a-zA-Z0-9_\-\s.#>+~:[\]="'()*,|^$]{1,180}$/

export function sanitizeExtraSelectors(input) {
  const list = Array.isArray(input) ? input : []
  const valid = []
  const rejected = []
  for (const raw of list.slice(0, 32)) {
    const selector = String(raw || '').trim()
    if (!selector || !SELECTOR_RE.test(selector) || /[{};@]/.test(selector) || selector.includes('url(')) rejected.push(selector)
    else valid.push(selector)
  }
  return { valid, rejected }
}

export function extraFogCss(input, blurScale = 0.5) {
  const tag = (selector) => selector.replace(/[^a-zA-Z0-9_-]/g, '_')
  return sanitizeExtraSelectors(input).valid.map((selector) => '[data-glass-extra="' + tag(selector) + '"]::before { content: ""; position: absolute; inset: 0; pointer-events: none; border-radius: inherit; backdrop-filter: blur(calc(var(--glass-blur) * ' + blurScale + ')) saturate(1.6); background-image: linear-gradient(180deg, rgba(255, 255, 255, 0.06), transparent 60%); }').join('\n')
}

const surfaceOption = looseObj({
  mode: union(literal('inherit'), literal('custom'), literal('native'), literal('solid')),
  transparency: integer({ minimum: 0, maximum: 100 }),
  blur: number({ minimum: 0, maximum: 40 }),
  colorLight: hexColor(DEFAULTS.colorLight),
  colorDark: hexColor(DEFAULTS.colorDark),
  sheen: integer({ minimum: 0, maximum: 200 }),
  fidelity: integer({ minimum: 0, maximum: 100 }),
})

const recipeParameters = {
  transparency: integer({ minimum: 0, maximum: 100 }),
  blur: number({ minimum: 0, maximum: 40 }),
  colorLight: hexColor(DEFAULTS.colorLight),
  colorDark: hexColor(DEFAULTS.colorDark),
  sheen: integer({ minimum: 0, maximum: 200 }),
  fidelity: integer({ minimum: 0, maximum: 100 }),
  mode: union(literal('glass'), literal('light'), literal('dark')),
  skin: union(...Object.keys(SKIN_RECIPES).map((id) => literal(id))),
  surfaces: looseObj(Object.fromEntries(Object.keys(SURFACES).map((surface) => [surface, surfaceOption]))),
}

function baseCssText(cssName) {
  try {
    return readFileSync(new URL('./extensions/main/skins/' + cssName, import.meta.url), 'utf8')
  } catch {
    return ''
  }
}

export const main = {
  inject: ['tools', 'services'],
  apply(ctx) {
    ctx.tools.register({
      name: 'glass_catalog',
      description: 'List the liquid-glass skins, painted regions, tunable parameters, defaults and readability floor.',
      parameters: obj({}),
      meta: META,
      async execute() {
        return text({
          presets: CATALOG,
          surfaces: Object.keys(SURFACES),
          parameters: {
            transparency: { min: 0, max: 100, default: DEFAULTS.transparency, note: 'Higher = more transparent (alpha 0.25 to 0.10).' },
            blur: { min: 0, max: 40, default: DEFAULTS.blur, unit: 'px', note: 'Scaled by the skin: the low-power skin paints no blur.' },
            colorLight: { default: DEFAULTS.colorLight },
            colorDark: { default: DEFAULTS.colorDark },
            sheen: { min: 0, max: 200, default: DEFAULTS.sheen, unit: '%' },
            fidelity: { min: 0, max: 100, default: DEFAULTS.fidelity, note: 'Multiplies the readability floor (0.45/0.59); it does not change alpha.' },
            mode: { values: ['glass', 'light', 'dark'], default: 'glass' },
            surfaces: { modes: MODES, note: 'Per region: inherit reads the global keys, custom reads its own, off paints a solid surface.' },
          },
          readabilityFloor: READABILITY_FLOOR,
          skinRecipes: SKIN_RECIPES,
          customProperties: ['--glass-alpha', '--glass-blur', '--glass-sheen', '--glass-floor-light', '--glass-floor-dark', '--glass-tint-light', '--glass-tint-dark'],
        })
      },
    })

    ctx.tools.register({
      name: 'glass_resolve',
      description: 'Resolve the liquid-glass custom properties and per-surface override rules for a settings snapshot.',
      parameters: obj(recipeParameters),
      meta: META,
      async execute(input = {}) {
        for (const key of ['colorLight', 'colorDark']) {
          if (input[key] !== undefined && !hexToRgb(input[key])) return failure(key + ' must be a 6-digit hex colour')
        }
        for (const [surface, option] of Object.entries(input.surfaces || {})) {
          if (!SURFACES[surface]) return failure('unknown surface "' + surface + '"')
          if (option && option.mode !== undefined && !MODES.includes(option.mode) && option.mode !== 'off') return failure('unknown mode "' + option.mode + '" for ' + surface)
          if (option && (option.mode === 'custom' || option.mode === undefined)) {
            const own = ['transparency', 'blur', 'colorLight', 'colorDark', 'sheen', 'fidelity']
            if (option.mode === 'custom' && !own.some((key) => option[key] !== undefined)) return failure('surface "' + surface + '": custom mode needs at least one of ' + own.join(', '))
          }
        }
        return text(resolve(input, input.skin))
      },
    })

    ctx.tools.register({
      name: 'glass_preset',
      description: 'Export a liquid-glass preset snapshot or validate one before applying it.',
      parameters: obj({ action: union(literal('export'), literal('validate')), preset: looseObj(recipeParameters) }, ['action']),
      meta: META,
      async execute(input = {}) {
        if (input.action === 'export') {
          return text({ schemaVersion: 1, skin: 'liquid-glass', settings: { ...DEFAULTS }, resolved: resolve({}) })
        }
        const preset = input.preset || {}
        const issues = []
        if (preset.skin !== undefined && !SKIN_RECIPES[preset.skin]) issues.push('unknown skin "' + preset.skin + '"')
        for (const [surface, option] of Object.entries(preset.surfaces || {})) {
          if (!SURFACES[surface]) issues.push('unknown surface "' + surface + '"')
          else if (option && option.mode !== undefined && !MODES.includes(option.mode)) issues.push('unknown mode "' + option.mode + '" for ' + surface)
          else if (option && option.transparency !== undefined && !(option.transparency >= 0 && option.transparency <= 100)) issues.push('surface ' + surface + ': transparency must be within 0..100')
        }
        if (preset.transparency !== undefined && !(preset.transparency >= 0 && preset.transparency <= 100)) issues.push('transparency must be within 0..100')
        if (preset.blur !== undefined && !(preset.blur >= 0 && preset.blur <= 40)) issues.push('blur must be within 0..40')
        if (preset.sheen !== undefined && !(preset.sheen >= 0 && preset.sheen <= 200)) issues.push('sheen must be within 0..200')
        if (preset.fidelity !== undefined && !(preset.fidelity >= 0 && preset.fidelity <= 100)) issues.push('fidelity must be within 0..100')
        for (const key of ['colorLight', 'colorDark']) if (preset[key] !== undefined && !hexToRgb(preset[key])) issues.push(key + ' must be a 6-digit hex colour')
        if (input.preset === undefined) issues.push('preset is required for validate')
        if (issues.length > 0) return failure('Invalid preset: ' + issues.join('; '))
        return text({ ok: true, settings: { ...DEFAULTS, ...preset }, resolved: resolve(preset, preset.skin) })
      },
    })

    ctx.tools.register({
      name: 'glass_extra_css',
      description: 'Validate user-named extra selectors and return the fog rules that blur them like the rest of the glass.',
      parameters: obj({
        selectors: { [Kind]: 'Array', type: 'array', items: string({ maxLength: 180 }), maxItems: 32 },
        blurScale: number({ minimum: 0.1, maximum: 2, default: 0.5 }),
      }),
      meta: META,
      async execute(input = {}) {
        const checked = sanitizeExtraSelectors(input.selectors)
        return text({ accepted: checked.valid, rejected: checked.rejected, css: extraFogCss(checked.valid, Number(input.blurScale || 0.5)), note: 'Add data-glass-extra to the chosen element; the client panel does this for you.' })
      },
    })

    ctx.tools.register({
      name: 'glass_skin',
      description: 'Render an installable liquid-glass skin for a settings snapshot: base sheet plus the resolved override rules.',
      parameters: obj(recipeParameters),
      meta: META,
      async execute(input = {}) {
        const resolved = resolve(input, input.skin)
        if (resolved.enabled === false) return failure('Glass is off in explicit light/dark mode, so there is no skin to render.')
        const skin = resolved.skin
        const entry = CATALOG.find((preset) => preset.id === skin)
        const cssName = skin === 'liquid-glass-lowpower' ? 'liquid-glass-lowpower.css' : 'liquid-glass.css'
        const baseCss = baseCssText(cssName)
        const suffix = '\n/* resolved recipe for this snapshot */\n' + resolved.css + '\n'
        return text({
          skin,
          descriptor: { skins: [{ id: skin + '-custom', name: (entry ? entry.name : skin) + ' (custom)', css: './skins/' + cssName, tokens: {} }] },
          files: { ['extensions/main/skins/' + cssName]: baseCss + suffix },
          css: resolved.css,
        })
      },
    })

    ctx.tools.register({
      name: 'glass_skin_save',
      description: 'Write a rendered liquid-glass skin (package, descriptor, CSS with the resolved recipe) into the workspace; without a workspace filesystem the same files are returned as text.',
      parameters: obj({
        ...recipeParameters,
        path: string({ minLength: 1, maxLength: 120, pattern: '^[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*$', default: 'glass-skins/liquid-glass-custom' }),
      }),
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
      async execute(input = {}, ctx = {}) {
        const resolved = resolve(input, input.skin)
        if (resolved.enabled === false) return failure('Glass is off in explicit light/dark mode, so there is no skin to write.')
        const canWrite = Boolean(ctx.fs && typeof ctx.fs.write === 'function')
        const skin = resolved.skin
        const entry = CATALOG.find((preset) => preset.id === skin)
        const cssName = skin === 'liquid-glass-lowpower' ? 'liquid-glass-lowpower.css' : 'liquid-glass.css'
        const candidatePath = String(input.path || 'glass-skins/' + skin + '-custom').replace(/^\/+|\/+$/g, '')
        const segments = candidatePath.split('/')
        if (segments.some((segment) => segment === '' || segment === '.' || segment === '..' || segment.length > 64)) {
          return failure('path must be a relative folder inside the workspace, without "." or ".." segments')
        }
        const dir = segments.join('/')
        const packageName = 'glass-' + skin + '-custom'
        const rowId = 'ext:' + skin + '-custom/main'
        const manifest = {
          name: packageName,
          version: '1.0.0',
          type: 'module',
          license: 'MIT',
          exports: './index.mjs',
          agnes: {
            plugins: [{ id: rowId, export: 'main', apiRange: '^5.0.0', capabilities: { ui: true }, metadata: { displayName: (entry ? entry.name : skin) + ' (custom)', summary: 'Liquid glass skin rendered from a settings snapshot.', description: 'Liquid glass skin rendered from a settings snapshot.' } }],
            clientDescriptors: [{ rowId, path: './extensions/main/agnes.client.json' }],
            provides: ['ui'],
          },
        }
        const descriptor = { skins: [{ id: skin + '-custom', name: (entry ? entry.name : skin) + ' (custom)', css: './skins/' + cssName, tokens: {} }] }
        const files = {
          [dir + '/package.json']: JSON.stringify(manifest, null, 2) + '\n',
          [dir + '/index.mjs']: "export const main = { apply() {} }\n",
          [dir + '/extensions/main/agnes.client.json']: JSON.stringify(descriptor, null, 2) + '\n',
          [dir + '/extensions/main/skins/' + cssName]: baseCssText(cssName) + '\n/* resolved recipe for this snapshot */\n' + resolved.css + '\n',
        }
        if (!canWrite) {
          // No workspace filesystem in this invocation: return the same package as text.
          return text({ skin, path: dir, written: {}, files, recipe: resolved.declarations, next: 'No workspace filesystem was available, so the files are returned here; save them under ' + dir + ' and install the folder as an AGH package.' })
        }
        try {
          for (const [relative, content] of Object.entries(files)) await ctx.fs.write(relative, content)
        } catch (error) {
          return failure('Failed to write the rendered skin: ' + (error && error.message ? error.message : String(error)))
        }
        return text({ skin, path: dir, written: Object.keys(files), recipe: resolved.declarations, next: 'Install the folder as an AGH package, enable it, then tune or confirm it in the Liquid glass home entry.' })
      },
    })

    ctx.services.register({
      name: 'wallpaperengineglass.catalog',
      kind: 'query',
      scope: 'profile',
      inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
      outputSchema: { type: 'object', additionalProperties: true },
      timeoutMs: 5000,
      maxResultBytes: 65536,
      async handler() {
        return { row: 'glass', enabled: true, readabilityFloor: READABILITY_FLOOR, presets: CATALOG.map((preset) => ({ ...preset })), surfaces: Object.keys(SURFACES) }
      },
    })
  },
}

export default main

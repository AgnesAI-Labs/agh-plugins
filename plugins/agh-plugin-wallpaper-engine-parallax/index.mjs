/**
 * Wallpaper engine parallax — host half.
 *
 * The behaviour itself lives in the browser half (`src/client.js`): a pointer
 * listener plus a rAF loop that eases every layer toward its target and writes
 * `translate` (or `left`/`top` for the sidebar and the composer) each frame.
 * This half exposes the same arithmetic as a read-only tool so the numbers can
 * be inspected and tested without a browser, and it keeps the defaults, the
 * clamping and the switch rules in one documented place.
 *
 *   max displacement of a layer = pct% of the screen diagonal
 *   offset(axis) = -1 * (pointer(axis) - centre(axis)) * pct / 50
 *
 * The divisor 50 is what makes the definition hold: a pointer in a screen corner
 * sits (diagonal / 2) away from the centre, so |offset| = pct/50 * d/2 =
 * pct/100 * d.
 */

// Schemas are built inline so the parameters keep the `TypeBox.Kind` symbol the
// host needs, without adding a runtime dependency to this package.
const Kind = Symbol.for('TypeBox.Kind')

function obj(properties, extra = {}) {
  return { [Kind]: 'Object', type: 'object', properties, ...extra }
}

const PREFIX = '[wallpaper-engine-parallax]'

const BG_MIN = 0
const BG_MAX = 10
const SMOOTH_MIN = 0
const SMOOTH_MAX = 98
/** Source defaults (`PARALLAX_*` in the reference implementation). */
const BG_DEFAULT = 1
const SMOOTH_DEFAULT = 85
const GROUP_DEPTH_MIN = 0
const GROUP_DEPTH_MAX = 10
const GROUP_CHAT_DEFAULT = 1.2
const GROUP_COMPOSER_DEFAULT = 1.8
const GROUP_SIDEBAR_DEFAULT = 1.6
const GROUP_BUBBLE_DEFAULT = 1.4
/** A plugin group with no stored entry participates with this percentage. */
const PLUGIN_DEFAULT = 1
/** Divisor that turns a percentage into an offset factor. */
const STEP_DIVISOR = 50
/** -1 = symmetric about the screen centre. */
const DIRECTION = -1

function clamp(value, min, max, fallback) {
  const n = Number(value)
  if (value === null || value === undefined || value === '' || !Number.isFinite(n)) return fallback
  if (n <= min) return min
  if (n >= max) return max
  return n
}

/** Plugin-group depth: own keys only, clamped, never rounded. */
function pluginDepth(map, slot) {
  if (!map || typeof map !== 'object') return PLUGIN_DEFAULT
  const own = Object.prototype.hasOwnProperty.call(map, slot) ? map[slot] : undefined
  return clamp(own, GROUP_DEPTH_MIN, GROUP_DEPTH_MAX, PLUGIN_DEFAULT)
}

/** Settings snapshot with the source defaults, switches and clamps applied. */
function readSettings(input) {
  const settings = input && typeof input === 'object' ? input : {}
  const depths = settings.parallaxPluginDepths && typeof settings.parallaxPluginDepths === 'object' &&
    !Array.isArray(settings.parallaxPluginDepths) ? settings.parallaxPluginDepths : {}
  return {
    on: settings.parallaxEnabled === true,
    bg: clamp(settings.parallaxBg, BG_MIN, BG_MAX, BG_DEFAULT),
    // `parallaxMascot` is a switch, not a depth: the mascot follows the background.
    mascot: settings.parallaxMascot === true,
    ui: settings.parallaxUi === true,
    pluginOn: settings.parallaxPlugin === true,
    plugin: depths,
    chatDepth: clamp(settings.parallaxUiChatDepth, GROUP_DEPTH_MIN, GROUP_DEPTH_MAX, GROUP_CHAT_DEFAULT),
    composerDepth: clamp(settings.parallaxUiComposerDepth, GROUP_DEPTH_MIN, GROUP_DEPTH_MAX, GROUP_COMPOSER_DEFAULT),
    sidebarDepth: clamp(settings.parallaxUiSidebarDepth, GROUP_DEPTH_MIN, GROUP_DEPTH_MAX, GROUP_SIDEBAR_DEFAULT),
    bubbleDepth: clamp(settings.parallaxUiBubbleDepth, GROUP_DEPTH_MIN, GROUP_DEPTH_MAX, GROUP_BUBBLE_DEFAULT),
    smooth: clamp(settings.parallaxSmooth, SMOOTH_MIN, SMOOTH_MAX, SMOOTH_DEFAULT),
  }
}

function ratioOf(layer, st) {
  if (layer.unit === 'ui') {
    if (!st.ui) return 0
    let coef = st.chatDepth
    if (layer.id === 'ui.composer') coef = st.composerDepth
    else if (layer.id === 'ui.sidebar') coef = st.sidebarDepth
    else if (layer.id === 'ui.bubble') coef = st.bubbleDepth
    return coef
  }
  if (layer.id === 'mascot') return st.mascot ? st.bg : 0
  return st.bg
}

const LAYER_SPECS = [
  { id: 'background', setting: 'parallaxBg', unit: 'background' },
  { id: 'mascot', setting: 'parallaxMascot', unit: 'background' },
  { id: 'ui.chat', setting: 'parallaxUiChatDepth', unit: 'ui' },
  { id: 'ui.composer', setting: 'parallaxUiComposerDepth', unit: 'ui' },
  { id: 'ui.sidebar', setting: 'parallaxUiSidebarDepth', unit: 'ui' },
  { id: 'ui.bubble', setting: 'parallaxUiBubbleDepth', unit: 'ui' },
]

/**
 * Per-layer coefficients and target offsets for one pointer position.
 *
 * @param {{cursor:{x:number,y:number}, viewport:{width:number,height:number}, settings?:object, groups?:Array<{slot:string,fixedDescendant?:boolean}>}} input
 */
function computeParallaxOffsets(input) {
  const cursor = input && input.cursor
  const viewport = input && input.viewport
  if (!cursor || !Number.isFinite(cursor.x) || !Number.isFinite(cursor.y)) {
    throw new Error(`${PREFIX} cursor needs finite x and y`)
  }
  if (!viewport || !Number.isFinite(viewport.width) || !Number.isFinite(viewport.height) ||
      viewport.width <= 0 || viewport.height <= 0) {
    throw new Error(`${PREFIX} viewport needs finite width and height above 0`)
  }
  const st = readSettings(input.settings)
  const diagonal = Math.hypot(viewport.width, viewport.height)
  const stepX = DIRECTION * (cursor.x - viewport.width / 2) / STEP_DIVISOR
  const stepY = DIRECTION * (cursor.y - viewport.height / 2) / STEP_DIVISOR

  const layers = LAYER_SPECS.map((layer) => {
    // `ratio` is the coefficient the settings ask for (switch rules included); the
    // master switch only gates whether it is applied (`active` / offsets).
    const ratio = ratioOf(layer, st)
    const active = st.on && ratio !== 0
    const applied = active ? ratio : 0
    return {
      id: layer.id,
      setting: layer.setting,
      ratio,
      active,
      maxPx: Math.round((ratio / 100) * diagonal * 100) / 100,
      offsetX: Math.round(stepX * applied * 100) / 100,
      offsetY: Math.round(stepY * applied * 100) / 100,
      // The wallpaper layer grows by ratio/50 so no background shows at the edge.
      scale: layer.id === 'background' ? Math.round((1 + ratio / STEP_DIVISOR) * 1000) / 1000 : 1,
    }
  })

  const groups = Array.isArray(input.groups) ? input.groups : []
  const pluginLayers = groups.map((group) => {
    const slot = typeof group.slot === 'string' ? group.slot : String(group.slot ?? '')
    const stored = pluginDepth(st.plugin, slot)
    const blocked = group.fixedDescendant === true
    // A group holding a position:fixed descendant never moves: `translate` would
    // make it the containing block of those descendants.
    const ratio = st.pluginOn && !blocked ? stored : 0
    const active = st.on && ratio !== 0
    return {
      id: `plugin.${slot}`,
      slot,
      ratio,
      active,
      maxPx: Math.round((ratio / 100) * diagonal * 100) / 100,
      offsetX: Math.round(stepX * (active ? ratio : 0) * 100) / 100,
      offsetY: Math.round(stepY * (active ? ratio : 0) * 100) / 100,
      scale: 1,
      fixedDescendant: blocked,
    }
  })

  return {
    enabled: st.on,
    unit: 'percent-of-screen-diagonal',
    diagonal: Math.round(diagonal * 100) / 100,
    direction: 'symmetric-about-centre',
    // Easing: each frame moves this fraction of the remaining distance, scaled by dt.
    easingBase: 1 - st.smooth / 100,
    smooth: st.smooth,
    layers,
    pluginLayers,
  }
}

const number = (extra) => ({ [Kind]: 'Number', type: 'number', ...extra })
const bool = { [Kind]: 'Boolean', type: 'boolean' }
const depth = number({ minimum: GROUP_DEPTH_MIN, maximum: GROUP_DEPTH_MAX })

const cursorSchema = obj(
  { x: number(), y: number() },
  { additionalProperties: false },
)
const viewportSchema = obj(
  { width: number({ minimum: 1 }), height: number({ minimum: 1 }) },
  { additionalProperties: false },
)
const settingsSchema = obj({
  parallaxEnabled: bool,
  parallaxBg: number({ minimum: BG_MIN, maximum: BG_MAX }),
  parallaxMascot: bool,
  parallaxUi: bool,
  parallaxUiChatDepth: depth,
  parallaxUiComposerDepth: depth,
  parallaxUiSidebarDepth: depth,
  parallaxUiBubbleDepth: depth,
  parallaxPlugin: bool,
  parallaxPluginDepths: { [Kind]: 'Record', type: 'object', additionalProperties: number() },
  parallaxSmooth: number({ minimum: SMOOTH_MIN, maximum: SMOOTH_MAX }),
}, { additionalProperties: false })
const groupSchema = obj(
  {
    slot: { [Kind]: 'String', type: 'string', minLength: 1, maxLength: 200 },
    fixedDescendant: bool,
  },
  { additionalProperties: false },
)

const parallaxOffsetsTool = {
  name: 'parallax_offsets',
  description:
    'Compute the 3D parallax depth of the wallpaper engine for one pointer position: the ' +
    'effective percentage, the maximum displacement (percent of the screen diagonal), the ' +
    'target pixel offset and the wallpaper padding scale of the background, the mascot ' +
    '(follows the background switch), the four native UI regions and plugin-registered ' +
    'groups. Missing settings fall back to the engine defaults (bg 1, chat 1.2, composer ' +
    '1.8, sidebar 1.6, bubble 1.4, smooth 85, plugin groups 1). Offsets are targets; the ' +
    'browser half eases toward them with the reported smoothing.',
  parameters: obj(
    {
      cursor: cursorSchema,
      viewport: viewportSchema,
      settings: settingsSchema,
      groups: { [Kind]: 'Array', type: 'array', maxItems: 64, items: groupSchema },
    },
    { additionalProperties: false },
  ),
  meta: {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: false,
    replay: 'safe',
    requiresApproval: 'never',
  },
  execute(input) {
    try {
      const result = computeParallaxOffsets(input)
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structured: result }
    } catch (error) {
      return {
        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
        isError: true,
      }
    }
  },
}

export const main = {
  inject: ['tools'],
  apply(ctx) {
    ctx.tools.register(parallaxOffsetsTool)
  },
}

export default main

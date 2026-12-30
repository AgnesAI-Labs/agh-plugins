/* Mermaid diagrams — browser module.
 *
 * One profile-lifetime observer over the transcript. A finished mermaid code fence is
 * replaced by rendered SVG from the runtime bundled in this package; every failure
 * leaves the original block untouched, and the source block is only hidden, never
 * deleted, so copy actions keep working.
 *
 * Three mermaid settings mirror the upstream renderer and are load-bearing:
 * - `suppressErrorRendering: true` keeps a failed parse from painting mermaid's own
 *   error diagram into the shell (that insertion would re-enter this observer).
 * - `htmlLabels: false` keeps labels as SVG text; the sanitising pass deletes
 *   `<foreignObject>`, so HTML labels would otherwise leave unlabelled shapes.
 * - `securityLevel: 'strict'` plus the second sanitising pass below.
 *
 * Scans are serialised and each fence is claimed before the awaited render, so one code
 * block never ends up with two diagrams. A fence whose source already failed is not
 * retried until that source actually changes.
 *
 * No network, no storage, no host calls: the runtime is imported from the same origin
 * next to this module, and a session that shows no diagrams imports nothing.
 */

const MARK = 'data-agh-plugin'
const PART = 'data-agh-part'
const RENDERED = 'data-agh-diagram'
const PENDING = 'data-agh-diagram-pending'
const HIDDEN = 'data-agh-diagram-was-hidden'

const CACHE_LIMIT = 32

const state = {
  observer: null,
  themeObserver: null,
  runtime: null,
  runtimeFailed: false,
  initialized: null,
  seq: 0,
  running: false,
  queued: false,
  painted: new Map(),
  rendered: new Map(),
  failed: new WeakMap(),
}

/* ------------------------------------------------------------------ helpers */

// Upstream also rendered blocks whose label is a localized placeholder (or absent) but whose
// source starts with a mermaid DSL head, so the fallback is not limited to a literal label.
const MERMAID_HEAD =
  /^\s*(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|journey|gantt|pie|quadrantChart|requirementDiagram|gitGraph|mindmap|timeline|sankey-beta|xychart-beta|block-beta|packet-beta|architecture-beta|C4Context|C4Container|C4Component|C4Dynamic|C4Deployment)\b/

const NON_LANGUAGE_LABEL = /^(?:code|text|plain|plaintext|snippet|mermaid)$/i

export function fenceLanguage(code) {
  if (!code || typeof code !== 'object') return ''
  const attributes = code.attributes || {}
  const inline = typeof attributes['data-lang'] === 'string' ? attributes['data-lang'] : ''
  if (inline.trim()) return inline.trim().toLowerCase()
  const className = typeof code.className === 'string' ? code.className : ''
  const match = /(?:^|\s)(?:language|lang)-([^\s]+)/.exec(className)
  return match ? match[1].toLowerCase() : ''
}

// A real language token is never claimed as mermaid; a placeholder label is not a language.
export function isRealLanguageLabel(label) {
  const text = String(label || '')
  if (!/^[A-Za-z0-9+#._-]{1,24}$/.test(text)) return false
  return !NON_LANGUAGE_LABEL.test(text)
}

export function isMermaidFence({ language, source }) {
  const label = String(language || '').toLowerCase()
  if (label === 'mermaid') return true
  if (isRealLanguageLabel(label)) return false
  return MERMAID_HEAD.test(String(source || ''))
}

export function shouldRender({ language, source, state: fenceState, alreadyRendered, pending }) {
  if (!isMermaidFence({ language, source })) return false
  if (alreadyRendered || pending) return false
  return fenceState === undefined || fenceState === 'done'
}

export function currentTheme(doc) {
  const root = doc?.documentElement
  const explicit = root?.getAttribute('data-theme') || root?.getAttribute('data-agh-theme')
  if (explicit === 'dark' || explicit === 'light') return explicit
  if (root?.classList?.contains('dark')) return 'dark'
  try {
    return doc.defaultView?.matchMedia?.('(prefers-color-scheme: dark)')?.matches ? 'dark' : 'default'
  } catch {
    return 'default'
  }
}

/* Drop everything that can execute: script-capable elements, on* handlers and
 * javascript:/vbscript: URLs. Markup that still carries an executable token afterwards is
 * rejected so the caller falls back to the code block. */
export function sanitizeSvg(svgText, doc = document) {
  const parsed = new doc.defaultView.DOMParser().parseFromString(String(svgText), 'image/svg+xml')
  if (parsed.querySelector('parsererror')) throw new Error('svg_parse_error')
  const root = parsed.documentElement
  if (!root || root.nodeName.toLowerCase() !== 'svg') throw new Error('svg_root_missing')
  for (const bad of root.querySelectorAll('script, foreignObject, iframe, object, embed, audio, video, animate')) {
    bad.remove()
  }
  const walker = doc.createTreeWalker(parsed, 1)
  const nodes = []
  while (walker.nextNode()) nodes.push(walker.currentNode)
  for (const node of [root, ...nodes]) {
    for (const attribute of [...node.attributes]) {
      const name = attribute.name.toLowerCase()
      const value = String(attribute.value || '')
      if (name.startsWith('on')) {
        node.removeAttribute(attribute.name)
        continue
      }
      if (/(?:^|;)\s*(?:javascript|vbscript)\s*:/i.test(value) || /^\s*(?:javascript|vbscript)\s*:/i.test(value)) {
        node.removeAttribute(attribute.name)
      }
    }
  }
  const markup = new doc.defaultView.XMLSerializer().serializeToString(root)
  if (/<script|\son[a-z]+\s*=|javascript:/i.test(markup)) throw new Error('svg_unsafe')
  return markup
}

/* ------------------------------------------------------------------ runtime */

async function loadRuntime() {
  if (state.runtime) return state.runtime
  if (state.runtimeFailed) throw new Error('runtime_unavailable')
  try {
    // The host serves each plugin revision from the descriptor directory, so the runtime must
    // stay inside this module's own directory (client/) to be reachable at all.
    const url = new URL('./assets/mermaid/mermaid.esm.min.mjs', import.meta.url).href
    const module = await import(url)
    const api = module.default || module
    if (!api || typeof api.render !== 'function') throw new Error('runtime_shape')
    state.runtime = api
    return api
  } catch (error) {
    state.runtimeFailed = true
    throw error
  }
}

function ensureInitialized(runtime, theme) {
  if (state.initialized?.runtime === runtime && state.initialized.theme === theme) return
  runtime.initialize({
    startOnLoad: false,
    theme,
    securityLevel: 'strict',
    // Mermaid otherwise appends its own error diagram to <body> when rendering throws.
    suppressErrorRendering: true,
    // HTML labels use <foreignObject>, which sanitising removes and leaves an empty box.
    htmlLabels: false,
    flowchart: { htmlLabels: false },
    fontFamily: 'inherit',
  })
  state.initialized = { runtime, theme }
}

function remember(key, svg) {
  if (state.painted.has(key)) state.painted.delete(key)
  state.painted.set(key, svg)
  for (const oldest of state.painted.keys()) {
    if (state.painted.size <= CACHE_LIMIT) break
    state.painted.delete(oldest)
  }
}

async function renderOne(runtime, source, theme, doc) {
  const key = `${theme}\u0000${source}`
  const cached = state.painted.get(key)
  if (cached !== undefined) return cached
  ensureInitialized(runtime, theme)
  const id = `agh-diagrams-${(state.seq += 1)}`
  try {
    const result = await runtime.render(id, source)
    const svg = typeof result === 'string' ? result : result?.svg
    if (!svg) throw new Error('svg_empty')
    const cleaned = sanitizeSvg(svg, doc)
    remember(key, cleaned)
    return cleaned
  } finally {
    // A render that throws must not leave mermaid's scratch node in the shell.
    try {
      doc.getElementById(id)?.remove()
    } catch {
      /* nothing to clean */
    }
  }
}

/* --------------------------------------------------------------------- scan */

function hide(block) {
  block.setAttribute(HIDDEN, block.getAttribute('style') || '')
  block.style.display = 'none'
}

function reveal(block) {
  block.style.display = ''
  block.removeAttribute(HIDDEN)
}

async function scan(doc) {
  const codes = [...doc.querySelectorAll('pre > code')]
  for (const code of codes) {
    const block = code.parentElement
    if (!block) continue
    if (block.hasAttribute(RENDERED) || block.hasAttribute(PENDING)) continue
    const language = fenceLanguage(code)
    const fenceState = code.getAttribute('data-state') ?? undefined
    const source = code.textContent || ''
    if (!shouldRender({ language, source, state: fenceState, alreadyRendered: false, pending: false })) continue
    if (!source.trim()) continue
    if (state.failed.get(block) === source) continue

    block.setAttribute(PENDING, '1')
    try {
      let runtime
      try {
        runtime = await loadRuntime()
      } catch {
        return
      }
      let markup
      try {
        markup = await renderOne(runtime, source, currentTheme(doc), doc)
      } catch {
        state.failed.set(block, source)
        continue
      }
      if (!block.isConnected) continue
      const container = doc.createElement('div')
      container.className = 'agh-diagram'
      container.setAttribute(MARK, 'diagrams')
      container.setAttribute(PART, 'diagram')
      container.setAttribute('role', 'img')
      container.setAttribute('aria-label', 'Mermaid diagram')
      container.innerHTML = markup
      block.setAttribute(RENDERED, '1')
      block.setAttribute('data-agh-diagram-source', source)
      block.parentElement?.insertBefore(container, block.nextSibling)
      hide(block)
      state.rendered.set(container, { block, source })
    } finally {
      block.removeAttribute(PENDING)
    }
  }
}

/* --------------------------------------------------------------- scheduling */

function schedule(doc) {
  if (state.running) {
    state.queued = true
    return
  }
  state.running = true
  void (async () => {
    try {
      do {
        state.queued = false
        try {
          await scan(doc)
        } catch {
          /* one bad pass never stops later passes */
        }
      } while (state.queued)
    } finally {
      state.running = false
    }
  })()
}

/* -------------------------------------------------------------------- apply */

export function apply() {
  if (typeof document === 'undefined') return () => {}
  const doc = document

  state.observer = new MutationObserver(() => schedule(doc))
  state.observer.observe(doc.body || doc.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['data-state', 'data-lang', 'class'],
  })

  const rerender = () => {
    for (const [container, entry] of [...state.rendered]) {
      container.remove()
      state.rendered.delete(container)
      reveal(entry.block)
      entry.block.removeAttribute(RENDERED)
      entry.block.removeAttribute('data-agh-diagram-source')
    }
    state.painted.clear()
    state.initialized = null
    schedule(doc)
  }
  state.themeObserver = new MutationObserver(rerender)
  state.themeObserver.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] })

  schedule(doc)

  return () => {
    state.observer?.disconnect()
    state.themeObserver?.disconnect()
    state.observer = null
    state.themeObserver = null
    for (const [container, entry] of [...state.rendered]) {
      container.remove()
      state.rendered.delete(container)
      reveal(entry.block)
      entry.block.removeAttribute(RENDERED)
      entry.block.removeAttribute(PENDING)
    }
    state.painted.clear()
  }
}

export const inject = []

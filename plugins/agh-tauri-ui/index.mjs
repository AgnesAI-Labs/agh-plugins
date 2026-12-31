// Host half: two read-only local tools that carry the deterministic parts of
// the desktop settings sidebar. The browser half lives in client/.
import { readFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'

export const PLUGIN_ID = 'agh-tauri-ui'
export const RAIL_WIDTH_MIN = 264
export const RAIL_WIDTH_MAX = 420
export const RAIL_WIDTH_DEFAULT = 280

const ABSOLUTE_PATH_PATTERN = /^(?:[a-z]:[\\/]|[\\/])/i

const TYPEBOX_KIND = Symbol.for('TypeBox.Kind')

function typeBoxObject(properties = {}, required = []) {
  return {
    type: 'object',
    properties,
    required,
    additionalProperties: false,
    [TYPEBOX_KIND]: 'Object',
  }
}

function typeBoxString(description, extra = {}) {
  return { type: 'string', description, [TYPEBOX_KIND]: 'String', ...extra }
}

const EMPTY_PARAMETERS = typeBoxObject()

/** Clamp the settings rail width to the bounds the sidebar itself enforces. */
export function clampRailWidth(width) {
  const value = Number(width)
  if (!Number.isFinite(value)) return RAIL_WIDTH_DEFAULT
  return Math.min(RAIL_WIDTH_MAX, Math.max(RAIL_WIDTH_MIN, Math.round(value)))
}

/**
 * Project slot-style section entries to ordered navigation rows.
 * Entries without a usable id are dropped; labels fall back to the id;
 * ordering is stable by `order` (missing order counts as 0).
 */
export function projectSections(entries = []) {
  const rows = []
  entries.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object') return
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (!id) return
    const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : id
    const order = Number.isFinite(Number(entry.order)) ? Number(entry.order) : 0
    rows.push({ id, label, order, index })
  })
  rows.sort((a, b) => (a.order - b.order) || (a.index - b.index))
  return rows.map(({ id, label, order }) => ({ id, label, order }))
}

/**
 * Resolve the visible settings navigation for one open request:
 * search filter over label and id, active-id fallback to the first
 * visible row, and the clamped rail width.
 */
export function resolveSettingsView(input = {}) {
  const rows = projectSections(Array.isArray(input.sections) ? input.sections : [])
  const query = typeof input.query === 'string' ? input.query.trim().toLowerCase() : ''
  const visible = query
    ? rows.filter(row => row.label.toLowerCase().includes(query) || row.id.toLowerCase().includes(query))
    : rows
  const requested = typeof input.activeId === 'string' ? input.activeId : undefined
  const activeId = visible.some(row => row.id === requested) ? requested : visible[0]?.id
  return {
    open: input.open !== false,
    rows,
    visible,
    activeId: activeId ?? null,
    query: typeof input.query === 'string' ? input.query : '',
    railWidth: clampRailWidth(input.railWidth),
  }
}

/**
 * Validate a path the way the desktop path route did: an absolute path that
 * resolves to a directory. No folder window is opened on this host.
 */
export async function checkDesktopPath(path, { statImpl = stat } = {}) {
  const value = typeof path === 'string' ? path.trim() : ''
  if (!value || !ABSOLUTE_PATH_PATTERN.test(value)) {
    return { ok: false, error: 'invalid-path', path: value, desktopShell: false }
  }
  try {
    const info = await statImpl(value)
    if (typeof info?.isDirectory === 'function' && !info.isDirectory()) {
      return { ok: false, error: 'not-a-directory', path: value, desktopShell: false }
    }
    return { ok: true, path: value, desktopShell: false }
  }
  catch {
    return { ok: false, error: 'not-a-directory', path: value, desktopShell: false }
  }
}

export function createDesktopPathCheckTool() {
  return {
    name: 'desktop_path_check',
    description:
      'Validate that a path is absolute and resolves to an existing directory, using the same invalid-path / not-a-directory outcomes as the desktop path route. Read-only: it never opens a folder window, and this host has no desktop shell bridge to do so.',
    parameters: typeBoxObject({
      path: typeBoxString('Absolute directory path to validate.'),
    }, ['path']),
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
      replay: 'safe',
    },
    async execute(args, ctx) {
      ctx?.signal?.throwIfAborted?.()
      const result = await checkDesktopPath(args?.path)
      if (!result.ok) {
        const reason = result.error === 'invalid-path'
          ? 'the path is empty or not absolute'
          : 'the path is missing or not a directory'
        return {
          content: [{
            type: 'text',
            text: `Path check failed (${result.error}): ${reason}.\nPath: ${result.path || '(empty)'}`,
          }],
          isError: true,
          structured: result,
        }
      }
      return {
        content: [{
          type: 'text',
          text: `Path check passed (ok): ${result.path} is an absolute directory path.\nNo folder window was opened: the desktop shell folder-open channel is not available on an AGH host.`,
        }],
        structured: result,
      }
    },
  }
}

export function createDesktopSettingsResolveTool() {
  return {
    name: 'desktop_settings_resolve',
    description:
      'Resolve the settings sidebar navigation for one request: order sections by their order field, filter them by a case-insensitive query over label and id, fall back the active section to the first visible row, and clamp the rail width to 264-420 px (default 280). Read-only; accepts at most 200 sections.',
    parameters: typeBoxObject({
      sections: {
        type: 'array',
        maxItems: 200,
        description: 'Settings section entries with id, label and optional numeric order.',
        items: typeBoxObject({
          id: typeBoxString('Section id, stable and non-empty.'),
          label: typeBoxString('Section label shown in the rail.'),
          order: { type: 'number', description: 'Sort order; lower comes first.', [TYPEBOX_KIND]: 'Number' },
        }, ['id']),
        [TYPEBOX_KIND]: 'Array',
      },
      query: typeBoxString('Case-insensitive search over section label and id.'),
      activeId: typeBoxString('Requested active section id; falls back to the first visible section.'),
      railWidth: { type: 'number', description: 'Requested rail width in px; clamped to 264-420.', [TYPEBOX_KIND]: 'Number' },
    }),
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
      replay: 'safe',
    },
    async execute(args, ctx) {
      ctx?.signal?.throwIfAborted?.()
      const view = resolveSettingsView(args ?? {})
      const lines = [
        `Settings view: ${view.visible.length} of ${view.rows.length} section(s) visible, active ${view.activeId ?? '(none)'}.`,
        `Rail width: ${view.railWidth}px (allowed ${RAIL_WIDTH_MIN}-${RAIL_WIDTH_MAX}, default ${RAIL_WIDTH_DEFAULT}).`,
      ]
      if (view.query) lines.push(`Query: ${view.query}`)
      if (view.rows.length === 0) lines.push('No settings sections were supplied.')
      else {
        lines.push('Rows:')
        for (const row of view.visible) {
          lines.push(`- ${row.id} (order ${row.order})${row.id === view.activeId ? ' [active]' : ''}: ${row.label}`)
        }
        if (view.visible.length === 0) lines.push('- no matching settings section')
      }
      return { content: [{ type: 'text', text: lines.join('\n') }], structured: view }
    },
  }
}

function registerSkill(ctx) {
  try {
    const body = readFileSync(new URL('./skills/desktop-settings-shell/SKILL.md', import.meta.url), 'utf8')
    ctx.skills.register({
      name: 'desktop-settings-shell',
      description: 'Use the desktop settings sidebar: open, search, order sections, resize the rail and validate desktop paths.',
      body,
    })
  }
  catch (error) {
    ctx.logger?.warn?.(`${PLUGIN_ID}: bundled skill could not be registered: ${error?.message || error}`)
  }
}

export const main = {
  apply(ctx) {
    ctx.tools.register(createDesktopPathCheckTool())
    ctx.tools.register(createDesktopSettingsResolveTool())
    registerSkill(ctx)
  },
}

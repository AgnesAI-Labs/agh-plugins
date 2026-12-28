// Agnes web client entry for the Command Code provider.
//
// The editable surface is `client/index.html`: connection parameters, account
// slots, the model allowlist and a usage probe, all persisted in the browser
// and exported as a ready-to-paste plugin config. This module is the entry the
// descriptor names; `mount` inserts that page (as an iframe) into any host
// container, so a host that renders client entries gets the page without a
// bundler in the package, and `describe` carries the metadata a host lists.

export const meta = {
  id: 'commandcode-settings',
  label: 'Command Code',
  page: './index.html',
  summary: '连接参数、账号槽、模型白名单与用量查询。',
}

/**
 * Mount the settings page into `container` (an element or a CSS selector).
 * Returns a handle with `element` and `unmount()`.
 */
export function mount(container, options = {}) {
  const target = typeof container === 'string' ? document.querySelector(container) : container
  if (!target || typeof document === 'undefined') {
    throw new Error('mount(container): a DOM container is required to render the Command Code settings page')
  }
  const frame = document.createElement('iframe')
  frame.title = meta.label
  frame.src = options.page ?? new URL(meta.page, import.meta.url).href
  frame.style.width = '100%'
  frame.style.height = options.height ?? '720px'
  frame.style.border = '0'
  frame.setAttribute('loading', 'lazy')
  target.appendChild(frame)
  return {
    element: frame,
    unmount() {
      if (frame.parentNode) frame.parentNode.removeChild(frame)
    },
  }
}

export default function describe() {
  return { ...meta, mount }
}

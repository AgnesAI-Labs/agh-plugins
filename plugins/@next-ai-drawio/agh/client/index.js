// 侧栏画布面板：读取服务端 canvas 投影（{ url, seq, reveal }），把实时预览嵌进 iframe。
// 对应上游 client.js 的侧栏标签页：回环校验、sandbox/referrerPolicy、按 seq 重新加载。

import { createElement } from 'react'
import { canvasFrom } from './parse.js'

const PROJECTION = 'canvas'
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

const notice = {
  boxSizing: 'border-box',
  width: '100%',
  padding: 16,
  fontSize: 13,
  lineHeight: 1.5,
  color: 'inherit',
}

/** 只有回环地址、且页面本身也在本机壳里时才嵌入，否则会指向别人的电脑。 */
export function canEmbed(url, location) {
  if (!url || !LOOPBACK.has(url.hostname)) return false
  const localShell =
    LOOPBACK.has(location?.hostname) ||
    (location?.protocol === 'agnes-app:' && location?.hostname === 'app')
  return localShell && url.origin !== location?.origin
}

export function DrawioCanvas({ canvas, location }) {
  if (!canvas || typeof canvas.url !== 'string') {
    return createElement('p', { style: notice }, '在本会话里让 Agent 画一张图，实时画布会出现在这里。')
  }
  let url
  try {
    url = new URL(canvas.url)
  } catch {
    return createElement('p', { style: notice }, '画布地址无法解析；请重新执行一次 start_session。')
  }
  if (!canEmbed(url, location)) {
    return createElement('p', { style: notice }, '请在运行 drawio MCP 服务的同一台电脑上打开这个会话。')
  }
  return createElement('iframe', {
    key: canvas.seq,
    src: url.href,
    title: 'Draw.io',
    sandbox:
      'allow-scripts allow-same-origin allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox',
    referrerPolicy: 'no-referrer',
    style: { width: '100%', height: 360, border: 0, display: 'block' },
  })
}

/** 侧栏面板：本会话还没有画布时给出提示。 */
export function CanvasPanel({ canvas, owner }) {
  const resolved = canvasFrom(owner?.block, canvas)
  return createElement(DrawioCanvas, {
    canvas: resolved,
    location: typeof window === 'undefined' ? undefined : window.location,
  })
}

/** 工具结果卡片：只有结果里真有回环预览时才渲染，否则不占位、不弹提示。 */
export function ToolCardPanel({ canvas, owner }) {
  const resolved = canvasFrom(owner?.block, canvas)
  if (!resolved) return null
  return createElement(DrawioCanvas, {
    canvas: resolved,
    location: typeof window === 'undefined' ? undefined : window.location,
  })
}

export function apply(ctx) {
  const remove = ctx.slots.inject('sidebar.action', () =>
    ctx.slots.register(
      { name: 'sidebar.action', key: 'drawio_canvas', id: 'drawio-live-canvas' },
      CanvasPanel,
    ),
  )
  // 工具结果卡片直接拿到 start_session 的返回文本，面板因此不依赖服务端投影也能显示画布。
  const removeCard = ctx.slots.inject('tool.card.inline', () =>
    ctx.slots.register(
      { name: 'tool.card.inline', key: 'drawio_canvas_card', id: 'drawio-live-canvas' },
      ToolCardPanel,
    ),
  )
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      remove()
      removeCard()
    })
  }
}

export default { apply }

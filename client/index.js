/* agh-pentester — 浏览器面板。
 *
 * 六个会话工作台页签：黑板 / 资产 / 攻击图 / 发现 / 凭据 / 报告。
 * 宿主通过插槽 props 传入工作台投影（workbench 或 projection）时直接渲染其中
 * 的计数与条目；没有投影时显示明确空状态，并给出应调用的工具名，不伪造数据。
 *
 * 本模块只读 props、只写宿主插槽，不访问文件、网络、环境变量或 localStorage。
 */

import React from 'react'

const h = React.createElement

const DEFAULT_TABS = [
  { id: 'board', label: '黑板' },
  { id: 'assets', label: '资产' },
  { id: 'attack-graph', label: '攻击图' },
  { id: 'findings', label: '发现' },
  { id: 'credentials', label: '凭据' },
  { id: 'report', label: '报告' },
]

const DEFAULT_TOOLS = {
  board: 'task_board_overview',
  assets: 'task_asset_query',
  'attack-graph': 'task_attack_graph_query',
  findings: 'task_finding_query',
  credentials: 'task_credential_query',
  report: 'task_report_read',
}

function readConfig(config) {
  const publicConfig = (config && config.publicConfig) || {}
  return {
    tabs: Array.isArray(publicConfig.tabs) && publicConfig.tabs.length > 0 ? publicConfig.tabs : DEFAULT_TABS,
    tools: publicConfig.tools && typeof publicConfig.tools === 'object' ? { ...DEFAULT_TOOLS, ...publicConfig.tools } : DEFAULT_TOOLS,
    displayName: typeof publicConfig.displayName === 'string' ? publicConfig.displayName : '渗透测试工作台',
  }
}

/** 从宿主 props 里找投影：workbench / projection / data 三种约定都接受。 */
function readProjection(props) {
  if (!props || typeof props !== 'object') return null
  const candidate = props.workbench || props.projection || props.data
  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) return candidate
  return null
}

function tabRows(projection, tab) {
  if (projection === null) return null
  const alias = { assets: 'assetRows', findings: 'findingRows', credentials: 'credentialRows', report: 'reportRows' }
  const direct = projection[alias[tab.id]] !== undefined ? projection[alias[tab.id]] : projection[tab.id]
  const value = direct
  if (value === undefined || value === null) return null
  if (Array.isArray(value)) return value.map((row) => (typeof row === 'string' ? row : row && (row.label || row.title || row.value || row.id) || '（条目）'))
  if (typeof value === 'object') {
    const rows = Array.isArray(value.items) ? value.items : []
    if (rows.length > 0) return rows.map((row) => (typeof row === 'string' ? row : row && (row.label || row.title || row.value || row.id) || '（条目）'))
    const count = typeof value.count === 'number' ? value.count : null
    if (count !== null) return [`共 ${count} 条`]
  }
  if (typeof value === 'number') return [`共 ${value} 条`]
  if (typeof value === 'string' && value.trim() !== '') return [value]
  return null
}

function WorkbenchPanel(props) {
  const config = readConfig(props && props.config)
  const projection = readProjection(props)
  const [active, setActive] = React.useState(config.tabs[0].id)
  const rows = tabRows(projection, config.tabs.find((tab) => tab.id === active) || config.tabs[0])
  const tab = config.tabs.find((item) => item.id === active) || config.tabs[0]
  const tool = config.tools[tab.id]

  return h(
    'section',
    { className: 'pt-panel', 'aria-label': config.displayName },
    h(
      'header',
      { className: 'pt-head' },
      h('span', { className: 'pt-title' }, config.displayName),
      h('span', { className: 'pt-hint' }, projection === null ? '未连接投影' : '已连接'),
    ),
    h(
      'nav',
      { className: 'pt-tabs', role: 'tablist' },
      config.tabs.map((item) =>
        h(
          'button',
          {
            key: item.id,
            type: 'button',
            role: 'tab',
            'aria-selected': item.id === active,
            className: item.id === active ? 'pt-tab pt-tab-on' : 'pt-tab',
            onClick: () => setActive(item.id),
          },
          item.label,
        ),
      ),
    ),
    h(
      'div',
      { className: 'pt-body', role: 'tabpanel' },
      rows === null
        ? h(
            'div',
            { className: 'pt-empty' },
            h('p', null, projection === null ? '尚无工作台投影数据。' : '该页签暂无条目。'),
            h('p', { className: 'pt-tool' }, '数据来源：', h('code', null, tool)),
          )
        : h('ul', { className: 'pt-list' }, rows.map((row, index) => h('li', { key: `${active}-${index}` }, String(row)))),
    ),
  )
}

function HeaderUtility(props) {
  const [open, setOpen] = React.useState(false)
  return h(
    'button',
    {
      type: 'button',
      className: open ? 'pt-util pt-util-on' : 'pt-util',
      title: '渗透测试工作台：在侧边面板查看黑板 / 资产 / 攻击图 / 发现 / 凭据 / 报告',
      'aria-pressed': open,
      onClick: () => {
        const next = !open
        setOpen(next)
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
          window.dispatchEvent(new CustomEvent('agh-pentester:panel', { detail: { open: next, config: props && props.config } }))
        }
      },
    },
    'PT',
  )
}

export function apply(ctx) {
  if (!ctx || !ctx.slots || typeof ctx.slots.register !== 'function') return
  const disposers = []
  const inject = (name, key, component) => {
    if (typeof ctx.slots.inject === 'function') {
      const off = ctx.slots.inject(name, () => ctx.slots.register({ name, key, id: `pentester:${name}` }, component))
      if (typeof off === 'function') disposers.push(off)
      return
    }
    const off = ctx.slots.register({ name, key, id: `pentester:${name}` }, component)
    if (typeof off === 'function') disposers.push(off)
  }
  inject('sidebar.panellist', 'pentester:workbench', WorkbenchPanel)
  inject('conversation.session.header.utilities', 'pentester:utility', HeaderUtility)
  if (typeof ctx.effect === 'function' && disposers.length > 0) {
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          /* 释放失败不影响宿主 */
        }
      }
    })
  }
}

export default { apply }

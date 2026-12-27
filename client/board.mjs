// 任务看板浏览器侧入口：四列看板与最近一次卡片活动。
//
// 上游的看板页（columns / drag-and-drop / today / approvals）在 AGH 侧收敛为
// 宿主的看板面板：面板读插件注册的 `agh-super-kanban/board` 投影，写操作仍只经由
// 八个模型工具完成。入口保持零第三方依赖，宿主未装配插槽时不会被调用。

export const id = 'super-kanban'

/** 四列，与 host 侧 STATUSES 一一对应。 */
export const columns = Object.freeze([
  { id: 'backlog', title: { zh: '待办', en: 'Backlog' }, tool: 'kanban_task_create' },
  { id: 'in_progress', title: { zh: '进行中', en: 'In progress' }, tool: 'kanban_task_update' },
  { id: 'blocked', title: { zh: '受阻', en: 'Blocked' }, tool: 'kanban_task_update' },
  { id: 'done', title: { zh: '已完成', en: 'Done' }, tool: 'kanban_task_accept' },
])

/** 卡片抽屉里的分区，指向对应的只读工具。 */
export const sections = Object.freeze([
  { id: 'board', title: { zh: '看板', en: 'Board' }, tool: 'kanban_board' },
  { id: 'review', title: { zh: '复核', en: 'Review' }, tool: 'kanban_task_review' },
  { id: 'evidence', title: { zh: '证据', en: 'Evidence' }, tool: 'kanban_task_evidence' },
  { id: 'stats', title: { zh: '统计', en: 'Stats' }, tool: 'kanban_stats' },
  { id: 'export', title: { zh: '导出', en: 'Export' }, tool: 'kanban_export' },
])

/** 面板标题。 */
export function title(locale) {
  return locale === 'zh-CN' ? '任务看板' : 'Task board'
}

/** 状态栏一行：最近一次看板活动；没有事件时返回 null（宿主不渲染）。 */
export function statusLine(projection) {
  const last = projection?.lastEvent
  if (!last) return null
  const label = {
    'card-created': '建卡',
    'card-updated': '更新',
    'card-accepted': '验收',
    'evidence-added': '证据',
  }[last.kind] || last.kind
  const name = last.title ? ` · ${last.title}` : ''
  return { text: `看板 ${label}${name}` }
}

/** 宿主装载浏览器模块时调用；面板数据由 `statusLine` 读取投影，这里不需要额外订阅。 */
export function apply() {}

export default { id, title, statusLine, columns, sections, apply }

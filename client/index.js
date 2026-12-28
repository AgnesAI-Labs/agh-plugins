/* Workbench panel — browser module.
 *
 * The upstream desktop client is a full navigation and market UI wired to host HTTP routes.
 * AGH exposes view slots and tool calls instead of host routes, so this module registers the
 * workbench summary panel: the catalog, state and submission tools own all data, and the panel
 * states where each action lives rather than inventing a route the host does not serve.
 */

const COPY = {
  zh: {
    title: '工作台',
    lines: [
      '目录：workbench_catalog_read 读取并校验市场索引',
      '状态：workbench_state_read / workbench_state_write 管理固定、收藏与备注',
      '迁移：workbench_state_migrate 按目录授权旧标识迁移',
      '提交：workbench_submission_status 查询上架 PR 状态',
    ],
  },
  en: {
    title: 'Workbenches',
    lines: [
      'Catalog: workbench_catalog_read validates the market index',
      'State: workbench_state_read / workbench_state_write manage pins, favorites and notes',
      'Migration: workbench_state_migrate follows catalog-authorized ID moves',
      'Submission: workbench_submission_status reads a listing pull request',
    ],
  },
}

export function copyFor(config) {
  const locale = config?.publicConfig?.settings?.locale === 'en' ? 'en' : 'zh'
  return COPY[locale]
}

export function apply(ctx, config) {
  const copy = copyFor(config)
  ctx.slots.register('workbench.panel', function WorkbenchPanel() {
    return { title: copy.title, lines: copy.lines }
  })
}

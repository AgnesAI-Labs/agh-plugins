// Office template catalogue panel for the AGH workbench.
//
// The desktop composer's browse panel becomes a read-only workbench panel: it
// lists the bundled Word and Excel examples with their mode and category, and
// tells the user which tool to call. Selection and editing stay with the
// office_templates / office_template_prepare / office_template_write tools.
export function apply(ctx, config) {
  const templates = Array.isArray(config?.publicConfig?.templates) ? config.publicConfig.templates : []
  const label = typeof config?.publicConfig?.label === 'string' ? config.publicConfig.label : 'Office 模板'
  const lines = [
    label,
    ...templates.map(item => `${item.title}（${item.mode === 'word' ? 'Word' : 'Excel'} · ${item.category || '其他'}）`),
    '用 office_templates 选择模板，office_template_prepare 复制到工作区，office_template_write 改写内容。',
  ]
  ctx.slots.register('workbench.panel', () => lines.join('\n'))
}

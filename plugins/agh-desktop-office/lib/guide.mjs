// Stale workflow text normaliser.
//
// The bundled skills and template design notes were written against a desktop
// host that provided a composer, an `office` skill, a bundled Python runtime and
// document_* tools. This package registers different names, so every guide and
// skill body is rewritten before a model can read it, and the activation guard
// refuses a body that still names a tool this package does not register.

const PROTECT = [
  ['office_template_prepare', '\u0001T1\u0001'],
  ['office_template_write', '\u0001T2\u0001'],
  ['office_templates', '\u0001T3\u0001'],
  ['office_docx_inspect', '\u0001T4\u0001'],
  ['office_docx_validate', '\u0001T5\u0001'],
  ['office-document', '\u0001S1\u0001'],
]

const REPLACEMENTS = [
  // A bare tool name means the prepare step; the listing, write and validate
  // tools are protected above.
  [/\boffice_template\b/g, 'office_template_prepare'],
  [/office-docx Kit/gi, 'office_template_write'],
  [/office-docx/gi, 'office_template_write'],
  [/官方 Kit/gi, '当前环境可用的导出工具'],
  [/official Kit/gi, '当前环境可用的导出工具'],
  [/load_workspace_dependencies/g, '当前环境可用的 Python/表格工具'],
  [/document_recalculate/g, '表格重算（使用当前环境可用的工具）'],
  [/document_convert/g, '文档转换（使用当前环境可用的工具）'],
  [/document_render/g, '渲染检查（office_docx_inspect 或当前环境可用的工具）'],
  [/skill\(name="office"\)/g, 'skill(name="office-document")'],
  [/当前环境可用的 Python\/表格工具 提供的安装级 Python/g, '当前环境可用的 Python'],
  [/提供的安装级 Python/g, '当前环境可用的 Python'],
  [/`当前环境可用的 Python\/表格工具` 当前环境可用的 Python/g, '`当前环境可用的 Python`'],
  [/`当前环境可用的 Python，用/g, '`当前环境可用的 Python`，用'],
  [/当前环境可用的 Python 当前环境可用的 Python/g, '当前环境可用的 Python'],
  [/当前环境可用的 Python\/表格工具 提供的安装级 Python/g, '当前环境可用的 Python'],
  // The composer card/preview flow no longer exists.
  [/用户点击卡片[^。]*“做同款”[^。]*。/g, '调用 office_templates 选择案例，再用 office_template_prepare 复制该模板当前记录修订的工作副本和本说明。'],
  [/“做同款”/g, '复制模板'],
  [/做同款流程/g, '同款制作流程'],
  // Any remaining plain skill name is the bundled delivery skill.
  [/\boffice\b(?![-_a-z])/g, 'office-document'],
]

const STALE = [
  [/\boffice_template\b/, 'office_template'],
  [/\boffice\b(?![-_a-z])/, 'office'],
  [/office-docx/i, 'office-docx'],
  [/load_workspace_dependencies/, 'load_workspace_dependencies'],
  [/document_recalculate|document_convert|document_render/, 'document_* tool'],
  [/skill\(name="office"\)/, 'skill(name="office")'],
  [/官方 Kit/i, 'official Kit'],
  [/做同款/, 'composer card flow'],
]

function protect(text) {
  let next = text
  for (const [name, token] of PROTECT) next = next.split(name).join(token)
  return next
}

function restore(text) {
  let next = text
  for (const [name, token] of PROTECT) next = next.split(token).join(name)
  return next
}

export function rewriteReferences(text) {
  let next = protect(String(text))
  for (const [pattern, replacement] of REPLACEMENTS) next = next.replace(pattern, replacement)
  return restore(next)
}

const FOOTER = `

## 本包可用的工具

- office_templates：列出模板，或读取单个模板的 design 说明。
- office_template_prepare：按记录校验并把模板复制到当前工作区，返回 sample_path、design_path 与 Word 的可编辑段落。
- office_docx_inspect：读取工作区 .docx 的段落与 run id、文本、字体、字号、加粗和 can_remove 标记。
- office_template_write：按段落 id 替换文本、按 runs 片段保留混排、按 additions 克隆新增段落、按 removals 删除 can_remove 段落；写完后重新读取结果。
- office_docx_validate：交付前检查段落结构、样式、页眉页脚与嵌入字体；未被本插件写出或校验的 office-templates/ 副本会被 present 门禁拒绝。

Excel 任务使用当前环境实际可用的表格工具（例如已安装的 openpyxl）；不可用时说明缺少什么，不要声称完成。PDF 导出同样依赖当前环境实际可用的工具。`

export function normalizeGuide(text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('The bundled guide text is empty')
  }
  return `${rewriteReferences(text).trimEnd()}\n${FOOTER}\n`
}

/** Find stale tool references that the normaliser could not rewrite. */
export function staleReferences(text) {
  const value = String(text || '')
  const found = []
  for (const [pattern, label] of STALE) {
    if (pattern.test(value)) found.push(label)
  }
  return found
}

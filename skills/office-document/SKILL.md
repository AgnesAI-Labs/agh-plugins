---
name: office-document
description: Office 文档交付流程：选择模板、复制到工作区、按段落 id 改写 Word 或编辑 Excel 副本，并核对最终文件。
---

# Office 文档交付

本插件提供案例级 Word / Excel 模板与业务写作技能。模板是安装资源，只读；每次任务先复制到当前工作区再修改。

## 1. 选择模板

调用 `office_templates` 列出全部模板，或传 `template_id` 查看单个模板的 `design` 说明。按以下顺序判断：

- 用户明确要求某类文种（通知、纪要、汇报、研报、经营分析）时，按 `category` 与 `business_skills` 选择最接近的案例。
- 用户只要内容、不要求版式时，可以不选模板，直接按业务技能输出。
- 模板的 `description` 与 `prompt` 说明它适合什么材料；`design` 说明版式、章节和工作表结构。

## 2. 复制到工作区

调用 `office_template_prepare`，传入 `template_id` 和可选的 `directory`。工具会：

- 按记录的 sha256 校验并复制示例文件、`design.md` 与输入素材；
- 返回 `sample_path`、`design_path`、`files`；
- Word 模板同时返回 `editable_paragraphs`（段落 id、文本、字体、字号、加粗）。

安装目录中的模板不会被修改。

## 3. 改写内容

### Word

1. 先读 `design_path`，确认章节、版式与需要保留的结构对象。
2. 从当前用户材料中取得全部事实；示例文本只是结构示范，必须全部替换。
3. 调用 `office_template_write`，`source_path` 用复制出的 `sample_path`，`output_path` 用新的 `.docx` 路径。
4. `replacements` 覆盖每个需要改写的段落 id；混排段落用 `runs` 按 run id 分别给文字；需要新增段落时用 `additions`（`after` 指定插入位置，`source` 指定克隆样式的段落）；未使用的示例正文段用 `removals` 删除，但只能删除 `can_remove: true` 的段落。
5. 工具保留段落样式、页面设置、页眉页脚、编号、表格与嵌入字体，并在返回前重新读取结果。

需要核对时用 `office_docx_inspect` 读取工作区中的任意 `.docx`，确认段落文本与字体。交付前用 `office_docx_validate` 检查段落、样式、页眉页脚与嵌入字体；未编辑或未校验的 `office-templates/` 副本会被 present 门禁拒绝。

### Excel

用宿主可用的表格工具（例如 Python openpyxl）打开复制出的 `.xlsx` 副本，只修改需要的单元格，保留公式、工作表、图表和样式。写公式后重算并核对关键数值，再交付最终文件。

## 4. 交付检查

- 事实：数字、单位、统计口径、人名、日期都来自当前材料；缺失字段写“待确认”。
- 结构：模板原有章节、工作表与版式保留；删除的只是与当前任务无关的示例段落。
- 版式：Word 的标题层级、表格列宽、页码字段仍在；Excel 的公式与图表仍可计算。
- 路径：只交付工作区内的新文件，不覆盖模板原件。

## 5. 边界

本插件不包含上游的浏览器编排面板与会话模式服务，也不绑定宿主私有 Python 运行时。需要 Word 结构级改写时使用 `office_template_write`；需要复杂表格计算时使用当前环境实际可用的工具，并在不可用时说明缺什么。

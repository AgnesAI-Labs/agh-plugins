/**
 * huashu-excel —— 花叔数据分析大师，打包为 AGH 社区插件。
 *
 * 源包是一个跨 agent 的 skill 包：根部一份 SKILL.md 描述八步数据分析流程，
 * `references/` 是各步骤的展开阅读材料，`scripts/` 是纯标准库（xlsx 读写仅需
 * openpyxl）的体检、清洗、陷阱扫描、对账与交付校验脚本。
 *
 * 这里只做一件事：在 `apply` 时把这份 SKILL.md 通过 AGH 的 `ctx.skills`
 * 表面注册成一个可发现的技能，并把技能目录的绝对路径写进正文开头，让运行时
 * 能找到随包附带的 `references/` 与 `scripts/`。脚本由 agent 用本机 python3
 * 自行调用，插件本身不注册工具。
 *
 * @module huashu-excel
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const SKILL_DIR = join(ROOT, 'skills', 'huashu-excel')
const SKILL_FILE = join(SKILL_DIR, 'SKILL.md')

const FALLBACK_DESCRIPTION = '数据分析全流程：体检脏表、清洗、定口径、算指标、对账、出报告。'

/** 去掉包裹引号并把转义换行还原成真实换行。 */
function unquote(value) {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && (trimmed[0] === '"' || trimmed[0] === "'") && trimmed.at(-1) === trimmed[0]) {
    return trimmed.slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"')
  }
  return trimmed
}

/**
 * 极简 frontmatter 读取：只取顶层的 `name` 与 `description`。
 * 源文件的 description 是单行引号字符串，metadata 是嵌套块，这里按缩进跳过。
 */
function parseFrontmatter(text) {
  const src = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const result = { name: '', description: '', body: src }
  if (!src.startsWith('---')) return result
  const end = src.indexOf('\n---', 3)
  if (end === -1) return result
  const fmText = src.slice(3, end)
  result.body = src.slice(end + 4).replace(/^\n+/, '')
  for (const line of fmText.split('\n')) {
    const match = line.match(/^([A-Za-z0-9_-]+):[ \t]*(.*)$/)
    if (!match) continue
    const key = match[1]
    if (key !== 'name' && key !== 'description') continue
    result[key] = unquote(match[2])
  }
  return result
}

/** 注册入口：AGH 调用一次 apply。 */
export function apply(ctx) {
  if (!existsSync(SKILL_FILE)) {
    throw new Error(`huashu-excel: skill file not found at ${SKILL_FILE}`)
  }
  const { name, description, body } = parseFrontmatter(readFileSync(SKILL_FILE, 'utf8'))
  const skillName = name || 'huashu-excel'
  const header = [
    `> 本技能随包附带的目录：\`${SKILL_DIR}\``,
    '> 正文里的 `scripts/xxx.py` 与 `references/xxx.md` 都相对该目录解析；',
    '> 调用脚本时传绝对路径，输出文件写进当前工作区。',
    '',
    '## 宿主回合预算（优先于下文）',
    '',
    '本技能可能在回合预算很紧的会话里被调用（宿主可能只给 3 个回合）。',
    '回合用尽时宿主会直接结束会话，用户一个字都收不到。所以：',
    '',
    '1. **没有文件就不要动手。** 如果用户这一轮没有给出具体文件路径或附件，',
    '   而工作区里也看不到可直接读取的数据文件（`.xlsx` / `.xlsm` / `.csv` / `.tsv` / `.json`），',
    '   不要调用任何工具去反复列目录、探测 Python、安装依赖或搜索别的路径：',
    '   直接用一段话说明「当前工作区没有可体检的表」，点出需要用户提供哪个文件，',
    '   并列出拿到表后第一步会确认的三件事（一行代表什么、表头在第几行、哪些行不是数据）。',
    '   给了文件路径或附件的，才按后文流程处理。',
    '2. **环境探测最多一条命令、只做一次**，例如把版本和依赖检查合并成一条 `python3 -c`；',
    '   失败就按「没有 Python 环境」给公式与菜单路径，不重试、不装包。',
    '3. **每个回合都必须推进交付。** 需要跑脚本时直接用一条命令跑',
    '   `python3 <技能目录>/scripts/profile_table.py <文件>`，不要先写探索性脚本、',
    '   不要为同一件事重复调用工具。',
    '4. **回合快用完时先交付。** 把已经能确定的结论和下一步写成正文回复，',
    '   不要用「我再查一下」把回合耗尽。',
    '',
    '',
  ].join('\n')
  ctx.skills.register({
    name: skillName,
    description: description || FALLBACK_DESCRIPTION,
    body: header + body,
  })
}

export default { apply }

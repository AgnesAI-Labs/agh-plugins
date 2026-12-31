// StudyMate 学习技能包（AGH 插件入口）。
//
// 上游 StudyMate 是一个「学习工作区 + 角色技能」的教学插件：总控技能负责开场恢复
// 共享记忆与科目，其余角色技能（课程设计、讲解、出题、采图、资料收集、档案维护……）
// 各自管一段流程。本包把其中随包发布的 12 份 SKILL.md 原样搬进 AGH 的 skills 面，
// 每份文档在 apply 时从包内文件读出来交给 ctx.skills.register。
//
// 上游的工具层（studymate_* 原生工具、任务域、实验域、阅读端路由）依赖宿主的
// schema 运行时与工作区 vault，不在本包的注册面上；技能正文描述的文件级工作流
// 仍然按原样可用。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const SKILL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'skills')

/** 随包发布的技能目录名；与 skills/<name>/SKILL.md 一一对应。 */
export const SKILL_NAMES = [
  'learning-system',
  'learning-discovery',
  'curriculum-designer',
  'lesson-design',
  'learning-coach',
  'layered-practice',
  'practice-evaluator',
  'evidence-check',
  'resource-scout',
  'image-scout',
  'record-keeping',
  'local-qa',
]

/** 拆出 SKILL.md 的 frontmatter（只取 name/description）与正文。 */
function parseSkillDocument(raw) {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!text.startsWith('---\n')) return { fields: {}, body: text.trim() }
  const end = text.indexOf('\n---\n', 4)
  if (end < 0) return { fields: {}, body: text.trim() }
  const fields = {}
  for (const line of text.slice(4, end).split('\n')) {
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line)
    if (match) fields[match[1]] = match[2].trim().replace(/^["']|["']$/g, '')
  }
  return { fields, body: text.slice(end + 5).trim() }
}

/** 上游把这两份说明放在技能目录的 references/ 下；这里整份并进正文，避免链接悬空。 */
const REFERENCE_APPENDIX = {
  'learning-system': 'references-tools.md',
  'learning-discovery': 'references-directions.md',
}

/** 读一份随包技能文档。 */
export function readSkill(name) {
  const raw = readFileSync(path.join(SKILL_DIR, name, 'SKILL.md'), 'utf8')
  const { fields, body } = parseSkillDocument(raw)
  if (!body) throw new Error(`技能「${name}」的正文是空的`)
  let full = body
  const appendix = REFERENCE_APPENDIX[name]
  if (appendix) {
    const extra = readFileSync(path.join(SKILL_DIR, name, appendix), 'utf8').trim()
    if (extra) full = `${body}\n\n---\n\n${extra}`
  }
  return {
    name: fields.name || name,
    description: fields.description || `StudyMate 技能：${name}`,
    body: full,
  }
}

export const inject = ['skills']

/** AGH 插件入口：把 12 份技能登记到 skills 面。 */
export async function main(ctx) {
  if (typeof ctx?.skills?.register !== 'function') {
    throw new Error('当前宿主没有 ctx.skills：StudyMate 的技能包注册不了（需要带 skills 服务的组合）')
  }
  for (const name of SKILL_NAMES) {
    const skill = readSkill(name)
    ctx.skills.register({
      name: skill.name,
      description: skill.description,
      body: skill.body,
    })
  }
}

/** 兼容别名：按 AGH 插件的 apply 命名习惯也导出一份。 */
export { main as apply }

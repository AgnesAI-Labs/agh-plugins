// AGH 社区插件：Oil UI 原生工具与 Skill。
// 上游（上游 Oil UI 宿主插件）把 Oil UI 的设计流程接进 AGH；本插件保留
// 五个原生工具的语义，改由 AGH 社区插件可用的 ctx.tools / ctx.skills 面表达：
//   - oil_ui_skill_status：Skill 版本、更新状态、生图来源与 oiloil 余额；
//   - oil_ui_explorer：把候选 HTML 打包成独立单文件风格对比页；
//   - oil_ui_shoot：本地 Chrome 截图（视口、整页、元素、状态与交互步骤）；
//   - oil_ui_media：公有领域素材检索与下载（记录署名与许可）；
//   - oil_ui_image：本机 image-gen 或 oiloil 生图。
// 宿主 System Prompt 注入、斜杠命令、子代理评审手册与 Pro Provider 属于
// 宿主内部面，社区插件不可表达，由内置 Skill 文本与工具说明替代。
// 任何失败都返回 { content: [{ type: "text", text }], isError: true }，绝不抛出未捕获异常。

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildExplorer } from './lib/explorer.mjs'
import { generateImage } from './lib/image.mjs'
import { media } from './lib/media.mjs'
import { shoot } from './lib/shoot.mjs'
import { skillStatus } from './lib/status.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')
const here = path.dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(readFileSync(path.join(here, 'package.json'), 'utf8'))

const str = (description) => ({ [Kind]: 'String', type: 'string', description })
const bool = (description) => ({ [Kind]: 'Boolean', type: 'boolean', description })
const int = (description) => ({ [Kind]: 'Integer', type: 'integer', description })
const num = (description) => ({ [Kind]: 'Number', type: 'number', description })
const any = (description) => ({ [Kind]: 'Any', description })
const opt = (schema) => ({ ...schema, [Optional]: 'Optional' })
const arr = (items, description) => ({ [Kind]: 'Array', type: 'array', items, description })
const schema = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties,
  ...(required.length ? { required } : {}),
})

const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] })
const json = (value) => text(JSON.stringify(value, null, 2))
const failure = (value) => ({ content: [{ type: 'text', text: value }], isError: true })

function describeError(error) {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/\s+/g, ' ').trim().slice(0, 800) || '未知错误'
}

function workspaceOf() {
  return process.cwd()
}

async function resolveVisibleSkill(ctx, cwd) {
  const registry = ctx?.skills
  if (!registry || typeof registry.get !== 'function') return null
  try {
    return (await registry.get('oil-ui-pro', { cwd })) ?? (await registry.get('oil-ui', { cwd })) ?? null
  } catch {
    return null
  }
}

export const main = {
  name: pkg.name,
  inject: ['tools', 'skills'],
  apply,
}

export default main

async function apply(ctx) {
  const disposers = []
  try {
    disposers.push(
      ctx.tools.register({
        name: 'oil_ui_skill_status',
        description:
          '核对当前内置 Oil UI Skill 的原文版本、更新状态、生图来源（image-gen / oiloil / 无）与 oiloil 登录余额。宿主状态优先于脚本探测；仅在用户明确要求时传 update=true。',
        parameters: schema({ update: opt(bool('仅在用户明确要求时查询更新状态。')) }),
        meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true },
        async execute(args) {
          try {
            const cwd = workspaceOf()
            return json(await skillStatus({ cwd, update: Boolean(args?.update), visible: await resolveVisibleSkill(ctx, cwd) }))
          } catch (error) {
            return failure(`[oil_ui_skill_status] ${describeError(error)}`)
          }
        },
      }),
    )

    disposers.push(
      ctx.tools.register({
        name: 'oil_ui_explorer',
        description:
          '从 manifest.json、候选目录或多个 HTML 文件生成内嵌本地 CSS/脚本/图片的独立单文件风格对比页 style-explorer.html，并返回预览地址。',
        parameters: schema({
          manifest: opt(any('对比页清单对象、JSON 字符串或工作区内路径；目录内有 manifest.json 时优先读取。')),
          inputs: opt(any('候选目录或 HTML 文件路径，支持数组或逗号分隔字符串。')),
          out: opt(str('对比页输出路径，默认 style-explorer.html。')),
          title: opt(str('对比页标题。')),
          brief: opt(str('设计需求摘要。')),
          request: opt(str('设计需求，作为 brief 的别名。')),
        }),
        meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
        async execute(args) {
          try {
            return json(await buildExplorer(workspaceOf(), args ?? {}))
          } catch (error) {
            return failure(`[oil_ui_explorer] ${describeError(error)}`)
          }
        },
      }),
    )

    disposers.push(
      ctx.tools.register({
        name: 'oil_ui_shoot',
        description:
          '用本机 Chrome/Chromium 对本地 HTML、候选目录或页面地址截图：支持多目标、多尺寸、视口、整页、0.5 倍缩略图、状态参数、附加查询、CSS 选择器裁剪、等待与交互步骤。本地文件自动以工作目录启动静态服务。',
        parameters: schema({
          target: any('本地 HTML 文件、候选目录、HTTP(S) 地址，或多目标数组/逗号分隔路径。'),
          out: opt(str('输出 PNG 文件路径；多图、录屏或证据集时传目录。')),
          mode: opt(str('执行模式：shot（单图/多图）、compare（像素比对）、evidence（交付证据集）。')),
          before: opt(str('比较前的本地图像路径，作为 compare 的别名。')),
          after: opt(str('比较后的本地图像路径；传入后生成并排对比。')),
          compare: opt(str('用于像素比较的本地参考图路径。')),
          size: opt(str('视口尺寸或预设，默认 1440x900；支持 desktop、mobile、1440x900，可逗号分隔多个。')),
          viewport: opt(str('视口尺寸，作为 size 的别名。')),
          states: opt(any('状态名称数组或逗号分隔字符串，通过地址参数打开。')),
          param: opt(str('状态地址参数名，默认 state。')),
          query: opt(str('附加到页面地址的查询参数，如 theme=dark&lang=zh。')),
          zoom: opt(any('截图像素倍数，默认 1；支持数值、逗号分隔字符串或倍数数组。')),
          fullPage: opt(bool('是否截取整页。')),
          thumb: opt(bool('0.5 倍分辨率快速缩略图。')),
          mask: opt(bool('是否生成遮字图。')),
          sheet: opt(bool('是否生成联系表。')),
          noSheet: opt(bool('多目标批量截图时不自动生成 sheet.png。')),
          mark: opt(str('截图标注规则，如 1=.open。')),
          selector: opt(str('只截取匹配 CSS 选择器的元素区域。')),
          steps: opt(any('交互动作，如 "click #open; wait 300"；支持 click、hover、scroll、type、wait。')),
          record: opt(any('是否录屏，兼容字符串 true/false。')),
          entry: opt(bool('是否在打开页面前开始录屏。')),
          holdMs: opt(int('交互后的停留时长，单位毫秒，范围 0–120000。')),
          motion: opt(any('是否探测动效，兼容字符串 true/false。')),
          evidence: opt(bool('是否生成整套证据；配合 frames 用序列图代替视频。')),
          stitch: opt(any('拼图输入，每项是本地图像路径或含 path、label、matchWidth 或 scale 的对象。')),
          crop: opt(str('拼图统一比例后裁切的公共区域，格式 x,y,width,height。')),
          columns: opt(int('拼图或录屏帧序列的列数。')),
          frames: opt(any('动效序列图帧数，范围 2–120；仅加 record 时同时编码视频。')),
          waitMs: opt(int('截图前等待时长，单位毫秒，范围 0–120000。')),
          timeoutScale: opt(num('截图引擎内部超时倍数。')),
          dryRun: opt(bool('仅验证参数与浏览器可用性，不启动截图。')),
          timeoutMs: opt(int('工具总超时时长，单位毫秒，最大 900000。')),
        }),
        meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false },
        async execute(args) {
          try {
            const result = await shoot(workspaceOf(), args ?? {})
            return result.ok ? json(result) : failure(`[oil_ui_shoot] ${result.agentInstruction || result.reason}`)
          } catch (error) {
            return failure(`[oil_ui_shoot] ${describeError(error)}`)
          }
        },
      }),
    )

    disposers.push(
      ctx.tools.register({
        name: 'oil_ui_media',
        description:
          '从博物馆馆藏与开放版权图库检索真实素材，返回带编号的候选列表，并把选中的素材下载到当前工作目录，自动记录 SOURCES.md 署名与许可信息。',
        parameters: schema({
          action: opt(str('search、preview、fetch 或 search_and_fetch；传 refs 时默认 fetch。')),
          query: opt(str('搜索关键词；支持用 | 分隔多个备选词。')),
          refs: opt(any('缓存候选编号（如 C1）或直接下载的素材 URL，支持数组或逗号分隔字符串。')),
          dir: opt(str('素材输出目录，默认 assets/media。')),
          out: opt(str('单文件下载时的输出路径；不可覆盖已有文件，除非 force。')),
          kind: opt(str('素材类别，如 all、texture、design、photo、map、video。')),
          use: opt(str('素材用途：page、reference 或 all。')),
          limit: opt(int('最多返回的候选数，范围 1–30。')),
          sources: opt(any('按来源筛选，支持数组或逗号分隔字符串。')),
          sheet: opt(bool('是否生成候选或已下载素材的联系表 PNG。')),
          maps: opt(any('贴图通道，如 diffuse、roughness、normal、all。')),
          resolution: opt(str('贴图分辨率，如 1k。')),
          videoSize: opt(str('视频版本，如 medium、small、preview、orig。')),
          note: opt(str('下载素材的来源或用途说明。')),
          refresh: opt(bool('是否忽略缓存重新搜索。')),
          force: opt(bool('允许覆盖已有输出文件。')),
          force: opt(bool('允许覆盖已有输出文件。')),
          timeoutMs: opt(int('工具总超时时长，单位毫秒，最大 900000。')),
        }),
        meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
        async execute(args) {
          try {
            return json(await media(workspaceOf(), args ?? {}))
          } catch (error) {
            return failure(`[oil_ui_media] ${describeError(error)}`)
          }
        },
      }),
    )

    disposers.push(
      ctx.tools.register({
        name: 'oil_ui_image',
        description:
          '默认优先调用本机 image-gen，不可用时使用 oiloil 生图；preferences.json 指定 oiloil 且已登录时优先 oiloil（余额不足、登录失效时自动回退）。在当前工作目录生成图片（mode=generate）或基于参考图编辑（mode=edit）。',
        parameters: schema(
          {
            prompt: str('生成或编辑图片的提示词描述。'),
            mode: opt(str('generate（文生图）或 edit（基于参考图改图）；传 images 时默认 edit。')),
            out: opt(str('输出路径，默认 assets/generated.png。')),
            images: opt(arr(str('工作区内的参考图路径。'), '参考图路径；本机 image-gen 支持 1–16 张，oiloil 支持 1 张。')),
            size: opt(str('分辨率，1K、2K、4K 或 宽x高；本机 image-gen 也支持 auto。')),
            background: opt(str('背景类型：auto、opaque 或 transparent。')),
            model: opt(str('可选的图片模型标识（仅本机 image-gen 支持）。')),
            force: opt(bool('允许覆盖已有输出文件，默认 false。')),
            timeoutMs: opt(int('工具总超时时长，单位毫秒，最大 900000。')),
          },
          ['prompt'],
        ),
        meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
        async execute(args) {
          try {
            const input = args && typeof args === 'object' ? args : {}
            return json(await generateImage(workspaceOf(), input))
          } catch (error) {
            return failure(`[oil_ui_image] ${describeError(error)}`)
          }
        },
      }),
    )

    for (const skill of bundledSkills()) {
      try {
        disposers.push(ctx.skills.register(skill))
      } catch {
        // 宿主可能已安装同名 Skill；保留内置文本，不阻断插件启动。
      }
    }
  } catch (error) {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {}
    }
    throw error
  }

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {}
    }
  }
}

function bundledSkills() {
  const definitions = [
    { name: 'oil-ui', file: path.join(here, 'skills', 'oil-ui', 'SKILL.md') },
    { name: 'oil-ux', file: path.join(here, 'skills', 'oil-ui', 'skills', 'oil-ux', 'SKILL.md') },
    { name: 'oil-motion-effect', file: path.join(here, 'skills', 'oil-ui', 'skills', 'oil-motion-effect', 'SKILL.md') },
  ]
  const skills = []
  for (const definition of definitions) {
    let body
    try {
      body = readFileSync(definition.file, 'utf8')
    } catch {
      continue
    }
    const raw = /^description:\s*([\s\S]*?)(?:\n[a-zA-Z_]+:|\n---)/m.exec(body)?.[1] ?? ''
    const description = raw.replace(/^["']|["']$/g, '').replace(/\s+/g, ' ').trim().slice(0, 900)
    skills.push({ name: definition.name, description: description || `Oil UI 配套 Skill：${definition.name}`, body })
  }
  return skills
}

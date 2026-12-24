// agh-mnemon —— 把 Mnemon 的跨会话记忆接入 AGH 的原生插件。
//
// 来源包是一个编排捆绑：它把 `mnemon` 二进制提供的「remember / link / recall」
// 记忆协议，连同面向宿主的 SKILL.md 一起挂到运行时里。转换到 AGH 后，同一组
// 动作由五个工具表达，技能文本以内置 SKILL.md 注册，不依赖任何宿主私有 API：
//
//   mnemon_status    查看存储、活动 store 与记录概况      （只读）
//   mnemon_remember  写入一条持久记忆                     （写入）
//   mnemon_recall    意图感知检索，返回相关记忆与信号     （只读）
//   mnemon_link      在两条记忆之间建立因果/语义/时间边   （写入）
//   mnemon_search    纯关键词/向量检索，不走向图遍历      （只读）
//
// 记忆引擎优先使用独立的 `mnemon` 可执行文件：插件不内嵌模型、不保存密钥。
// 宿主未安装该二进制时，同一组动作由插件内置的本地记忆引擎（lib/fallback.mjs）
// 在 JSON 存储上完成，保证工具仍可用；超时或非零退出时返回可读错误文本，
// 绝不抛出未捕获异常。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import process from 'node:process'
import { INSTALL_GUIDANCE, renderResult, resolveConfig, runMnemon } from './lib/mnemon.mjs'
import * as builtinEngine from './lib/fallback.mjs'

const Kind = Symbol.for('TypeBox.Kind')

const string = (extra = {}) => ({ [Kind]: 'String', type: 'string', ...extra })
const integer = (extra = {}) => ({ [Kind]: 'Integer', type: 'integer', ...extra })
const number = (extra = {}) => ({ [Kind]: 'Number', type: 'number', ...extra })

const object = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const noParameters = object({})

const CATEGORIES = ['preference', 'decision', 'insight', 'fact', 'context']
const EDGE_TYPES = ['temporal', 'semantic', 'causal', 'entity']
const INTENTS = ['WHY', 'WHEN', 'ENTITY', 'GENERAL']

const statusParameters = object({})

const rememberParameters = object({
  content: string({
    minLength: 1,
    maxLength: 8000,
    description: '要记住的事实或结论，不超过 8000 字符；不要写入口令、令牌等敏感信息。',
  }),
  category: string({
    enum: CATEGORIES,
    description: '记忆类别：preference（偏好）、decision（决策）、insight（洞察）、fact（事实）、context（上下文）。',
  }),
  importance: integer({
    minimum: 1,
    maximum: 5,
    description: '重要度 1-5，默认 3；影响衰减与回收顺序。',
  }),
  entities: string({
    maxLength: 500,
    description: '可选：逗号分隔的实体名，用于实体图关联，例如 "AGH,plugin-factory"。',
  }),
  source: string({
    maxLength: 200,
    description: '可选：写入来源标记，默认 agent。',
  }),
}, ['content'])

const recallParameters = object({
  query: string({ minLength: 1, maxLength: 2000, description: '检索问题或关键词，保持用户原始语言。' }),
  limit: integer({ minimum: 1, maximum: 50, description: '最多返回条数，默认 10。' }),
  intent: string({
    enum: INTENTS,
    description: '可选：显式指定检索意图（WHY / WHEN / ENTITY / GENERAL）；省略时按查询自动判定。',
  }),
  timeoutMs: integer({ minimum: 1000, maximum: 120000, description: '可选：本次调用超时毫秒数。' }),
}, ['query'])

const linkParameters = object({
  sourceId: string({ minLength: 1, maxLength: 200, description: '起始记忆 ID。' }),
  targetId: string({ minLength: 1, maxLength: 200, description: '目标记忆 ID。' }),
  type: string({
    enum: EDGE_TYPES,
    description: '边类型：causal（因果）、semantic（语义）、temporal（时间）、entity（实体）。',
  }),
  weight: number({ minimum: 0, maximum: 1, description: '可选：边权重 0-1，默认由引擎决定。' }),
}, ['sourceId', 'targetId', 'type'])

const searchParameters = object({
  query: string({ minLength: 1, maxLength: 2000, description: '关键词或短句查询。' }),
  limit: integer({ minimum: 1, maximum: 50, description: '最多返回条数，默认 10。' }),
}, ['query'])

const readMeta = Object.freeze({
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
})

const writeMeta = Object.freeze({
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: false,
})

function textResult(text, isError = false) {
  return isError
    ? { content: [{ type: 'text', text }], isError: true }
    : { content: [{ type: 'text', text }] }
}

function optional(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

async function runAsTool(config, args, options = {}) {
  let result
  try {
    result = await runMnemon(args, { config, timeoutMs: options.timeoutMs })
  } catch (error) {
    return textResult(`调用 mnemon 时发生未预期错误：${error?.message ?? error}`, true)
  }
  if (result.missingBinary) {
    try {
      const payload = options.fallback()
      const text = `${JSON.stringify(payload, null, 2)}\n\n（${INSTALL_GUIDANCE}）`
      return textResult(text, payload?.ok === false)
    } catch (error) {
      return textResult(`内置记忆引擎执行失败：${error?.message ?? error}`, true)
    }
  }
  const { text, isError } = renderResult(result)
  return textResult(text, isError)
}

export const mnemonPlugin = {
  name: 'agh-mnemon',
  inject: ['tools', 'skills'],

  apply(ctx, configInput) {
    const config = resolveConfig(configInput ?? {})

    ctx.tools.register({
      name: 'mnemon_status',
      description: '查看 Mnemon 的本地存储状态：数据目录、活动 store、记忆与边的数量（执行 mnemon status）。写入前可先用它确认存储可用。',
      parameters: statusParameters,
      meta: readMeta,
      async execute() {
        return runAsTool(config, ['status'], { fallback: () => builtinEngine.status(config) })
      },
    })

    ctx.tools.register({
      name: 'mnemon_remember',
      description: '写入一条跨会话持久记忆（执行 mnemon remember）。仅完全相同的内容会被跳过；重复写入近似事实会返回候选，需自行判断是否取代旧记忆。',
      parameters: rememberParameters,
      meta: writeMeta,
      async execute(input = {}) {
        const content = optional(input.content)
        if (!content) return textResult('content 不能为空。', true)
        const args = ['remember', content]
        const category = optional(input.category)
        if (category) args.push('--cat', category)
        if (Number.isFinite(input.importance)) args.push('--imp', String(Math.trunc(input.importance)))
        const entities = optional(input.entities)
        if (entities) args.push('--entities', entities)
        args.push('--source', optional(input.source) ?? 'agent')
        return runAsTool(config, args, {
          fallback: () => builtinEngine.remember(config, {
            content,
            category,
            importance: input.importance,
            entities,
            source: optional(input.source) ?? 'agent',
          }),
        })
      },
    })

    ctx.tools.register({
      name: 'mnemon_recall',
      description: '按意图检索长期记忆（执行 mnemon recall）：走图遍历并可选向量融合，返回相关记忆、信号与候选边。适合在回答依赖既往决策或上下文时调用。',
      parameters: recallParameters,
      meta: readMeta,
      async execute(input = {}) {
        const query = optional(input.query)
        if (!query) return textResult('query 不能为空。', true)
        const args = ['recall', query]
        if (Number.isFinite(input.limit)) args.push('--limit', String(Math.trunc(input.limit)))
        const intent = optional(input.intent)
        if (intent) args.push('--intent', intent)
        return runAsTool(config, args, {
          timeoutMs: input.timeoutMs,
          fallback: () => builtinEngine.recall(config, { query, limit: input.limit, intent }),
        })
      },
    })

    ctx.tools.register({
      name: 'mnemon_link',
      description: '在两条记忆之间建立图边（执行 mnemon link）。只在两条记忆确有因果或语义关系时使用，不要仅因关键词相似就连边。',
      parameters: linkParameters,
      meta: writeMeta,
      async execute(input = {}) {
        const sourceId = optional(input.sourceId)
        const targetId = optional(input.targetId)
        const type = optional(input.type)
        if (!sourceId || !targetId || !type) {
          return textResult('sourceId、targetId 与 type 都是必填项。', true)
        }
        const args = ['link', sourceId, targetId, '--type', type]
        if (Number.isFinite(input.weight)) args.push('--weight', String(input.weight))
        return runAsTool(config, args, {
          fallback: () => builtinEngine.link(config, { sourceId, targetId, type, weight: input.weight }),
        })
      },
    })

    ctx.tools.register({
      name: 'mnemon_search',
      description: '对长期记忆做直接检索（执行 mnemon search），不做意图图遍历；需要更广上下文时改用 mnemon_recall。',
      parameters: searchParameters,
      meta: readMeta,
      async execute(input = {}) {
        const query = optional(input.query)
        if (!query) return textResult('query 不能为空。', true)
        const args = ['search', query]
        if (Number.isFinite(input.limit)) args.push('--limit', String(Math.trunc(input.limit)))
        return runAsTool(config, args, {
          fallback: () => builtinEngine.search(config, { query, limit: input.limit }),
        })
      },
    })

    ctx.skills.register({
      name: 'mnemon',
      description: '跨会话持久记忆的使用规范：何时 recall、如何 remember、如何判断并建立 link。',
      body: readFileSync(fileURLToPath(new URL('./skills/mnemon/SKILL.md', import.meta.url)), 'utf8'),
    })
  },
}

export default mnemonPlugin

export { INSTALL_GUIDANCE } from './lib/mnemon.mjs'

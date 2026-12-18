// Agnes 社区插件：Agent 口播文案（agent events）。
//
// 上游 @open-pets/agent-events 是一个 TypeScript 小库：五个类别的口播文案池
// （thinking / success / error / permission / question），加一条把文案约束成
// 「安全、单行、1-140 字符」的校验规则，供钩子把 Agent 状态说给用户听。
// 它没有宿主入口，因此转换为三个工具加一份技能：
//   - agent_events_pick_speech        ：按类别挑一条文案（可指定下标，便于复现）；
//   - agent_events_validate_speech    ：一次跑完全部安全规则并列出违规原因；
//   - agent_events_list_speech_pools  ：列出全部类别与文案池内容。
// 全部逻辑在本地完成，不联网、不读写文件，随机选取也可以在测试里注入下标复现。

import { readFileSync } from 'node:fs'
import {
  HOOK_SPEECH_CATEGORIES,
  MAX_SPEECH_LENGTH,
  inspectHookSpeech,
  isHookSpeechCategory,
  pickHookSpeech,
  poolSummary,
} from './lib/speech.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

function text(body, isError = false) {
  return isError
    ? { content: [{ type: 'text', text: body }], isError: true }
    : { content: [{ type: 'text', text: body }] }
}

const pickParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    category: {
      [Kind]: 'String',
      type: 'string',
      enum: [...HOOK_SPEECH_CATEGORIES],
      description: '文案类别：thinking（思考中）、success（成功）、error（失败）、permission（需要授权）、question（需要提问）。',
    },
    index: {
      [Kind]: 'Number',
      type: 'number',
      [Optional]: true,
      description: '可选：在池中取第几条（从 0 开始，越界自动夹取）。不给则随机选取，便于在测试或回归里复现同一条文案。',
    },
  },
  required: ['category'],
  additionalProperties: false,
}

const validateParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    message: {
      [Kind]: 'String',
      type: 'string',
      maxLength: 2000,
      description: `要校验的口播文案；规则要求单行、1-${MAX_SPEECH_LENGTH} 字符，且不含代码、URL、文件路径或密钥赋值。`,
    },
  },
  required: ['message'],
  additionalProperties: false,
}

const listParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {},
  required: [],
  additionalProperties: false,
}

function loadSkillBody() {
  const raw = readFileSync(new URL('./SKILL.md', import.meta.url), 'utf8')
  return raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
}

export const main = {
  inject: ['tools', 'skills'],
  apply(ctx) {
    ctx.tools.register({
      name: 'agent_events_pick_speech',
      description:
        'Pick one short user-facing status line for an agent event category (thinking, success, error, permission, question) from the bundled speech pool, then re-validate it against the safety rules before returning it. Pass index to reproduce a specific line deterministically; omit it for a random pick.',
      parameters: pickParameters,
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      async execute({ category, index } = {}) {
        try {
          if (!isHookSpeechCategory(category)) {
            return text(
              `调用失败（INVALID_CATEGORY）：未知类别 ${JSON.stringify(category)}。\n下一步：category 只能是 ${HOOK_SPEECH_CATEGORIES.join('、')} 之一。`,
              true,
            )
          }
          const message = pickHookSpeech(category, { index })
          const check = inspectHookSpeech(message)
          const lines = [
            `类别：${category}`,
            `文案：${message}`,
            `长度：${message.length} 字符`,
            `安全校验：${check.ok ? '通过' : `未通过（${check.violations.map((v) => v.code).join('、')}）`}`,
          ]
          if (!check.ok) {
            return text(`${lines.join('\n')}\n请改用 agent_events_validate_speech 复核自定义文案。`, true)
          }
          return text(lines.join('\n'))
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          return text(`调用失败（PICK_SPEECH_ERROR）：${detail}\n下一步：检查 category 拼写，index 若是负数会被夹取到第一条。`, true)
        }
      },
    })

    ctx.tools.register({
      name: 'agent_events_validate_speech',
      description:
        'Run every agent-events safety rule over one candidate status line and report all violations at once: length 1-140 characters, single line, no code-like syntax, no URLs, no file paths, no secret assignments. Use it before sending any custom message to a user-facing hook.',
      parameters: validateParameters,
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      async execute({ message } = {}) {
        try {
          const result = inspectHookSpeech(message)
          if (result.ok) {
            return text(`校验通过：${result.message}\n长度 ${result.message.length} 字符，单行，未命中代码、URL、路径或密钥规则。`)
          }
          const detail = result.violations.map((v, i) => `${i + 1}. ${v.code} - ${v.reason}`).join('\n')
          return text(
            `校验未通过，共 ${result.violations.length} 条问题：\n${detail}\n下一步：改成一句口语化短句（不超过 ${MAX_SPEECH_LENGTH} 字符），去掉代码片段、链接、路径与密钥字样后重试。`,
            true,
          )
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          return text(`调用失败（VALIDATE_SPEECH_ERROR）：${detail}\n下一步：message 必须是字符串。`, true)
        }
      },
    })

    ctx.tools.register({
      name: 'agent_events_list_speech_pools',
      description:
        'List every agent-events speech category with its message count and the exact pool contents, so you can pick wording that matches the project voice instead of inventing new lines.',
      parameters: listParameters,
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      async execute() {
        try {
          const rows = poolSummary()
          const total = rows.reduce((sum, row) => sum + row.count, 0)
          const body = rows
            .map((row) => `${row.category}（${row.count} 条）\n${row.messages.map((m) => `  - ${m}`).join('\n')}`)
            .join('\n\n')
          return text([`共 ${rows.length} 个类别、${total} 条文案：`, '', body].join('\n'))
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          return text(`调用失败（LIST_POOLS_ERROR）：${detail}\n下一步：重新安装插件；文案池是内置常量，不应读取失败。`, true)
        }
      },
    })

    ctx.skills.register({
      name: 'agent-event-speech',
      description:
        'Agent 口播文案规范：按 thinking/success/error/permission/question 五类挑选短句，并把自定义文案校验成单行、1-140 字符、无代码/URL/路径/密钥的安全文本。',
      body: loadSkillBody(),
    })
  },
}

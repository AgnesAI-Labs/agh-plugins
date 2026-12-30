// AGH 社区插件：梁神工作纪律与关键事实登记（上游 liangshen 预设的 AGH 转换）。
//
// 上游是绑定宿主进程内部的 agent 预设：预设注册表、工具呈现（ptc/原生）、
// 按需工具族分页、Web 杠杆与设置面板、工具调用注记、预测与改写路由都在宿主
// 内部面里。社区插件只能表达 tools / skills / hooks 等公开面，所以本包移植
// 其中不依赖宿主内部的两部分：
//   - liangshen-mode 技能：精简工作纪律（先查现状、保留结果、验证结果、
//     如实报告未完成项；重试副作用前先核对当前状态）；
//   - liangshen_fact_register 工具：会话级关键事实登记，最多 12 条、每条
//     不超过 160 字符，可按标签或原文撤销；context 钩子把登记内容作为
//     `[Working Context: key facts: ...]` 行注入最新消息旁，抵消长会话遗忘。
//
// 任何失败都以 { content: [{ type: 'text', text }], isError: true } 返回可读
// 说明，绝不抛出未捕获异常。

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const Kind = Symbol.for('TypeBox.Kind')

const here = path.dirname(fileURLToPath(import.meta.url))

const MAX_FACT_CHARS = 160
const MAX_FACTS = 12
const MAX_TAG_CHARS = 48

const SKILL_NAME = 'liangshen-mode'
const SKILL_PATH = path.join(here, 'skills', SKILL_NAME, 'SKILL.md')
const SKILL_DESCRIPTION =
  '长任务的精简工作纪律：先读当前状态再动手，保留有用结果，验证请求的结果，如实报告未完成项；用 liangshen_fact_register 钉住硬约束、已确认决策和已失败路径。'

/** 会话键 -> 已登记事实列表（按登记顺序，最新在尾部）。 */
const ledgers = new Map()

function ledgerKey(context) {
  const key = context?.session?.key
  return typeof key === 'string' && key !== '' ? key : '__default__'
}

function ledgerFor(key) {
  let facts = ledgers.get(key)
  if (facts === undefined) {
    facts = []
    ledgers.set(key, facts)
  }
  return facts
}

/** 事实是单行锚点：折叠换行与连续空白，再按上限截断。 */
function trimFact(value, limit) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim().slice(0, limit)
}

function readArguments(raw) {
  if (raw === null || typeof raw !== 'object') return {}
  return raw
}

function renderLedger(facts) {
  if (facts.length === 0) return 'no key facts pinned'
  return facts
    .map((entry) => {
      const tag = entry.tag === undefined ? '' : ` [${entry.tag}]`
      return `- ${entry.text}${tag}`
    })
    .join('\n')
}

function pinFact(facts, text, tag) {
  if (facts.some((entry) => entry.text === text)) {
    return `Already pinned: "${text}".`
  }
  facts.push(tag === undefined ? { text } : { text, tag })
  if (facts.length > MAX_FACTS) facts.splice(0, facts.length - MAX_FACTS)
  return `Pinned${tag === undefined ? '' : ` under tag "${tag}"`}: "${text}". It rides the working-context line from the next step on.`
}

function revokeFact(facts, revoke) {
  let removed = 0
  for (let index = facts.length - 1; index >= 0; index -= 1) {
    const entry = facts[index]
    if (entry.tag === revoke || entry.text === revoke) {
      facts.splice(index, 1)
      removed += 1
    }
  }
  if (removed === 0) return `No pinned fact matches "${revoke}" under that tag or exact text.`
  return `Revoked ${removed} pinned fact${removed === 1 ? '' : 's'} under "${revoke}".`
}

function textResult(text) {
  return { content: [{ type: 'text', text }] }
}

function failure(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

const parameters = {
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  properties: {
    fact: {
      [Kind]: 'String',
      type: 'string',
      maxLength: MAX_FACT_CHARS,
      description:
        'The single-line fact to pin (for example "User requires TypeScript strict mode, no any"). Omit when revoking.',
    },
    tag: {
      [Kind]: 'String',
      type: 'string',
      maxLength: MAX_TAG_CHARS,
      description:
        'An optional short tag naming the fact\'s topic (for example "constraints", "auth-decision") so it can be revoked by tag later.',
    },
    revoke: {
      [Kind]: 'String',
      type: 'string',
      maxLength: MAX_FACT_CHARS,
      description:
        'Revoke every pinned fact under this tag (or matching this exact text). When set, the fact field is ignored.',
    },
  },
}

export async function apply(ctx) {
  // 技能正文在 apply 内读取：技能目录缺失时只让这次注册失败，
  // 不会连整体 import 一起打断。
  const skillBody = readFileSync(SKILL_PATH, 'utf8')
  const disposers = []
  try {
    disposers.push(
      ctx.tools.register({
        name: 'liangshen_fact_register',
        description: [
          'Pin one key fact into this session working context — the line the runtime projects beside the newest message every step. Use it for what a long session must not lose: a hard user constraint, a confirmed architecture decision, a path that already failed.',
          `A fact is one short line (<= ${MAX_FACT_CHARS} chars); at most ${MAX_FACTS} stay pinned, the oldest dropping off. Pass the same text again to no-op; pass revoke with a fact tag (or its exact text) to unpin everything under it.`,
          'Pin sparingly: the register rides the guaranteed-attention window, and flooding it dilutes every other fact.',
          'A pinned fact is an anchor, not current state: it is republished verbatim, so re-read its subject before planning on it, and revoke the entry once the subject is settled.',
          'Calling with no fact and no revoke lists the current register.',
        ].join('\n'),
        parameters,
        meta: {
          isReadOnly: false,
          isDestructive: false,
          isConcurrencySafe: true,
          isOpenWorld: false,
        },
        async execute(args, context) {
          try {
            const facts = ledgerFor(ledgerKey(context))
            const input = readArguments(args)
            const revoke = trimFact(input.revoke, MAX_FACT_CHARS)
            if (revoke !== '') {
              const outcome = revokeFact(facts, revoke)
              return textResult(`${outcome}\n\nCurrent register:\n${renderLedger(facts)}`)
            }
            const fact = trimFact(input.fact, MAX_FACT_CHARS)
            if (fact === '') {
              return textResult(`Current register:\n${renderLedger(facts)}`)
            }
            const tag = trimFact(input.tag, MAX_TAG_CHARS)
            const outcome = pinFact(facts, fact, tag === '' ? undefined : tag)
            return textResult(`${outcome}\n\nCurrent register:\n${renderLedger(facts)}`)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            return failure(`[liangshen_fact_register] Could not update the fact register: ${message}`)
          }
        },
      }),
    )

    disposers.push(
      ctx.skills.register({
        name: SKILL_NAME,
        description: SKILL_DESCRIPTION,
        body: skillBody,
      }),
    )

    disposers.push(
      ctx.hooks.register('context', async (_payload, context) => {
        const facts = ledgers.get(ledgerKey(context))
        if (facts === undefined || facts.length === 0) return {}
        const rendered = facts
          .map((entry) => (entry.tag === undefined ? entry.text : `${entry.text} [${entry.tag}]`))
          .join(' ; ')
        return {
          additionalContext: `[Working Context: key facts: ${rendered}]`,
          refreshOnRequest: true,
        }
      }),
    )
  } catch (error) {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // 清理失败不掩盖原始错误。
      }
    }
    throw error
  }

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // 卸载时忽略单个注册器的失败。
      }
    }
  }
}

export const main = {
  name: '@linxin666/agh-liangshen',
  inject: ['tools', 'skills', 'hooks'],
  apply,
}

export default main

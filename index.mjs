// Agnes 社区插件：OpenPets 插件 SDK（SDK4 / npm major 5）。
//
// 上游包是 OpenPets 桌面应用的插件契约：类型声明 + 一个不依赖 Electron 的确定性测试
// 工具。宿主应用在插件沙箱里注入 `OpenPetsPlugin` 全局，插件作者写一个浏览器风格的
// JS 文件即可。上游没有可以直连的服务器，也没有 MCP 端点，所以本插件不改协议，只把
// 契约本身搬到工作区：
//   1. `openpets_sdk_reference` 按主题给出 SDK4 的权限、ctx 命名空间、气泡/命令/定时
//      规格与方法到权限的对照表；
//   2. `openpets_plugin_doctor` 对照清单里声明的权限，检查源码中的 `ctx.*` 调用，指出
//      缺失的权限与非法取值，只做文本分析，不执行插件代码；
//   3. `openpets-plugin-sdk` 技能说明怎么写、怎么测一个插件。
//
// 上游测试工具（createTestHarness）需要把插件源码放进 Node 里跑，宿主侧没有等价沙箱，
// 所以本插件只给静态检查，不声称能替代测试工具。

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { renderIndex, renderTopic, topicNames } from './lib/reference.mjs'
import { inspectPlugin, renderReport } from './lib/doctor.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const skillsDir = path.join(here, 'skills')

const Kind = Symbol.for('TypeBox.Kind')
const TypeBoxOptional = Symbol.for('TypeBox.Optional')

const readOnlyMeta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
}

const topics = topicNames()

const referenceParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    topic: {
      [Kind]: 'String',
      [TypeBoxOptional]: 'Optional',
      type: 'string',
      enum: topics,
      description: 'Which part of the SDK4 contract to print. Omit it for the topic index.',
    },
  },
  additionalProperties: false,
}

const doctorParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    manifest: {
      [Kind]: 'String',
      [TypeBoxOptional]: 'Optional',
      type: 'string',
      description: 'The plugin manifest (manifest.json) as JSON text. Parsed, never executed.',
    },
    source: {
      [Kind]: 'String',
      [TypeBoxOptional]: 'Optional',
      type: 'string',
      description: 'The plugin entry file as text. Scanned for `ctx.<namespace>.<method>(` calls only.',
    },
  },
  additionalProperties: false,
}

function textResult(text) {
  return { content: [{ type: 'text', text }] }
}

function failure(action, error) {
  const message = error instanceof Error ? error.message : String(error)
  return {
    content: [{ type: 'text', text: `${action} failed: ${message}\nNext: pass the plugin text as plain strings and retry.` }],
    isError: true,
  }
}

function referenceReport(args) {
  const requested = typeof args?.topic === 'string' ? args.topic.trim() : ''
  if (!requested) {
    return textResult(`${renderIndex()}\n\nPass \`topic\` with one of: ${topics.join(', ')}.`)
  }
  const rendered = renderTopic(requested)
  if (rendered) return textResult(rendered)
  return textResult(`Unknown topic \`${requested}\`. Available topics: ${topics.join(', ')}.\n\n${renderIndex()}`)
}

function doctorReport(args) {
  const result = inspectPlugin({ manifest: args?.manifest, source: args?.source })
  return textResult(renderReport(result))
}

function parseSkill(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  if (!match) throw new Error('SKILL.md has no frontmatter')
  const fields = {}
  for (const line of match[1].split(/\r?\n/)) {
    const parsed = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(line)
    if (parsed && !Object.hasOwn(fields, parsed[1])) fields[parsed[1]] = parsed[2].replace(/^["']|["']$/g, '')
  }
  if (!fields.name || !fields.description) throw new Error('SKILL.md has no name or description')
  return { name: fields.name, description: fields.description, body: text.slice(match[0].length).trim() }
}

export async function apply(ctx) {
  ctx.tools.register({
    name: 'openpets_sdk_reference',
    description:
      'Print one part of the OpenPets SDK4 plugin contract: the permission list, the ctx namespaces, a ctx-method-to-permission table, or the bubble, command, schedule, event, asset, companion, config and test-kit shapes. Read-only, local.',
    parameters: referenceParameters,
    meta: readOnlyMeta,
    async execute(args) {
      try {
        return referenceReport(args)
      } catch (error) {
        return failure('Reading the SDK4 contract', error)
      }
    },
  })

  ctx.tools.register({
    name: 'openpets_plugin_doctor',
    description:
      'Check an OpenPets plugin manifest against the ctx.* calls in its source: unknown or deprecated permissions, bad config field types, ids that break the documented shapes, and permissions a call needs but the manifest does not declare. Reads text only; never runs plugin code.',
    parameters: doctorParameters,
    meta: readOnlyMeta,
    async execute(args) {
      try {
        return doctorReport(args)
      } catch (error) {
        return failure('Checking the plugin manifest', error)
      }
    },
  })

  const skillFile = path.join(skillsDir, 'openpets-plugin-sdk', 'SKILL.md')
  const skill = parseSkill(readFileSync(skillFile, 'utf8'))
  ctx.skills.register({
    name: skill.name,
    description: skill.description,
    body: skill.body,
  })
}

export const main = { apply }
export default { apply }

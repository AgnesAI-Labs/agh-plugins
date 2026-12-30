/* Mermaid diagrams — host half.
 *
 * The browser module (`client/index.js`) owns rendering: it watches finished mermaid
 * code fences in the transcript, renders them with the runtime bundled under
 * `assets/mermaid/`, and leaves every failure as the untouched code block.
 *
 * This half never renders and never touches the filesystem: the host loads the plugin from
 * a runtime snapshot that contains the imported module graph only, so the inventory and the
 * skill body are compiled into `lib/inventory.mjs` and `lib/skill-body.mjs` by
 * `tools/build-inventory.mjs`.
 */

import { summarize } from './lib/runtime.mjs'
import { SKILL_BODY } from './lib/skill-body.mjs'

const Kind = Symbol.for('TypeBox.Kind')

const obj = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})
const str = (description) => ({ [Kind]: 'String', type: 'string', description })
const bool = (description) => ({ [Kind]: 'Boolean', type: 'boolean', description })

const text = (value) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
})
const failure = (message) => ({
  content: [{ type: 'text', text: message }],
  isError: true,
})

const zh = (locale) => String(locale || '').toLowerCase().startsWith('zh')

const MODULE_PREVIEW = 20

function moduleLines(modules, verbose) {
  const shown = verbose ? modules : modules.slice(0, MODULE_PREVIEW)
  const lines = shown.map((name) => `- ${name}`)
  if (shown.length < modules.length) lines.push(`… ${modules.length - shown.length} more (pass verbose for the full list)`)
  return lines
}

function inventoryText(locale, verbose = false) {
  const summary = summarize()
  if (zh(locale)) {
    const lines = [
      `运行时：${summary.runtime} ${summary.version}（${summary.license}）`,
      `入口：${summary.entry}，共 ${summary.fileCount} 个文件，${(summary.totalBytes / 1048576).toFixed(1)} MiB`,
      `最大文件：${summary.largest.path}（${summary.largest.bytes} 字节）`,
      '浏览器半区只保留对话里已完成的 mermaid 围栏，渲染失败一律回落到原代码块。',
      verbose ? '模块清单（全部）：' : `模块清单（前 ${MODULE_PREVIEW} 项）：`,
      ...moduleLines(summary.modules, verbose),
    ]
    return lines.join('\n')
  }
  const lines = [
    `Runtime: ${summary.runtime} ${summary.version} (${summary.license})`,
    `Entry: ${summary.entry}; ${summary.fileCount} files, ${(summary.totalBytes / 1048576).toFixed(1)} MiB`,
    `Largest file: ${summary.largest.path} (${summary.largest.bytes} bytes)`,
    'The browser half only rewrites finished mermaid fences in the transcript; a failed render stays a code block.',
    verbose ? 'Bundled modules (all):' : `Bundled modules (first ${MODULE_PREVIEW}):`,
    ...moduleLines(summary.modules, verbose),
  ]
  return lines.join('\n')
}

export function apply(ctx) {
  const disposers = []

  disposers.push(
    ctx.tools.register({
      name: 'diagram_runtime_inventory',
      description:
        'List the mermaid runtime bundled with the diagrams package: version, license, entry, file count, total bytes, largest file and the bundled module list (first 20 entries unless verbose). Read-only; reads package files only.',
      parameters: obj({
        locale: str('Reply language hint: "zh" for Chinese, anything else for English.'),
        verbose: bool('Include the full bundled module list instead of the first 20 entries.'),
      }),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
      },
      async execute({ locale = 'en', verbose = false }) {
        try {
          const summary = summarize()
          const trimmed = verbose ? summary : { ...summary, modules: summary.modules.slice(0, 20) }
          const body = inventoryText(locale, verbose)
          return text(`${body}\n\n${JSON.stringify(trimmed, null, 2)}`)
        } catch (error) {
          return failure(`diagram runtime inventory unavailable: ${error?.message || String(error)}`)
        }
      },
    }),
  )

  disposers.push(
    ctx.skills.register({
      name: 'mermaid-diagrams',
      description: 'How mermaid fences become diagrams in the transcript, and what happens when a render fails.',
      body: SKILL_BODY,
    }),
  )

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose?.()
      } catch {
        /* disposal is best effort */
      }
    }
  }
}

export const name = 'agh-client-ui-diagrams'
export const inject = ['tools', 'skills']
export const main = { name, inject, apply }

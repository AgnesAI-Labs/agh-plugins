/**
 * agh-reasoning-effort — host half.
 *
 * Upstream shipped two halves: a composer reasoning-effort slider whose level
 * list came from the model directory, and a read-only host half that diagnosed
 * custom-provider models the directory under-describes and returned copy-ready
 * `reasoningEfforts` declarations. It never wrote configuration.
 *
 * Here the diagnosis is a real tool plus one profile query service used by the
 * browser page, both driven by the same knowledge base and YAML generator, and
 * the procedure is also registered as the `reasoning-effort` skill.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { buildGuide, BUILTIN_ENTRIES } from './knowledge.mjs'

export const name = 'agh-reasoning-effort'

const SKILL_FILE = fileURLToPath(new URL('./SKILL.md', import.meta.url))
const KIND = Symbol.for('TypeBox.Kind')

const PROPERTIES = {
  provider: { type: 'string', minLength: 1, maxLength: 128 },
  model: { type: 'string', minLength: 1, maxLength: 256 },
  declaredLevels: { type: 'array', items: { type: 'string', maxLength: 32 }, maxItems: 32 },
  baseURL: { type: 'string', maxLength: 512 },
  modelIndent: { type: 'integer', minimum: 0, maximum: 24 },
  userDeclared: { type: 'boolean' },
}

/** TypeBox object schema; the Kind symbols are added so the host can interpret it. */
function parametersSchema() {
  const properties = {}
  for (const [key, value] of Object.entries(PROPERTIES)) properties[key] = { ...value, [KIND]: kindOf(value) }
  return {
    [KIND]: 'Object',
    type: 'object',
    properties,
    required: ['provider', 'model'],
    additionalProperties: false,
  }
}

function kindOf(value) {
  if (value.type === 'integer') return 'Integer'
  if (value.type === 'array') return 'Array'
  return value.type.charAt(0).toUpperCase() + value.type.slice(1)
}

function readInput(input) {
  const provider = String(input?.provider ?? '').trim()
  const model = String(input?.model ?? '').trim()
  if (!provider || !model) throw new Error('provider and model are required')
  return { provider, model }
}

function renderGuide(input) {
  const { provider, model } = readInput(input)
  const guide = buildGuide({ ...input, provider, model })
  const lines = [
    `Model ${provider}/${model}`,
    `Levels declared by the directory: ${guide.declaredLevels.length ? guide.declaredLevels.join(', ') : 'none'}`,
    `Levels this declaration offers: ${guide.levels.join(', ')}`,
    `Paste mode: ${guide.mode} (target ${guide.entryPath})`,
  ]
  if (guide.warning === 'developerRole') {
    lines.push('Caveat: this Aliyun MaaS endpoint rejects the developer role; keep supportsDeveloperRole disabled.')
  }
  if (guide.note !== null) lines.push(`Note: ${guide.note}`)
  lines.push('', guide.snippet)
  return { text: lines.join('\n'), snippet: guide.snippet, levels: guide.levels, guide }
}

const guideQueryInput = {
  type: 'object',
  properties: JSON.parse(JSON.stringify(PROPERTIES)),
  required: ['provider', 'model'],
  additionalProperties: false,
}

export const main = {
  name,
  inject: ['tools', 'services', 'skills'],
  apply(ctx) {
    ctx.tools.register({
      name: 'reasoning_effort_guide',
      description:
        'Diagnose a model that declares no (or mismatched) reasoning levels and return the paste-ready reasoningEfforts YAML block for the active configuration document. Read-only: never writes settings.',
      parameters: parametersSchema(),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
        replay: 'safe',
        requiresApproval: 'never',
      },
      async execute(input, callCtx) {
        callCtx?.signal?.throwIfAborted?.()
        try {
          const output = renderGuide(input)
          return {
            content: [{ type: 'text', text: output.text }],
            structured: { text: output.text, snippet: output.snippet, levels: output.levels },
          }
        } catch (error) {
          return {
            content: [{ type: 'text', text: `reasoning-effort: ${error instanceof Error ? error.message : String(error)}` }],
            isError: true,
          }
        }
      },
    })

    ctx.services.register({
      name: 'reasoning.effort.guide',
      kind: 'query',
      scope: 'profile',
      inputSchema: guideQueryInput,
      outputSchema: { type: 'object' },
      timeoutMs: 10000,
      maxResultBytes: 65536,
      handler(input) {
        const output = renderGuide(input)
        return {
          text: output.text,
          snippet: output.snippet,
          levels: output.levels,
          mode: output.guide.mode,
          matched: output.guide.matched,
          warning: output.guide.warning,
          note: output.guide.note,
          entryPath: output.guide.entryPath,
          builtins: BUILTIN_ENTRIES.map((entry) => entry.id),
        }
      },
    })

    let body = ''
    try {
      body = readFileSync(SKILL_FILE, 'utf8')
    } catch {
      body = ''
    }
    if (body) {
      ctx.skills.register({
        name: 'reasoning-effort',
        description:
          'Diagnose models that expose no thinking levels, produce a paste-ready reasoningEfforts declaration, and explain wire-value versus display-level rules.',
        body,
      })
    }
  },
}

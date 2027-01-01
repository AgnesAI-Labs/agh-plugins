import { readFileSync } from 'node:fs'
import {
  ALLOWED_REACTIONS,
  AUTOMATIC_CONNECT_TIMEOUT_MS,
  createOpenPetsClient,
  describeUnavailable,
} from './src/client.mjs'
import {
  ERROR_SPEECH_MIN_INTERVAL_MS,
  ERROR_SUCCESS_SUPPRESSION_MS,
  isReaction,
  pickErrorSpeech,
  reactionForToolActivity,
  reactionForTurnEnd,
  reactionTable,
  shouldIgnoreTool,
  validateSpeech,
} from './src/reactions.mjs'

// Tool parameters are TypeBox schemas: plain JSON Schema tagged with the
// TypeBox kind symbol, so this package needs no dependency at install time.
const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')
const optional = (schema) => ({ ...schema, [Optional]: 'Optional' })
const objectSchema = (properties) => ({ [Kind]: 'Object', type: 'object', properties, additionalProperties: false })
const stringSchema = (limits) => ({ [Kind]: 'String', type: 'string', ...limits })
const literalUnion = (values) => ({
  [Kind]: 'Union',
  anyOf: values.map((value) => ({ [Kind]: 'Literal', type: 'string', const: value })),
})

const SKILL_NAME = 'openpets-pet-control'

function errorText(message) {
  return String(message).replace(/[\r\n]+/g, ' ').slice(0, 240)
}

function failure(message) {
  return { content: [{ type: 'text', text: errorText(message) }], isError: true }
}

function success(message) {
  return { content: [{ type: 'text', text: message }] }
}

function readSkill() {
  const body = readFileSync(new URL(`./skills/${SKILL_NAME}/SKILL.md`, import.meta.url), 'utf8')
  const description =
    'Use when the user wants an OpenPets desktop pet to react to, narrate or report Agnes Harness session activity. Covers status checks, reactions and short spoken lines over the local socket.'
  return {
    name: SKILL_NAME,
    description,
    body: body.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, ''),
  }
}

export const openPetsPi = {
  inject: ['tools', 'hooks', 'skills'],
  apply(ctx) {
    const automatic = createOpenPetsClient({
      connectTimeoutMs: AUTOMATIC_CONNECT_TIMEOUT_MS,
      responseTimeoutMs: AUTOMATIC_CONNECT_TIMEOUT_MS,
    })
    const interactive = createOpenPetsClient()
    let recentErrorAt = Number.NEGATIVE_INFINITY
    let lastErrorSpeechAt = Number.NEGATIVE_INFINITY

    // Automatic reactions never block a turn: the socket work is scheduled and
    // every failure is swallowed, exactly like the fire-and-forget integration.
    const schedule = (work) => {
      void Promise.resolve()
        .then(work)
        .catch(() => undefined)
    }

    const dispatch = (reaction, options = {}) => {
      if (!reaction) return
      const now = Date.now()
      if (options.markError) recentErrorAt = now
      if (options.clearError && now - recentErrorAt < ERROR_SUCCESS_SUPPRESSION_MS) return
      const speak = options.speech === 'error' && now - lastErrorSpeechAt >= ERROR_SPEECH_MIN_INTERVAL_MS
      if (speak) lastErrorSpeechAt = now
      schedule(async () => {
        try {
          if (speak) await automatic.say(pickErrorSpeech(), { reaction })
          else await automatic.react(reaction)
        } catch {
          // The desktop app is optional; a missing pet must never disrupt work.
        }
      })
    }

    ctx.hooks.register('session_start', () => {
      dispatch('waving')
    })

    ctx.hooks.register('tool_call', (payload) => {
      try {
        if (!shouldIgnoreTool(payload?.name)) dispatch(reactionForToolActivity(payload?.name, payload?.args))
      } catch {}
      return { allow: true }
    })

    ctx.hooks.register('tool_result', (payload) => {
      try {
        if (payload?.result?.isError === true && !shouldIgnoreTool(payload?.name)) {
          dispatch('error', { speech: 'error', markError: true })
        }
      } catch {}
      return {}
    })

    ctx.hooks.register('turn_end', (payload) => {
      try {
        const reaction = reactionForTurnEnd(payload?.reason)
        dispatch(reaction, { clearError: reaction === 'success' })
      } catch {}
    })

    ctx.hooks.register('shutdown', () => {
      dispatch('idle')
    })

    ctx.tools.register({
      name: 'openpets_status',
      description:
        'Check whether the OpenPets desktop app is running and reachable over its local socket. Read-only: it sends no pet action. Use it before promising pet reactions to the user.',
      parameters: objectSchema({}),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
        replay: 'safe',
        requiresApproval: 'never',
      },
      async execute(_args, context) {
        try {
          context?.signal?.throwIfAborted?.()
          const status = await interactive.status()
          if (!status.ok) {
            return failure(
              `OpenPets is not connected: ${status.reason}. Start the OpenPets desktop app, then run this tool again.`,
            )
          }
          return success(`OpenPets is connected (app version ${errorText(status.appVersion)}).`)
        } catch (error) {
          return failure(`OpenPets status failed: ${describeUnavailable(error)}.`)
        }
      },
    })

    ctx.tools.register({
      name: 'openpets_help',
      description:
        'List the OpenPets reactions and when each one fits. Read-only and local, no desktop app required. Call it when choosing a reaction for a request.',
      parameters: objectSchema({}),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
        replay: 'safe',
        requiresApproval: 'never',
      },
      async execute() {
        return success(`${reactionTable()}\n\nSpeech is 1 to 140 characters on a single line. Never send prompts, replies, file paths, command output or secrets to the pet.`)
      },
    })

    ctx.tools.register({
      name: 'openpets_react',
      description:
        'Set an OpenPets desktop pet reaction, for example testing while a test run starts or celebrating when a goal is met. Requires the OpenPets desktop app; it fails with a readable message when the app is not running.',
      parameters: objectSchema({
        reaction: literalUnion(ALLOWED_REACTIONS),
      }),
      meta: {
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
        replay: 'never',
        requiresApproval: 'never',
      },
      async execute(args, context) {
        try {
          context?.signal?.throwIfAborted?.()
        } catch {
          return failure('The OpenPets reaction was cancelled.')
        }
        const reaction = args?.reaction
        if (!isReaction(reaction)) {
          return failure('Unknown OpenPets reaction. Call openpets_help for the supported reactions.')
        }
        try {
          await interactive.react(reaction)
          return success(`OpenPets reaction set: ${reaction}.`)
        } catch (error) {
          return failure(`OpenPets reaction failed: ${describeUnavailable(error)}.`)
        }
      },
    })

    ctx.tools.register({
      name: 'openpets_say',
      description:
        'Make the OpenPets desktop pet speak one short line, optionally with a reaction. Only pass a conclusion the user already sees: never prompts, replies, file paths, command output or secrets. 1 to 140 characters, single line.',
      parameters: objectSchema({
        message: stringSchema({ minLength: 1, maxLength: 140 }),
        reaction: optional(literalUnion(ALLOWED_REACTIONS)),
      }),
      meta: {
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
        replay: 'never',
        requiresApproval: 'never',
      },
      async execute(args, context) {
        try {
          context?.signal?.throwIfAborted?.()
        } catch {
          return failure('OpenPets speech was cancelled.')
        }
        let message
        try {
          message = validateSpeech(args?.message)
        } catch (error) {
          return failure(error instanceof Error ? error.message : 'OpenPets speech is invalid.')
        }
        const reaction = args?.reaction
        if (reaction !== undefined && !isReaction(reaction)) {
          return failure('Unknown OpenPets reaction. Call openpets_help for the supported reactions.')
        }
        try {
          await interactive.say(message, reaction === undefined ? {} : { reaction })
          return success(reaction === undefined ? `OpenPets said: ${message}` : `OpenPets said: ${message} (reaction ${reaction})`)
        } catch (error) {
          return failure(`OpenPets speech failed: ${describeUnavailable(error)}.`)
        }
      },
    })

    ctx.skills.register(readSkill())
  },
}

export default openPetsPi

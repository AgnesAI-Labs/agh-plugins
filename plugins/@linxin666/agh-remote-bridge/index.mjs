import { readFileSync } from 'node:fs'
import { RemoteBridge, UI_HTML_MAX_BYTES, HOST_SURFACE_UNAVAILABLE } from './lib/bridge.mjs'
import { verifyDeviceProof } from './lib/pairing.mjs'
import { RosterError } from './lib/roster.mjs'
import {
  MAX_FRAME_BYTES,
  PAIR_TOKEN_PATH,
  PROTOCOL_MINOR,
  PROTOCOL_VERSION,
  SERVED_CAPABILITIES,
  PROTOCOL_CAPABILITIES,
  KNOWN_METHODS,
  UNPAIRED_METHODS,
  WS_PATH,
  helloFrame,
} from './lib/frames.mjs'

const Kind = Symbol.for('TypeBox.Kind'),
  Optional = Symbol.for('TypeBox.Optional')
const optional = (schema) => ({ ...schema, [Optional]: 'Optional' })
const text = (maxLength) => ({ [Kind]: 'String', type: 'string', minLength: 1, maxLength })
const integer = (minimum, maximum) => ({ [Kind]: 'Integer', type: 'integer', minimum, maximum })
const enumeration = (...values) => ({
  [Kind]: 'Union',
  anyOf: values.map((value) => ({ [Kind]: 'Literal', type: 'string', const: value })),
})

const objectParameters = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  additionalProperties: false,
  ...(required.length === 0 ? {} : { required }),
  properties,
})

const emptyParameters = objectParameters({})
const serveParameters = objectParameters(
  {
    action: enumeration('start', 'stop', 'status'),
    host: optional(enumeration('127.0.0.1', '::1', 'localhost')),
    port: optional(integer(0, 65535)),
  },
  ['action'],
)
const pairStartParameters = objectParameters({ label: optional(text(64)) })
const pairCompleteParameters = objectParameters(
  { token: text(160), devicePubKey: text(400), signature: text(200), label: optional(text(64)) },
  ['token', 'devicePubKey', 'signature'],
)
const revokeParameters = objectParameters({ deviceId: text(64) }, ['deviceId'])
const uiPresentParameters = objectParameters(
  {
    html: { [Kind]: 'String', type: 'string', minLength: 15, maxLength: UI_HTML_MAX_BYTES },
    title: optional(text(120)),
    height: optional(integer(120, 4096)),
    timeoutMs: optional(integer(1000, 3600000)),
  },
  ['html'],
)

const SKILL_NAME = 'remote-bridge-protocol'
const SKILL_DESCRIPTION =
  'Pair a native client with the remote bridge over the loopback /ios/v1 WebSocket route, serve protocol v1 frames, and present an interactive HTML card with ui_present.'

const ok = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })
const fail = (message) => ({ content: [{ type: 'text', text: message }], isError: true })

const READ_ONLY_META = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
  replay: 'idempotent',
  costHint: {},
  deferLoading: false,
  requiresApproval: 'never',
}
const EFFECT_META = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: false,
  replay: 'never',
  costHint: {},
  deferLoading: false,
  requiresApproval: 'never',
}
const DESTRUCTIVE_META = { ...EFFECT_META, isDestructive: true, requiresApproval: 'always' }

function readSkillBody() {
  try {
    return readFileSync(new URL('./skills/remote-bridge-protocol/SKILL.md', import.meta.url), 'utf8')
  } catch {
    return ''
  }
}

function iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

const SERVED_NOW = ['hello', 'pair.begin', 'pair.finish', 'devices.list', 'devices.revoke', 'host.readiness', 'ui.event', 'ui.list']

export const main = {
  inject: ['tools', 'skills', 'hooks'],
  apply(ctx) {
    const store = (() => {
      try {
        return ctx.store ?? null
      } catch {
        return null
      }
    })()
    const bridge = new RemoteBridge({ store, log: (message) => ctx.log?.(message) })
    const registeredAt = Date.now()

    const statusOf = () => ({
      protocol: {
        version: PROTOCOL_VERSION,
        minor: PROTOCOL_MINOR,
        path: WS_PATH,
        maxFrameBytes: MAX_FRAME_BYTES,
        methods: KNOWN_METHODS.length,
        capabilities: SERVED_CAPABILITIES.length,
        protocolCapabilities: PROTOCOL_CAPABILITIES.length,
        unpairedMethods: [...UNPAIRED_METHODS],
        servedMethods: SERVED_NOW,
      },
      ingress: bridge.state,
      pairing: {
        tokenPath: PAIR_TOKEN_PATH,
        admission: 'loopback-only',
        tokenTtlMs: bridge.pairing.ttlMs,
        pendingTokens: bridge.pairing.pendingCount,
        mintedTokens: bridge.pairing.mintedCount,
        beginResponse: ['nonce', 'expiresAt'],
        finishRequest: ['devicePubKey', 'signature'],
        finishResponse: ['deviceToken', 'deviceId'],
        proof: 'es256-over-nonce-bytes',
      },
      lifecycle: { hooks: ['shutdown'] },
      deviceAuth: {
        methods: ['query ?token=', 'authorization bearer'],
        storage: 'token hash only',
      },
      roster: {
        storage: bridge.roster.durable ? 'host-store' : 'memory-only',
        durable: bridge.roster.durable,
        active: bridge.roster.activeCount,
        devices: bridge.roster.list(),
      },
      aead: {
        suite: 'P-256 ECDH + HKDF-SHA256 + AES-256-GCM',
        directions: ['c2s', 's2c'],
        replayWindow: 1024,
        onWire: true,
        negotiation: 'append ?aead=1 to the /ios/v1 dial; aead.hi/aead.accept/aead.confirm then seal every frame',
        plaintextAllowed: 'loopback listener only',
      },
      integrations: {
        sessionRpc: {
          state: 'unavailable',
          reason: 'this host publishes no in-process session gateway to plugins; known session methods answer host-surface-unavailable',
          code: HOST_SURFACE_UNAVAILABLE,
        },
        approvals: {
          state: 'unavailable',
          reason: 'this bridge does not forward approvals or questions: approval.list, approval.resolve, question.list and question.answer are unserved; the plugin registers only the shutdown hook',
        },
        usage: { state: 'unavailable', reason: 'no account or usage route is published to plugins' },
        relay: { state: 'unavailable', reason: 'no relay control endpoint is configured' },
        tunnel: { state: 'unavailable', reason: 'no tunnel binary or credential is configured' },
        push: { state: 'unavailable', reason: 'no push transport credential is configured' },
        browserPanel: {
          state: 'partial',
          reason: 'the toolview card row and a settings pairing section are shipped (client/agnes.client.json + client/index.js); the footer pair seat with the QR symbol is not reproduced',
        },
      },
      mountedAt: iso(registeredAt),
      registeredTools: [
        'remote_bridge_status',
        'remote_bridge_protocol',
        'remote_bridge_serve',
        'remote_bridge_pair_start',
        'remote_bridge_pair_complete',
        'remote_bridge_devices',
        'remote_bridge_revoke',
        'ui_present',
      ],
    })

    ctx.tools.register({
      name: 'remote_bridge_status',
      description:
        'Read the remote bridge state: protocol v1 version and frame limit, the loopback ingress listener, pairing window, revocable device roster, sealed-frame suite and the host integrations that are unavailable. Read-only.',
      parameters: emptyParameters,
      meta: READ_ONLY_META,
      async execute() {
        try {
          return ok(statusOf())
        } catch (error) {
          return fail(`remote bridge status unavailable: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'remote_bridge_protocol',
      description:
        'Read the published protocol v1 directory: served capabilities, unpaired-safe methods, every known method with whether this host serves it, frame limits and the hello answer. Read-only.',
      parameters: emptyParameters,
      meta: READ_ONLY_META,
      async execute() {
        return ok({
          path: WS_PATH,
          protocol: PROTOCOL_VERSION,
          minor: PROTOCOL_MINOR,
          maxFrameBytes: MAX_FRAME_BYTES,
          frameTypes: ['req', 'res', 'ev', 'ping', 'pong'],
          capabilities: [...SERVED_CAPABILITIES],
          protocolCapabilities: [...PROTOCOL_CAPABILITIES],
          unpairedMethods: [...UNPAIRED_METHODS],
          methods: [...KNOWN_METHODS],
          servedMethods: SERVED_NOW,
          unavailableMethods: [...KNOWN_METHODS].filter((method) => !SERVED_NOW.includes(method)),
          hello: helloFrame(),
          examples: {
            request: '{"t":"req","id":1,"m":"hello","p":{"proto":1,"cap":["ui.v1"]}}',
            response: '{"t":"res","id":1,"ok":true,"r":{"proto":1,"minor":23}}',
            event: '{"t":"ev","seq":1,"m":"ui.request","p":{"key":"...","html":"<!doctype html>..."}}',
          },
        })
      },
    })

    ctx.tools.register({
      name: 'remote_bridge_serve',
      description:
        'Start, stop or inspect the loopback WebSocket ingress that serves protocol v1 on /ios/v1. The listener binds 127.0.0.1 by default and refuses any non-loopback host; publish it through a relay or tunnel instead of binding wide.',
      parameters: serveParameters,
      meta: EFFECT_META,
      async execute(args) {
        try {
          if (args.action === 'start') {
            const address = await bridge.start({ host: args.host ?? '127.0.0.1', port: args.port ?? 0 })
            return ok({ started: true, ...address, path: WS_PATH, wsUrl: `ws://${address.host}:${address.port}${WS_PATH}` })
          }
          if (args.action === 'stop') return ok(await bridge.stop())
          return ok({ listening: bridge.listening, ...bridge.state })
        } catch (error) {
          return fail(`the ingress could not ${args.action}: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'remote_bridge_pair_start',
      description:
        'Mint one single-use bootstrap token (with the nonce bound to it) for a native client. It lives 30 s, is redeemable through pair.begin/pair.finish on the loopback /ios/v1 route or remote_bridge_pair_complete, and is burned on first use.',
      parameters: pairStartParameters,
      meta: EFFECT_META,
      async execute(args) {
        try {
          const minted = bridge.pairing.issueToken()
          return ok({
            token: minted.value,
            nonce: minted.nonce,
            expiresAt: iso(minted.expiresAt),
            ttlMs: bridge.pairing.ttlMs,
            singleUse: true,
            admission: 'loopback-only',
            wsPath: WS_PATH,
            wsUrl: bridge.listening ? bridge.state.wsUrl : null,
            label: args?.label ?? null,
          })
        } catch (error) {
          return fail(`a pairing token could not be minted: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'remote_bridge_pair_complete',
      description:
        'Pair out of band: redeem the one-shot bootstrap token with the client P-256 SPKI public key (base64url DER) and its ES256 signature over the nonce bound to that token. The token is burned by this call even when the proof fails. A client may instead use pair.begin {token} and pair.finish on /ios/v1.',
      parameters: pairCompleteParameters,
      meta: EFFECT_META,
      async execute(args) {
        const ticket = bridge.pairing.consumeBootstrap(args.token)
        if (ticket === undefined) return fail('pairing refused (pairing-token-invalid): the bootstrap token is expired or already used')
        const nonce = ticket.nonce
        const proof = verifyDeviceProof({ devicePubKey: args.devicePubKey, nonce, signature: args.signature })
        if (!proof.ok) return fail(`pairing refused (${proof.code}): ${proof.message}`)
        try {
          const enrollment = bridge.roster.enroll(args.devicePubKey, args.label)
          if (enrollment === undefined) return fail('pairing refused (invalid-args): devicePubKey is not a P-256 SPKI public key')
          return ok({
            paired: true,
            device: { deviceId: enrollment.deviceId, label: args.label ?? 'paired client' },
            deviceToken: enrollment.deviceToken,
            rosterStorage: bridge.roster.durable ? 'host-store' : 'memory-only',
          })
        } catch (error) {
          if (error instanceof RosterError) return fail(`pairing refused (${error.code}): ${error.message}`)
          return fail(`pairing refused: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'remote_bridge_devices',
      description: 'List the paired devices of the revocable roster with their label, creation time and revocation state. Read-only.',
      parameters: emptyParameters,
      meta: READ_ONLY_META,
      async execute() {
        try {
          return ok({ rosterStorage: bridge.roster.durable ? 'host-store' : 'memory-only', active: bridge.roster.activeCount, devices: bridge.roster.list() })
        } catch (error) {
          return fail(`the device roster could not be read: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'remote_bridge_revoke',
      description:
        'Revoke one paired device by id. Its device token stops authenticating immediately and the roster keeps the record with its revocation time.',
      parameters: revokeParameters,
      meta: DESTRUCTIVE_META,
      async execute(args) {
        try {
          const result = bridge.roster.revoke(args.deviceId)
          return ok({ revoked: true, ...result, revokedAtIso: iso(result.revokedAt) })
        } catch (error) {
          if (error instanceof RosterError) return fail(`revocation refused (${error.code}): ${error.message}`)
          return fail(`revocation failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
    })

    ctx.tools.register({
      name: 'ui_present',
      description:
        'Present one whole self-contained HTML page to the clients paired with this host over /ios/v1 and wait for the first action inside it. The call blocks until the action arrives; that action ({type, payload}) is the result, and the card stops accepting actions afterwards. Write a complete document starting with <!doctype html> within 256 KiB of UTF-8 and inline the CSS, scripts and images (external subresources must be https:). Report an action with postMessage({type, payload}) from inside the page. Answers unavailable when no paired client declared ui.v1, and invalid-args when the page is over the cap.',
      parameters: uiPresentParameters,
      meta: { ...READ_ONLY_META, isReadOnly: false, isConcurrencySafe: false, replay: 'never' },
      async execute(args, context) {
        try {
          context?.signal?.throwIfAborted?.()
          const reply = await bridge.present({
            html: args.html,
            title: args.title,
            height: args.height ?? 360,
            timeoutMs: args.timeoutMs ?? 300000,
            signal: context?.signal,
            sessionId: typeof context?.session?.key === 'string' ? context.session.key : 'local',
            callId: typeof context?.session?.toolUseId === 'string' ? context.session.toolUseId : undefined,
          })
          const ui = {
            key: reply.key ?? reply.callId ?? null,
            callId: reply.callId ?? reply.key ?? null,
            sessionId: reply.sessionId ?? null,
            title: args.title ?? null,
            html: args.html,
            height: args.height ?? 360,
            state: reply.ok ? 'settled' : reply.reason,
            type: reply.ok ? reply.type : null,
            delivered: reply.delivered ?? 0,
          }
          const summary = reply.ok
            ? `presented to ${reply.delivered} paired client(s); settled by the operator with "${reply.type}"`
            : reply.reason === 'unavailable'
              ? 'ui_present was refused: unavailable (no paired client declared ui.v1)'
              : reply.reason === 'invalid-args'
                ? `ui_present was refused: invalid-args (${reply.detail})`
                : `presented to ${reply.delivered ?? 0} paired client(s); the card was released without an action (${reply.reason})`
          return { ...ok({ ...reply, summary }), details: { ui } }
        } catch (error) {
          return fail(`ui_present failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
    })

    try {
      if (ctx.skills && typeof ctx.skills.register === 'function') {
        const body = readSkillBody()
        if (body.trim() !== '') ctx.skills.register({ name: SKILL_NAME, description: SKILL_DESCRIPTION, body })
      }
    } catch {
      ctx.log?.(`the bundled skill ${SKILL_NAME} could not be registered`)
    }

    try {
      if (ctx.hooks && typeof ctx.hooks.register === 'function') {
        ctx.hooks.register('shutdown', async () => {
          await bridge.stop().catch(() => undefined)
        })
      }
    } catch {
      ctx.log?.('the shutdown hook could not be registered')
    }

    try {
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => async () => {
          await bridge.stop().catch(() => undefined)
        })
      }
    } catch {
      // without an effect scope the listener simply stays with the process
    }
  },
}

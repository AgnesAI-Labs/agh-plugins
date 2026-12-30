// AGH community plugin: wire-protocol reference and conformance checks.
//
// The upstream package is a pure TypeScript protocol library for a self-hosted
// Remote Harness service: envelope catalogs, byte limits, duplicate-key-safe
// JSON parsing, base64url codecs, WebSocket close semantics and capability
// negotiation. It has no server of its own, so this conversion exposes the
// published, side-effect-free parts as local read-only AGH tools plus one
// skill. Nothing is fetched, written or mutated, and no credential is needed.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  LIMITS,
  MAX_CONTROL_FRAME_BYTES,
  MAX_RELAY_FRAME_BYTES,
  PROTOCOL_VERSION,
  acceptNegotiatedCapabilities,
  classifyControlClose,
  controlCapabilities,
  controlFrameTypes,
  errorCodeGroups,
  errorCodes,
  fromBase64Url,
  harnessCapabilityValues,
  inspectFrame,
  messageTypes,
  parseWireJson,
  remoteEvents,
  rpcMethods,
  selectCapabilities,
  selectProtocolVersion,
  toBase64Url,
  transportCapabilities,
} from './lib/protocol.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')
const here = path.dirname(fileURLToPath(import.meta.url))
const SKILL_NAME = 'remote-wire-conformance'

/** Every tool in this package is a local, offline inspection step. */
function readOnlyMeta() {
  return {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: false,
  }
}

function str(description) {
  return { [Kind]: 'String', [Optional]: 'Optional', type: 'string', description }
}

function int(description, minimum, maximum) {
  return { [Kind]: 'Integer', [Optional]: 'Optional', type: 'integer', minimum, maximum, description }
}

function params(properties) {
  return { [Kind]: 'Object', type: 'object', properties, additionalProperties: false }
}

function text(value) {
  return { content: [{ type: 'text', text: value }] }
}

function failure(value) {
  return { content: [{ type: 'text', text: value }], isError: true }
}

/** Parse an optional JSON array of strings, or fall back to a documented default. */
function stringList(raw, fallback, label) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return { ok: true, value: [...fallback] }
  let parsed
  try {
    parsed = typeof raw === 'string' ? parseWireJson(raw) : raw
  } catch {
    return { ok: false, message: `${label} is not valid JSON text. Pass a JSON array, for example ["transport.lan","transport.p2p"].` }
  }
  if (!Array.isArray(parsed) || !parsed.every(item => typeof item === 'string' && item.trim())) {
    return { ok: false, message: `${label} must be a JSON array of non-empty strings.` }
  }
  return { ok: true, value: parsed.map(item => item.trim()) }
}

/** Parse an optional JSON array of numbers (bare or quoted), or use a default. */
function numberList(raw, fallback, label) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return { ok: true, value: [...fallback] }
  let parsed
  try {
    parsed = typeof raw === 'string' ? parseWireJson(raw) : raw
  } catch {
    return { ok: false, message: `${label} is not valid JSON text. Pass a JSON array of protocol versions, for example [1,2].` }
  }
  if (!Array.isArray(parsed) || !parsed.length) {
    return { ok: false, message: `${label} must be a non-empty JSON array of protocol versions, for example [1,2].` }
  }
  const values = []
  for (const item of parsed) {
    const value = typeof item === 'number' ? item : typeof item === 'string' && /^\d+$/.test(item.trim()) ? Number(item.trim()) : NaN
    if (!Number.isInteger(value) || value <= 0) {
      return { ok: false, message: `${label} must contain positive integers; ${JSON.stringify(item)} is not a protocol version.` }
    }
    values.push(value)
  }
  return { ok: true, value: values }
}

const SAMPLE_FRAME = JSON.stringify({
  v: 1,
  id: 'frame-1',
  type: 'hello',
  timestamp: 1,
  payload: {
    role: 'client',
    deviceId: 'device-1',
    accessToken: 'redacted',
    protocols: [1],
    capabilities: ['transport.relay'],
  },
})

function frameInspectTool() {
  return {
    name: 'protocol_frame_inspect',
    description:
      'Decode one Remote Harness wire frame (control frame or rpc/event message) and report its envelope fields, payload keys, UTF-8 size and every conformance problem: wrong protocol version, missing id or timestamp, unknown type, and frames above the control or relay byte ceiling. Parsing rejects duplicate object keys like the upstream parser. Pass frameJson, or omit it for a documented sample.',
    parameters: params({
      frameJson: str('Wire frame as JSON text, for example {"v":1,"id":"f1","type":"ping","timestamp":1,"payload":{}}. Omit to inspect a sample hello frame.'),
    }),
    meta: readOnlyMeta(),
    async execute(args = {}) {
      const raw = typeof args.frameJson === 'string' && args.frameJson.trim() ? args.frameJson.trim() : SAMPLE_FRAME
      let frame
      try {
        frame = inspectFrame(raw)
      } catch (err) {
        return failure(
          `Frame rejected: ${err && err.message ? err.message : String(err)} ` +
            'Wire JSON must be a UTF-8 JSON object without duplicate keys. Send frameJson="" to inspect the sample frame.',
        )
      }
      const lines = [
        `kind: ${frame.kind}`,
        `type: ${JSON.stringify(frame.type)}`,
        `protocol version: ${JSON.stringify(frame.v)} (supported ${PROTOCOL_VERSION})`,
        `id: ${JSON.stringify(frame.id)}`,
        `timestamp: ${JSON.stringify(frame.timestamp)}`,
        `bytes: ${frame.bytes} (${frame.kind === 'control' ? 'control' : 'relay'} ceiling ${frame.ceiling})`,
        `payload keys: ${frame.payloadKeys.length ? frame.payloadKeys.join(', ') : '(none)'}`,
      ]
      if (frame.ok) {
        lines.push('result: conforms to the envelope rules checked here.')
      } else {
        lines.push(`problems (${frame.notes.length}):`, ...frame.notes.map(note => `- ${note}`))
      }
      return text(lines.join('\n'))
    },
  }
}

const negotiateTool = {
  name: 'protocol_negotiate',
  description:
    'Run the upstream negotiation rules over two capability lists: the peer-offered capabilities and the locally supported ones. Reports the selected protocol version, the accepted intersection in supported order, and what the server would reject. Defaults to the full control-capability set for both sides.',
  parameters: params({
    offeredJson: str('JSON array of capabilities the peer offered. Omit to use the documented control capability set.'),
    supportedJson: str('JSON array of capabilities this endpoint supports. Omit to use the same control capability set.'),
    offeredVersionsJson: str('JSON array of protocol versions the peer offered, for example [1,2]. Omit to use [1].'),
  }),
  meta: readOnlyMeta(),
  async execute(args = {}) {
    const offered = stringList(args.offeredJson, controlCapabilities, 'offeredJson')
    if (!offered.ok) return failure(offered.message)
    const supported = stringList(args.supportedJson, controlCapabilities, 'supportedJson')
    if (!supported.ok) return failure(supported.message)
    const versions = numberList(args.offeredVersionsJson, [PROTOCOL_VERSION], 'offeredVersionsJson')
    if (!versions.ok) return failure(versions.message)
    const version = selectProtocolVersion(versions.value)
    const accepted = selectCapabilities(offered.value, supported.value)
    const rejectedByServer = offered.value.filter(capability => !supported.value.includes(capability))
    let strictCheck
    try {
      strictCheck = `acceptNegotiatedCapabilities(["transport.relay"], undefined) -> ${JSON.stringify(acceptNegotiatedCapabilities(['transport.relay'], undefined))}`
    } catch (err) {
      strictCheck = `acceptNegotiatedCapabilities failed: ${err && err.message ? err.message : String(err)}`
    }
    const lines = [
      `protocol version: ${version === undefined ? 'none in common' : version}`,
      `offered: ${offered.value.length} capabilities`,
      `supported: ${supported.value.length} capabilities`,
      `accepted: ${accepted.length ? accepted.join(', ') : '(none)'}`,
      `offered but unsupported: ${rejectedByServer.length ? rejectedByServer.join(', ') : '(none)'}`,
      `server may only select: ${accepted.length ? accepted.join(', ') : '(nothing)'}`,
      strictCheck,
    ]
    if (version === undefined) lines.push('problem: the peers share no protocol version, so the connection must be refused.')
    return text(lines.join('\n'))
  },
}

const closeTool = {
  name: 'protocol_close_classify',
  description:
    'Classify a WebSocket control-channel close by the (code, reason) pair instead of the code alone, using the upstream classifier: server shutdown (4009/4001/1013 with reason "server shutdown"), heartbeat expiry (4009 "heartbeat timeout" or 4001 "CONNECTION_FAILED"), transient retry codes, and the terminal replaced codes 4003/4004. Unknown codes stay non-retryable on purpose.',
  parameters: params({
    code: int('WebSocket close code, for example 4009. Omit to classify 1013 with the shutdown reason.', 0, 4999),
    reason: str('Close reason text. Omit to classify without a reason, which never matches a shutdown or heartbeat pair.'),
  }),
  meta: readOnlyMeta(),
  async execute(args = {}) {
    const hasCode = Number.isInteger(args.code)
    const code = hasCode ? args.code : 1013
    const reason = hasCode ? args.reason : 'server shutdown'
    const verdict = classifyControlClose(code, reason)
    const labels = []
    if (verdict.serverShutdown) labels.push('expected server outage: lease-backed retention is allowed')
    if (verdict.heartbeatTimeout) labels.push('peer stopped answering: retryable, never a server restart')
    if (verdict.replaced) labels.push('another instance took over this identity: do not retry automatically')
    if (!verdict.retryable && !verdict.replaced) labels.push('unknown or terminal close: treat as terminal')
    return text(
      [
        `code: ${code}`,
        `reason: ${reason === undefined ? '(none)' : JSON.stringify(reason)}`,
        `serverShutdown: ${verdict.serverShutdown}`,
        `heartbeatTimeout: ${verdict.heartbeatTimeout}`,
        `retryable: ${verdict.retryable}`,
        `replaced: ${verdict.replaced}`,
        ...labels.map(label => `- ${label}`),
      ].join('\n'),
    )
  },
}

const limitsTool = {
  name: 'protocol_limits',
  description:
    'List the protocol §24 default limits and byte ceilings (control and relay frames, secure message fragments, rpc text input, file viewer range, hello/heartbeat/transfer timeouts, in-flight rpc, replay window) with unit and scope. Optionally filter by identifier fragment.',
  parameters: params({
    query: str('Case-insensitive fragment of a limit identifier or scope, for example "heartbeat" or "BYTES".'),
  }),
  meta: readOnlyMeta(),
  async execute(args = {}) {
    const needle = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
    const rows = LIMITS.filter(row =>
      !needle || row.id.toLowerCase().includes(needle) || row.scope.toLowerCase().includes(needle) || row.unit.includes(needle))
    if (!rows.length) {
      return text(`No limit matches ${JSON.stringify(args.query)}. Known identifiers: ${LIMITS.map(row => row.id).join(', ')}.`)
    }
    const body = rows.map(row => `| ${row.id} | ${row.value} | ${row.unit} | ${row.scope} |`)
    return text(
      [`${rows.length} of ${LIMITS.length} default limits.`, '', '| limit | value | unit | scope |', '| --- | --- | --- | --- |', ...body].join('\n'),
    )
  },
}

const errorCodesTool = {
  name: 'protocol_error_codes',
  description:
    'Look up the §23 wire error codes by name fragment or catalog group (protocol, auth, transport, harness). Reports the matching codes with their group, and is the reference for the code field of a control error frame.',
  parameters: params({
    query: str('Case-insensitive fragment of a code, for example "AUTH" or "TIMEOUT".'),
    group: str('Restrict to one catalog group: protocol, auth, transport or harness.'),
  }),
  meta: readOnlyMeta(),
  async execute(args = {}) {
    const needle = typeof args.query === 'string' ? args.query.trim().toUpperCase() : ''
    const group = typeof args.group === 'string' ? args.group.trim().toLowerCase() : ''
    if (group && !errorCodeGroups.some(entry => entry.group === group)) {
      return failure(`Unknown group ${JSON.stringify(args.group)}. Known groups: ${errorCodeGroups.map(entry => entry.group).join(', ')}.`)
    }
    const matches = errorCodeGroups
      .filter(entry => !group || entry.group === group)
      .flatMap(entry => entry.codes.filter(code => !needle || code.includes(needle)).map(code => ({ code, group: entry.group })))
    if (!matches.length) {
      return text(`No error code matches ${JSON.stringify(args.query)}. The catalog holds ${errorCodes.length} codes; omit query to list them all.`)
    }
    return text(
      [`${matches.length} of ${errorCodes.length} error codes.`, '', '| code | group |', '| --- | --- |',
        ...matches.map(row => `| ${row.code} | ${row.group} |`)].join('\n'),
    )
  },
}

const rpcTool = {
  name: 'protocol_rpc_catalog',
  description:
    'List the known rpc method names, remote event names, control frame types or message types from the protocol catalog, optionally filtered by prefix. Use it to check that a method or event name exists before sending or handling it.',
  parameters: params({
    catalog: str('Which catalog to list: methods (default), events, control or messages.'),
    prefix: str('Case-sensitive name prefix, for example "workspace." or "acp.".'),
  }),
  meta: readOnlyMeta(),
  async execute(args = {}) {
    const catalogs = {
      methods: { label: 'rpc methods', values: rpcMethods },
      events: { label: 'remote events', values: remoteEvents },
      control: { label: 'control frame types', values: controlFrameTypes },
      messages: { label: 'message types', values: messageTypes },
    }
    const key = typeof args.catalog === 'string' && args.catalog.trim() ? args.catalog.trim().toLowerCase() : 'methods'
    const entry = catalogs[key]
    if (!entry) return failure(`Unknown catalog ${JSON.stringify(args.catalog)}. Use one of: ${Object.keys(catalogs).join(', ')}.`)
    const prefix = typeof args.prefix === 'string' ? args.prefix.trim() : ''
    const values = entry.values.filter(value => !prefix || value.startsWith(prefix))
    if (!values.length) {
      return text(`No ${entry.label} start with ${JSON.stringify(prefix)}. Total catalog size is ${entry.values.length}.`)
    }
    return text(`${values.length} of ${entry.values.length} ${entry.label}${prefix ? ` starting with ${JSON.stringify(prefix)}` : ''}:\n${values.map(value => `- ${value}`).join('\n')}`)
  },
}

const base64UrlTool = {
  name: 'protocol_base64url_codec',
  description:
    'Encode UTF-8 text to unpadded base64url or decode unpadded base64url back to UTF-8, using the protocol encoder and decoder. Decoding rejects the length and alphabet violations the upstream decoder rejects (length mod 4 of 1, characters outside A-Z a-z 0-9 - _).',
  parameters: params({
    action: str('Either "decode" (default) or "encode".'),
    value: str('Text to encode, or base64url text to decode. Defaults to "aGVsbG8" which decodes to hello.'),
  }),
  meta: readOnlyMeta(),
  async execute(args = {}) {
    const action = typeof args.action === 'string' && args.action.trim() ? args.action.trim().toLowerCase() : 'decode'
    const raw = typeof args.value === 'string' && args.value !== '' ? args.value : 'aGVsbG8'
    if (action === 'encode') {
      const encoded = toBase64Url(new Uint8Array(Buffer.from(raw, 'utf8')))
      return text(`action: encode\ninput bytes: ${Buffer.byteLength(raw, 'utf8')}\nbase64url: ${encoded}`)
    }
    if (action !== 'decode') {
      return failure(`Unknown action ${JSON.stringify(args.action)}. Use "encode" or "decode".`)
    }
    try {
      const bytes = fromBase64Url(raw)
      const decoded = Buffer.from(bytes).toString('utf8')
      return text(`action: decode\ninput length: ${raw.length}\ndecoded bytes: ${bytes.length}\ntext: ${decoded}`)
    } catch (err) {
      return failure(
        `Decoding failed: ${err && err.message ? err.message : String(err)}. ` +
          'Base64url input is unpadded, uses A-Z a-z 0-9 - _ only, and may not have a length of one modulo four.',
      )
    }
  },
}

const TOOLS = [
  frameInspectTool(),
  negotiateTool,
  closeTool,
  limitsTool,
  errorCodesTool,
  rpcTool,
  base64UrlTool,
]

const SKILL_DESCRIPTION =
  'How to check Remote Harness wire frames, capability negotiation, close semantics, byte limits, error codes and base64url payloads offline with this package’s read-only tools, and how to read the problems they report.'

function loadSkillBody() {
  const raw = readFileSync(path.join(here, 'SKILL.md'), 'utf8')
  return raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
}

/** Register the seven read-only protocol tools and the conformance skill. */
export const main = {
  name: 'harness-remote-protocol',
  inject: ['tools', 'skills'],
  apply(ctx) {
    ctx.skills.register({
      name: SKILL_NAME,
      description: SKILL_DESCRIPTION,
      body: loadSkillBody(),
    })
    for (const tool of TOOLS) ctx.tools.register(tool)
  },
}

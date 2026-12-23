#!/usr/bin/env node
// Protocol self-check for the MCP Apps host plugin.
//
//   node test/selftest.mjs
//
// Part 1 drives the bundled demo server through lib/mcp-client.mjs (the wire
// side: handshake, both card forms, the ui:// resource table).
// Part 2 loads index.mjs with a recording context, points it at the same demo
// server through the documented environment variables and asserts every tool
// surface: status, discovery, calls with `_meta.ui` preservation, the card
// document, and the bridge gates.

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const demoPath = fileURLToPath(new URL('../demo/server.mjs', import.meta.url))
const modulePath = new URL('../index.mjs', import.meta.url).href

const checks = []
function check(name, fn) {
  try {
    fn()
    checks.push({ name, ok: true })
  } catch (error) {
    checks.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) })
  }
}

// ── Part 1: wire protocol ──────────────────────────────────────────────────

const { openSession, listTools, listResources, readResource, callTool } = await import('../lib/mcp-client.mjs')

const session = await openSession({
  transport: 'stdio',
  serverName: 'demo',
  command: process.execPath,
  args: [demoPath],
  toolCallTimeoutMs: 20_000,
})

try {
  check('initialize returns serverInfo', () => {
    assert.equal(session.serverInfo?.name, 'mcp-apps-demo')
  })

  const tools = await listTools(session)
  check('tools/list exposes both card forms', () => {
    assert.equal(tools.length, 2)
    const referenced = tools.find((tool) => tool.name === 'demo_referenced')
    assert.equal(referenced?.meta?.ui?.resourceUri, 'ui://demo/referenced-card')
    const inline = tools.find((tool) => tool.name === 'demo_interactive')
    assert.equal(inline?.meta, undefined)
  })

  const inline = await callTool(session, 'demo_interactive', {})
  check('inline form carries HTML and structuredContent', () => {
    const ui = inline?._meta?.ui
    assert.ok(ui?.resource?.text?.includes('MCP Apps interactive demo'))
    assert.equal(ui.resource.mimeType, 'text/html;profile=mcp-app')
    assert.equal(inline.structuredContent.session_id, 'demo-session')
  })

  const referenced = await callTool(session, 'demo_referenced', {})
  check('referenced form returns no result _meta', () => {
    assert.equal(referenced._meta, undefined)
  })

  const resource = await readResource(session, 'ui://demo/referenced-card')
  check('resources/read returns the card document', () => {
    assert.ok(resource?.text?.includes('MCP Apps referenced-form demo'))
  })

  let denied = false
  try {
    await readResource(session, 'ui://demo/nope')
  } catch {
    denied = true
  }
  check('unknown resource is a protocol error', () => assert.ok(denied))

  const resources = await listResources(session)
  check('resources/list lists the ui:// card', () => {
    assert.equal(resources.length, 1)
    assert.equal(resources[0].uri, 'ui://demo/referenced-card')
  })
} finally {
  await session.close()
}

// ── Part 2: plugin tool surfaces ───────────────────────────────────────────

process.env.MCP_APPS_TRANSPORT = 'stdio'
process.env.MCP_APPS_SERVER_NAME = 'demo'
process.env.MCP_APPS_COMMAND = process.execPath
process.env.MCP_APPS_ARGS = JSON.stringify([demoPath])
process.env.MCP_APPS_TOOL_TIMEOUT_MS = '20000'

const { main } = await import(modulePath)
const registered = new Map()
const skills = []
const noop = () => {}
const ctx = {
  tools: { register(tool) { registered.set(tool.name, tool) } },
  skills: { register(skill) { skills.push(skill) } },
  hooks: { register: noop },
  services: { register: noop },
  slots: { register: noop },
  projections: { register: noop },
  providers: { register: noop },
  resources: { register: noop },
  eventLog: { register: noop, on: noop, emit: noop },
  logger: { info: noop, warn: noop, error: noop, debug: noop },
}
main.apply(ctx, {})

const expected = ['mcp_apps_bridge', 'mcp_apps_call_tool', 'mcp_apps_host_status', 'mcp_apps_list_tools', 'mcp_apps_render_card']
check('registers the five tools and the skill', () => {
  assert.deepEqual([...registered.keys()].sort(), expected)
  assert.equal(skills.length, 1)
  assert.equal(skills[0].name, 'mcp-apps-host')
  assert.ok(skills[0].body.includes('MCP Apps'))
})

check('every tool declares the four meta flags and a TypeBox schema', () => {
  for (const tool of registered.values()) {
    for (const key of ['isReadOnly', 'isDestructive', 'isConcurrencySafe', 'isOpenWorld']) {
      assert.equal(typeof tool.meta[key], 'boolean', `${tool.name}.meta.${key}`)
    }
    assert.ok(!(tool.meta.isReadOnly && tool.meta.isDestructive), `${tool.name} meta conflict`)
    assert.equal(tool.parameters[Symbol.for('TypeBox.Kind')], 'Object', `${tool.name} params kind`)
  }
})

const textOf = (result) => (Array.isArray(result?.content) ? result.content.map((part) => part.text ?? '').join('\n') : '')

const status = await registered.get('mcp_apps_host_status').execute({ probe: true })
check('status reports the effective configuration', () => {
  const body = textOf(status)
  assert.equal(status.isError, undefined)
  assert.ok(body.includes('state: configured'), body.slice(0, 200))
  assert.ok(body.includes('serverName: demo'))
  assert.ok(body.includes('probe: ok'), body.slice(0, 400))
})

const listing = await registered.get('mcp_apps_list_tools').execute({ includeResources: true })
check('list_tools preserves the card form per tool', () => {
  const body = textOf(listing)
  assert.ok(body.includes('demo_interactive'), body.slice(0, 300))
  assert.ok(body.includes('card: referenced(ui://demo/referenced-card)'), body)
  assert.ok(body.includes('resources: 1'), body)
})

const called = await registered.get('mcp_apps_call_tool').execute({ name: 'demo_interactive', arguments: { count: 2 } })
check('call_tool keeps the text projection and the card payload', () => {
  const body = textOf(called)
  assert.equal(called.isError, undefined, body)
  assert.ok(body.includes('Interactive demo card rendered (count=2'))
  assert.ok(body.includes('MCP Apps card: form=inline'), body)
  assert.ok(body.includes('demo-session'), body)
  assert.ok(!body.includes('<style>'), 'card HTML must stay out of the text result by default')
})

const calledCard = await registered.get('mcp_apps_call_tool').execute({ name: 'demo_interactive', includeCard: true })
check('call_tool includeCard appends the sandboxed document', () => {
  const body = textOf(calledCard)
  assert.ok(body.includes('<!DOCTYPE html>'), body.slice(0, 200))
  assert.ok(body.includes('Content-Security-Policy'))
  assert.ok(body.includes('sandbox="allow-scripts allow-forms allow-popups"'))
})

const missing = await registered.get('mcp_apps_call_tool').execute({ name: 'nope' })
check('unknown server tool is a readable error', () => {
  assert.equal(missing.isError, true)
  assert.ok(textOf(missing).includes('is not provided by server'))
})

const card = await registered.get('mcp_apps_render_card').execute({ uri: 'ui://demo/referenced-card' })
check('render_card builds the CSP document from a ui:// resource', () => {
  const body = textOf(card)
  assert.equal(card.isError, undefined, body.slice(0, 300))
  assert.ok(body.includes('MCP Apps referenced-form demo'))
  assert.ok(body.includes("default-src 'none'"))
  assert.ok(body.includes('img-src data: blob: https:'))
})

const blocked = await registered.get('mcp_apps_render_card').execute({ uri: 'file:///etc/passwd' })
check('render_card refuses non-ui:// resources', () => {
  assert.equal(blocked.isError, true)
  assert.ok(textOf(blocked).includes('only ui:// URIs are allowed'))
})

const handshake = await registered.get('mcp_apps_bridge').execute({
  method: 'ui/initialize',
  tool: 'demo_interactive',
  arguments: { count: 4 },
})
check('bridge ui/initialize replays lastToolResult and notifications', () => {
  const parsed = JSON.parse(textOf(handshake).replace(/\n… \(\d+ more characters\)$/, ''))
  assert.equal(parsed.result.protocolVersion, '2025-06-18')
  assert.equal(parsed.result.lastToolResult.structuredContent.session_id, 'demo-session')
  assert.equal(parsed.result.sessionId, 'demo-session')
  assert.equal(parsed.notifications.length, 2)
  assert.equal(parsed.notifications[0].method, 'ui/notifications/tool-input')
  assert.equal(parsed.notifications[1].params.result.structuredContent.count, 4)
})

const bridgedCall = await registered.get('mcp_apps_bridge').execute({
  method: 'tools/call',
  params: { name: 'demo_interactive', arguments: { count: 3 }, sessionId: 'demo-session' },
})
check('bridge tools/call injects session_id and returns the result', () => {
  const parsed = JSON.parse(textOf(bridgedCall))
  assert.equal(parsed.result.structuredContent.received_session_id, 'demo-session')
  assert.ok(parsed.result._meta.ui.resource.text.includes('MCP Apps interactive demo'))
})

const refused = await registered.get('mcp_apps_bridge').execute({
  method: 'resources/read',
  params: { uri: 'file:///etc/passwd' },
})
check('bridge resources/read keeps the ui:// gate', () => {
  assert.equal(refused.isError, true)
  assert.ok(textOf(refused).includes('resource not accessible from a card'))
})

const unknownBridgeTool = await registered.get('mcp_apps_bridge').execute({
  method: 'tools/call',
  params: { name: 'nope', arguments: {} },
})
check('bridge tools/call is whitelisted', () => {
  assert.equal(unknownBridgeTool.isError, true)
  assert.ok(textOf(unknownBridgeTool).includes('is not provided by server'))
})

await registered.get('mcp_apps_bridge').execute({
  method: 'ui/update-model-context',
  params: { text: 'invisible context' },
  callId: 'card-1',
})
const message = await registered.get('mcp_apps_bridge').execute({
  method: 'ui/message',
  params: { text: 'refresh the cart' },
  callId: 'card-1',
})
check('bridge stages ui/update-model-context for the next ui/message', () => {
  const parsed = JSON.parse(textOf(message))
  assert.equal(parsed.result.text, 'refresh the cart')
  assert.equal(parsed.result.stagedContext, 'invisible context')
  assert.equal(parsed.result.delivered, false)
})

process.env.MCP_APPS_SERVER_NAME = ''
process.env.MCP_APPS_COMMAND = ''
const unconfigured = await registered.get('mcp_apps_list_tools').execute({})
check('an unconfigured host returns readable text, never throws', () => {
  assert.equal(unconfigured.isError, true)
  assert.ok(textOf(unconfigured).includes('no MCP Apps server configured'))
})

const failed = checks.filter((entry) => !entry.ok)
for (const entry of checks) {
  console.log(`${entry.ok ? 'ok  ' : 'FAIL'} ${entry.name}${entry.ok ? '' : `\n     ${entry.detail}`}`)
}
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
process.exit(failed.length === 0 ? 0 : 1)

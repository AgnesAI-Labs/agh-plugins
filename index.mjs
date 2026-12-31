import { spawn } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

// TypeBox.Kind tagging only, so the schemas carry Symbol.for('TypeBox.Kind') without a runtime dependency.
const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const string = (maxLength = 4096, minLength = 1) => ({ [Kind]: 'String', type: 'string', minLength, maxLength })
const optional = schema => ({ ...schema, [Optional]: 'Optional' })
const enumeration = (...values) => ({
  [Kind]: 'Union',
  anyOf: values.map(value => ({ [Kind]: 'Literal', const: value, type: 'string' })),
})
const object = properties => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required: Object.keys(properties).filter(key => !properties[key][Optional]),
  additionalProperties: false,
})

const HERE = dirname(fileURLToPath(import.meta.url))
export const PLUGIN_ID = 'agh-tauri'
export const OPENCODE_SESSION_HEADER = 'x-deepseek-harness-session-id'
const SKILL_NAME = 'desktop-shell-bridge'

export function safeWebUrl(value) {
  if (typeof value !== 'string')
    return null
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
  }
  catch {
    return null
  }
}

export function isOpenCodeRoute(provider, baseURL) {
  if (typeof provider === 'string' && provider.toLowerCase().startsWith('opencode'))
    return true
  if (typeof baseURL !== 'string')
    return false
  try {
    const host = new URL(baseURL).hostname.toLowerCase()
    return host === 'opencode.ai' || host.endsWith('.opencode.ai')
  }
  catch {
    return false
  }
}

function text(body, isError = false) {
  return isError
    ? { content: [{ type: 'text', text: body }], isError: true }
    : { content: [{ type: 'text', text: body }] }
}

function launcher() {
  if (process.platform === 'win32')
    return { command: 'explorer', prefix: [] }
  return { command: process.platform === 'darwin' ? 'open' : 'xdg-open', prefix: [] }
}

function spawnDetached(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

const linkCheck = {
  name: 'desktop_link_check',
  description: 'Check whether an incoming link is an absolute http(s) address that a desktop shell may hand to the system browser. Reports the normalized address and the rejection reason without opening anything.',
  parameters: object({ url: string(2048) }),
  meta: {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: false,
  },
  async execute({ url }) {
    const safe = safeWebUrl(url)
    if (!safe) {
      let reason = 'not an absolute URL'
      try {
        const parsed = new URL(String(url))
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
          reason = `protocol ${parsed.protocol} is not allowed`
      }
      catch {}
      return text(['safe: false', `target: ${String(url)}`, `reason: ${reason}`].join('\n'))
    }
    const parsed = new URL(safe)
    return text([
      'safe: true',
      `scheme: ${parsed.protocol.replace(':', '')}`,
      `host: ${parsed.host}`,
      `href: ${safe}`,
    ].join('\n'))
  },
}

const opencodeCheck = {
  name: 'opencode_route_check',
  description: 'Decide whether an LLM request is routed to OpenCode, and therefore needs the session id request header. Matches a provider id with an opencode prefix or any opencode.ai host, exactly like the desktop bridge.',
  parameters: object({
    provider: string(200),
    baseUrl: optional(string(2048)),
  }),
  meta: {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: false,
  },
  async execute({ provider, baseUrl }) {
    const matched = isOpenCodeRoute(provider, baseUrl)
    return text([
      `provider: ${provider}`,
      `baseUrl: ${baseUrl ?? '(none)'}`,
      `opencode: ${matched}`,
      `header: ${OPENCODE_SESSION_HEADER}`,
      `action: ${matched ? 'attach the session id header' : 'leave request headers untouched'}`,
    ].join('\n'))
  },
}

const openTarget = {
  name: 'desktop_open_target',
  description: 'Open a validated web link or an existing directory with the platform launcher (xdg-open, open, explorer). Rejects unsafe protocols and missing directories before spawning anything.',
  parameters: object({
    kind: enumeration('url', 'directory'),
    target: string(2048),
  }),
  meta: {
    isReadOnly: false,
    isDestructive: false,
    isConcurrencySafe: false,
    isOpenWorld: true,
  },
  async execute({ kind, target }) {
    if (kind === 'url') {
      const safe = safeWebUrl(target)
      if (!safe)
        return text(`refused: ${target} is not an absolute http(s) URL`, true)
      try {
        await spawnDetached(launcher().command, [safe])
      }
      catch (error) {
        return text(`launch failed: ${error instanceof Error ? error.message : String(error)}`, true)
      }
      return text(`opened url: ${safe}`)
    }
    if (kind !== 'directory')
      return text(`refused: unsupported kind ${String(kind)}`, true)
    let isDirectory = false
    try {
      isDirectory = statSync(target).isDirectory()
    }
    catch {
      isDirectory = false
    }
    if (!isDirectory)
      return text(`refused: ${target} is not an existing directory`, true)
    const command = process.platform === 'win32' ? 'explorer' : launcher().command
    const normalized = process.platform === 'win32' ? target.replace(/\//g, '\\') : target
    try {
      await spawnDetached(command, [normalized])
    }
    catch (error) {
      return text(`launch failed: ${error instanceof Error ? error.message : String(error)}`, true)
    }
    return text(`opened directory: ${normalized}`)
  },
}

export const main = {
  name: PLUGIN_ID,
  inject: ['tools', 'skills'],
  apply(ctx) {
    ctx.tools.register(linkCheck)
    ctx.tools.register(opencodeCheck)
    ctx.tools.register(openTarget)

    const body = readFileSync(join(HERE, 'SKILL.md'), 'utf8')
    ctx.skills.register({
      name: SKILL_NAME,
      description: 'Use the desktop shell bridge tools to validate links, open native targets and check OpenCode header routing.',
      body,
    })
  },
}

export default main

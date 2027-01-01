// Static consistency check between an OpenPets plugin manifest and the `ctx.*`
// calls in its source. Both inputs are text the caller supplies; nothing is
// executed, fetched or written, and unknown calls are reported as "not covered"
// instead of being guessed at.
import {
  CONFIG_FIELD_TYPES,
  DEPRECATED_PERMISSIONS,
  ID_SHAPES,
  METHOD_CONDITIONS,
  METHOD_PERMISSIONS,
  PERMISSIONS,
} from './reference.mjs'

function finding(severity, area, message) {
  return { severity, area, message }
}

function describeType(value) {
  if (Array.isArray(value)) return 'array'
  if (value === null) return 'null'
  return typeof value
}

function checkManifest(manifest, findings) {
  if (!manifest.name || typeof manifest.name !== 'string') {
    findings.push(finding('warn', 'manifest.name', 'Name the package: `"name": "<plugin-name>"`. The host shows it in the Plugins window.'))
  }
  if (!manifest.version || typeof manifest.version !== 'string') {
    findings.push(finding('warn', 'manifest.version', 'Add a `version` string; the host uses it for install and updates.'))
  }

  const permissions = manifest.permissions
  if (permissions === undefined) {
    findings.push(finding('warn', 'permissions', 'No `permissions` array: every gated namespace (schedule, storage, ui, audio, ...) stays unavailable at runtime.'))
  } else if (!Array.isArray(permissions)) {
    findings.push(finding('error', 'permissions', `\`permissions\` must be an array, found ${describeType(permissions)}.`))
  } else {
    const seen = new Set()
    for (const entry of permissions) {
      if (typeof entry !== 'string') {
        findings.push(finding('error', 'permissions', `\`permissions\` entries must be strings, found ${describeType(entry)}.`))
        continue
      }
      if (seen.has(entry)) findings.push(finding('warn', 'permissions', `\`${entry}\` is listed twice; the host reads it once, so remove the duplicate.`))
      seen.add(entry)
      if (!PERMISSIONS.includes(entry)) {
        findings.push(finding('error', 'permissions', `\`${entry}\` is not an SDK4 permission id, so it is never granted.`))
      } else if (DEPRECATED_PERMISSIONS[entry]) {
        findings.push(finding('note', 'permissions', `\`${entry}\` is deprecated: ${DEPRECATED_PERMISSIONS[entry]}`))
      }
    }
  }

  const configSchema = manifest.configSchema
  if (configSchema !== undefined) {
    if (!configSchema || typeof configSchema !== 'object' || Array.isArray(configSchema)) {
      findings.push(finding('error', 'configSchema', `\`configSchema\` must be an object of fields, found ${describeType(configSchema)}.`))
    } else {
      for (const [key, spec] of Object.entries(configSchema)) {
        if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
          findings.push(finding('error', 'configSchema', `Field \`${key}\` must be an object with a \`type\`.`))
          continue
        }
        if (!CONFIG_FIELD_TYPES.includes(spec.type)) {
          findings.push(finding('error', 'configSchema', `Field \`${key}\` has type \`${String(spec.type)}\`; SDK4 accepts ${CONFIG_FIELD_TYPES.join(', ')}.`))
        }
        if (spec.type === 'select' && !Array.isArray(spec.options) && !Array.isArray(spec.choices)) {
          findings.push(finding('note', 'configSchema', `Field \`${key}\` is a select without \`options\`; declare the values the host should offer.`))
        }
      }
    }
  }

  const assets = manifest.assets
  if (assets !== undefined && (!assets || typeof assets !== 'object' || Array.isArray(assets))) {
    findings.push(finding('error', 'assets', `\`assets\` must be an object of declared asset lists, found ${describeType(assets)}.`))
  }

}

// Matches `ctx.<a>.<b>(` and `ctx.<a>.<b>.<c>(`; the third segment is kept for
// namespaces that expose nested surfaces (`ui.menu`, `ui.overview`).
const CALL_PATTERN = /ctx\.([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*))?\s*\(/g

function collectCalls(source) {
  const calls = new Map()
  let match
  while ((match = CALL_PATTERN.exec(source)) !== null) {
    const two = `${match[1]}.${match[2]}`
    const three = match[3] ? `${two}.${match[3]}` : null
    const key = three && Object.hasOwn(METHOD_PERMISSIONS, three) ? three : two
    const argumentText = source.slice(match.index + match[0].length, match.index + match[0].length + 800)
    const existing = calls.get(key)
    if (existing) {
      existing.count += 1
      existing.arguments.push(argumentText)
    } else {
      calls.set(key, { count: 1, arguments: [argumentText] })
    }
  }
  return calls
}

function permissionsFor(method) {
  const value = METHOD_PERMISSIONS[method]
  if (value === null || value === undefined) return []
  return Array.isArray(value) ? value : [value]
}


const LITERAL_ID_RULES = [
  { method: 'commands.register', shape: 'command', pattern: /\bid\s*:\s*(['"])([^'"]+)\1/g },
  { method: 'ui.delivery', shape: 'delivery', pattern: /\bkey\s*:\s*(['"])([^'"]+)\1/g },
  { method: 'assistant.registerCapability', shape: 'assistantCapability', pattern: /\bid\s*:\s*(['"])([^'"]+)\1/g },
]

const BUBBLE_METHODS = ['ui.bubble', 'ui.alert', 'pet.speak']

function checkLiteralIds(calls, findings) {
  const check = (shape, value, where) => {
    const rule = ID_SHAPES[shape]
    if (!rule || new RegExp(rule.pattern).test(value)) return
    const shown = value.length > 48 ? `${value.slice(0, 48)}...` : value
    findings.push(finding('error', 'ids', `${where} uses \`${shown}\` (${value.length} chars), which breaks the documented shape: ${rule.note}`))
  }

  for (const rule of LITERAL_ID_RULES) {
    const call = calls.get(rule.method)
    if (!call) continue
    for (const text of call.arguments) {
      for (const match of text.matchAll(rule.pattern)) {
        check(rule.shape, match[2], `\`ctx.${rule.method}\``)
      }
    }
  }

  for (const method of BUBBLE_METHODS) {
    const call = calls.get(method)
    if (!call) continue
    for (const text of call.arguments) {
      const actions = /actions\s*:\s*\[([\s\S]{0,800}?)\]/.exec(text)
      if (!actions) continue
      for (const match of actions[1].matchAll(/\bid\s*:\s*(['"])([^'"]+)\1/g)) {
        check('bubbleAction', match[2], `\`ctx.${method}\` bubble action`)
      }
    }
  }

  const perform = calls.get('pet.perform')
  if (perform) {
    for (const text of perform.arguments) {
      const literal = /^\s*(['"])(pet:[^'"]+)\1/.exec(text)
      if (literal) check('companionAction', literal[2], '`ctx.pet.perform`')
    }
  }
}

function checkSource(source, declared, findings) {
  if (typeof source !== 'string' || source.trim().length === 0) return
  const calls = collectCalls(source)
  if (calls.size === 0) {
    findings.push(finding('note', 'source', 'No `ctx.<namespace>.<method>(` call found. A plugin registers with `OpenPetsPlugin.register({ start(ctx) { ... } })`.'))
    return
  }

  const has = (permission) => declared.has(permission)
  const required = new Map()
  const add = (permission, caller) => {
    if (!required.has(permission)) required.set(permission, [])
    required.get(permission).push(caller)
  }

  for (const [method, call] of calls) {
    if (!Object.hasOwn(METHOD_PERMISSIONS, method)) {
      findings.push(finding('note', 'source', `\`ctx.${method}\` is not in the SDK4 permission table; confirm the \`Requires ...\` note on that interface in the declarations.`))
      continue
    }
    for (const permission of permissionsFor(method)) add(permission, `ctx.${method}`)
    for (const condition of METHOD_CONDITIONS) {
      if (condition.method !== method) continue
      if (!call.arguments.some((text) => condition.when.test(text))) continue
      add(condition.permission, `ctx.${method}`)
      findings.push(finding('note', 'source', condition.note))
    }
  }

  for (const [permission, callers] of required) {
    if (has(permission)) continue
    const unique = [...new Set(callers)]
    findings.push(finding('warn', 'permissions', `${unique.join(', ')} needs \`${permission}\`, which the manifest does not declare.`))
  }
  for (const permission of declared) {
    if (permission === 'pet:speak') continue
    if (required.has(permission)) continue
    findings.push(finding('note', 'permissions', `\`${permission}\` is declared but no covered \`ctx\` call in this source needs it.`))
  }

  checkLiteralIds(calls, findings)

  if (/\bctx\.pet\b/.test(source) && /\bctx\.pets\./.test(source)) {
    findings.push(finding('note', 'source', '`ctx.pet` is an alias for `ctx.pets.default`; `ctx.pets.get(companionId)` returns a full handle for one companion.'))
  }
  if (/\bctx\.http\.fetch\b/.test(source)) {
    findings.push(finding('note', 'source', '`ctx.http.fetch` is the GET-only v2 alias of `ctx.net.fetch`; streaming and other methods live on `ctx.net`.'))
  }
}

export function inspectPlugin({ manifest = '', source = '' } = {}) {
  const findings = []
  let parsedManifest = null

  const manifestText = typeof manifest === 'string' ? manifest.trim() : ''
  if (manifestText.length === 0) {
    findings.push(finding('note', 'manifest', 'No manifest text supplied; pass the plugin\'s manifest JSON as `manifest` to check it.'))
  } else {
    try {
      parsedManifest = JSON.parse(manifestText)
    } catch (error) {
      findings.push(finding('error', 'manifest', `Manifest is not valid JSON: ${error.message}`))
    }
    if (parsedManifest !== null) {
      if (!parsedManifest || typeof parsedManifest !== 'object' || Array.isArray(parsedManifest)) {
        findings.push(finding('error', 'manifest', `Manifest must be a JSON object, found ${describeType(parsedManifest)}.`))
        parsedManifest = null
      }
    }
  }

  if (parsedManifest) checkManifest(parsedManifest, findings)

  const declared = new Set(
    Array.isArray(parsedManifest?.permissions)
      ? parsedManifest.permissions.filter((entry) => typeof entry === 'string')
      : [],
  )
  if (typeof source === 'string' && source.trim().length === 0) {
    findings.push(finding('note', 'source', 'No source text supplied; pass the plugin entry file as `source` to cross-check its `ctx` calls.'))
  }
  checkSource(source, declared, findings)

  if (findings.length === 0) {
    findings.push(finding('ok', 'summary', 'No mismatch found between the manifest permissions and the `ctx` calls in this source.'))
  }

  const order = { error: 0, warn: 1, note: 2, ok: 3 }
  findings.sort((a, b) => order[a.severity] - order[b.severity])

  const counts = { error: 0, warn: 0, note: 0, ok: 0 }
  for (const item of findings) counts[item.severity] += 1

  return { findings, counts, manifest: parsedManifest }
}

export function renderReport(result) {
  const { findings, counts, manifest } = result
  const title = manifest && typeof manifest.name === 'string' ? `\`${manifest.name}\`` : 'the supplied plugin'
  const lines = [
    `Static SDK4 check for ${title}: ${counts.error} error(s), ${counts.warn} warning(s), ${counts.note} note(s).`,
    '',
    '| Severity | Area | Finding |',
    '| --- | --- | --- |',
    ...findings.map((item) => `| ${item.severity} | ${item.area} | ${String(item.message).replace(/\|/g, '\\|')} |`),
    '',
    'This is a text check against the published SDK4 declarations: it never runs the plugin and never contacts the OpenPets app. `error` means the value cannot work as written, `warn` means a permission or shape the runtime needs is missing here, and `note` is context.',
  ]
  return lines.join('\n')
}

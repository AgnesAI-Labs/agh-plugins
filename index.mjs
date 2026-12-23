/**
 * ModelGo provider for AGH.
 *
 * Registers a streaming model adapter for the ModelGo gateway, contributes the
 * ModelGo model catalog to the model picker, and exposes two tools: model
 * listing and image generation.
 *
 * The API key is read from the plugin's configured environment variable or from
 * a credential the host binds to the route. Keys are never logged.
 */
import { readFileSync } from 'node:fs'
import { modelgoAdapter, configure, contributedRoute, pluginState } from './lib/adapter.mjs'
import { CONSOLE_URL, apiKeyFor, fetchModels, modelsFromList, redact } from './lib/config.mjs'

const shippedProfiles = JSON.parse(readFileSync(new URL('./data/model-profiles.json', import.meta.url), 'utf8'))

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')
const str = (extra = {}) => ({ type: 'string', [Kind]: 'String', ...extra })
const bool = () => ({ type: 'boolean', [Kind]: 'Boolean' })
const int = (extra = {}) => ({ type: 'integer', [Kind]: 'Integer', ...extra })
const opt = (schema) => ({ ...schema, [Optional]: 'Optional' })
const obj = (properties) => ({ type: 'object', properties, additionalProperties: false, [Kind]: 'Object' })

const adapter = modelgoAdapter

function textResult(text, structured) {
  return { content: [{ type: 'text', text }], ...(structured === undefined ? {} : { structured }) }
}

function errorResult(message) {
  return { content: [{ type: 'text', text: message }], isError: true }
}

const siteInfo = {
  name: 'modelgo_site_info',
  description: 'Report the configured ModelGo site, API key source, route and how many models are served. Makes no network request.',
  parameters: obj({}),
  meta: {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: false,
  },
  async execute(args, ctx) {
    ctx?.signal?.throwIfAborted?.()
    const config = pluginState.config
    const models = pluginState.catalog ?? contributedRoute(config.baseURL, config).models
    return textResult(JSON.stringify({
      baseURL: config.baseURL,
      route: 'modelgo',
      apiKeyEnv: config.apiKeyEnv,
      apiKeyConfigured: Boolean(apiKeyFor(config)),
      console: CONSOLE_URL,
      modelCount: models.length,
    }))
  },
}

const listModels = {
  name: 'modelgo_list_models',
  description: 'List the chat models the ModelGo gateway serves for the configured key. Pass refresh=true to read the site again instead of the shipped catalog.',
  parameters: obj({
    refresh: opt(bool()),
  }),
  meta: {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: true,
  },
  async execute(args, ctx) {
    ctx?.signal?.throwIfAborted?.()
    const config = pluginState.config
    const key = apiKeyFor(config)
    if (!key) {
      return errorResult(`ModelGo: no API key set. Set the plugin's apiKeyEnv variable (${config.apiKeyEnv}) or bind a credential to route "modelgo". Create a key at ${CONSOLE_URL}.`)
    }
    try {
      const body = await fetchModels({ baseURL: config.baseURL, apiKey: key, signal: ctx?.signal })
      const models = modelsFromList(body, config.baseURL, shippedProfiles)
      const ids = models.map((model) => model.id)
      return textResult(
        ids.length ? `${ids.length} model(s) on ${config.baseURL}:\n${ids.map((id) => `- ${id}`).join('\n')}` : `No chat models listed by ${config.baseURL}.`,
        { baseURL: config.baseURL, count: ids.length, models: ids },
      )
    } catch (error) {
      if (ctx?.signal?.aborted) throw error
      return errorResult(redact(`ModelGo: cannot read the model list from ${config.baseURL}: ${error?.message ?? error}`, key))
    }
  },
}

function imageSize(value) {
  return typeof value === 'string' && /^\d{2,5}x\d{2,5}$/.test(value) ? value : undefined
}

const generateImage = {
  name: 'modelgo_generate_image',
  description: 'Generate one or more images with a ModelGo image model. Returns the images inline and names the model used. Each call is charged at ModelGo prices.',
  parameters: obj({
    prompt: str({ minLength: 1, maxLength: 8000, description: 'What the image should show.' }),
    model: opt(str({ description: 'ModelGo image model id; defaults to the configured image model.' })),
    n: opt(int({ minimum: 1, maximum: 4, description: 'How many images to generate (1-4).' })),
    size: opt(str({ description: 'Requested image size, such as 1024x1024.' })),
    quality: opt(str({ description: 'Requested quality, such as standard or hd.' })),
  }),
  meta: {
    isReadOnly: false,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: true,
  },
  async execute(args, ctx) {
    ctx?.signal?.throwIfAborted?.()
    const config = pluginState.config
    const key = apiKeyFor(config)
    if (!key) {
      return errorResult(`ModelGo: no API key set. Set the plugin's apiKeyEnv variable (${config.apiKeyEnv}). Create a key at ${CONSOLE_URL}.`)
    }
    const model = typeof args?.model === 'string' && args.model.trim() ? args.model.trim() : config.imageModel
    if (!model) {
      return errorResult('ModelGo: no image model selected. Pass model, or set imageModel in the plugin configuration.')
    }
    const body = {
      model,
      prompt: args.prompt,
      n: Number.isInteger(args?.n) ? Math.min(4, Math.max(1, args.n)) : 1,
      response_format: 'b64_json',
      ...(imageSize(args?.size) ? { size: args.size } : {}),
      ...(typeof args?.quality === 'string' && args.quality.trim() ? { quality: args.quality.trim() } : {}),
    }
    let payload
    try {
      const response = await fetch(`${config.baseURL}/v1/images/generations`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
          'x-modelgo-client': 'agh-modelgo-provider/0.10.0',
        },
        body: JSON.stringify(body),
        signal: ctx?.signal,
      })
      if (!response.ok) {
        let detail = ''
        try { detail = (await response.text()).slice(0, 600) } catch { /* ignore */ }
        return errorResult(redact(`ModelGo: ${config.baseURL}/v1/images/generations answered HTTP ${response.status}${detail ? `: ${detail}` : ''}`, key))
      }
      payload = await response.json()
    } catch (error) {
      if (ctx?.signal?.aborted) throw error
      return errorResult(redact(`ModelGo: cannot generate images: ${error?.message ?? error}`, key))
    }
    const items = Array.isArray(payload?.data) ? payload.data : []
    if (!items.length) return errorResult('ModelGo: the image endpoint returned no images.')
    const content = []
    let saved = 0
    for (const item of items) {
      let data = typeof item?.b64_json === 'string' ? item.b64_json : ''
      if (!data && typeof item?.url === 'string') {
        try {
          const image = await fetch(item.url, { signal: ctx?.signal })
          if (image.ok) data = Buffer.from(await image.arrayBuffer()).toString('base64')
        } catch { /* named below */ }
      }
      if (!data) continue
      if (data.length > 12 * 1024 * 1024) continue
      content.push({ type: 'image', data, mimeType: 'image/png' })
      saved += 1
    }
    if (!saved) return errorResult('ModelGo: the images could not be read back from the response.')
    content.unshift({ type: 'text', text: `ModelGo generated ${saved} image(s) with ${model}.` })
    return { content }
  },
}

export const tools = { siteInfo, listModels, generateImage }
export { adapter }

export const main = {
  inject: ['tools', 'providers'],
  async apply(ctx, config) {
    configure(config, shippedProfiles)
    // The host provides this module through its import map. A bare author test
    // harness may import this file without that map, so fall back to the same
    // structural kind the host uses.
    let modelAdapterKind = { kind: 'model-adapter', scope: 'generation', validate() {} }
    try {
      ({ modelAdapterKind } = await import('@agnes/plugin-runtime'))
    } catch { /* author test host without the runtime import map */ }
    ctx.providers.register(modelAdapterKind, adapter)
    ctx.tools.register(siteInfo)
    ctx.tools.register(listModels)
    ctx.tools.register(generateImage)
  },
}

export default main

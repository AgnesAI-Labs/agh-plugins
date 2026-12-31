/**
 * ModelGo provider for AGH.
 *
 * Registers a model adapter that serves ModelGo over the protocol each model
 * advertises (OpenAI Chat Completions, OpenAI Responses, Anthropic Messages),
 * the ModelGo catalog in the model picker, and three tools: model listing,
 * image-model listing and image generation.
 *
 * The API key is read from the plugin's configured environment variable or from
 * a credential the host binds to the route. Keys are never logged.
 */
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { modelgoAdapter, configure, currentModels, contributedRoute, pluginState } from './lib/adapter.mjs'
import { CONSOLE_URL, apiKeyFor, chatEntries, fetchModels, fillProtocols, mergeProfiles, modelRecord, priceTable, protocolOf, redact } from './lib/config.mjs'
import { GEMINI_IMAGE, MAX_IMAGES, generateImages, imageModels, imageProtocol, imageRequest, saveImages } from './lib/images.mjs'

const shippedProfiles = JSON.parse(readFileSync(new URL('./data/model-profiles.json', import.meta.url), 'utf8'))
const shippedPrices = JSON.parse(readFileSync(new URL('./data/official-prices.json', import.meta.url), 'utf8'))

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')
const str = (extra = {}) => ({ type: 'string', [Kind]: 'String', ...extra })
const bool = () => ({ type: 'boolean', [Kind]: 'Boolean' })
const int = (extra = {}) => ({ type: 'integer', [Kind]: 'Integer', ...extra })
const opt = (schema) => ({ ...schema, [Optional]: 'Optional' })
const obj = (properties) => ({ type: 'object', properties, additionalProperties: false, [Kind]: 'Object' })

const adapter = modelgoAdapter
const VERSION = '0.16.0'

/**
 * The shipped snapshot: imported profiles corrected by the manual ones, and the
 * published prices of both tables of the price file (the vendor's own `models`
 * and the checked `catalog_verified`), through the one function that merges them.
 */
const shippedSnapshot = Object.freeze({
  profiles: mergeProfiles(shippedProfiles),
  prices: priceTable(shippedPrices),
  outputLimits: shippedProfiles.outputLimits?.models ?? {},
})

function shipped() {
  return { profiles: shippedSnapshot.profiles, prices: shippedSnapshot.prices, outputLimits: shippedSnapshot.outputLimits }
}

const shippedOptions = () => ({ ...shipped(), baseURL: pluginState.config.baseURL })

/** The shipped snapshot is used until the host hands the plugin its configuration. */
function ready() {
  if (!Object.keys(pluginState.profiles).length) configure(undefined, shipped())
  return pluginState.config
}

function textResult(text, structured) {
  return { content: [{ type: 'text', text }], ...(structured === undefined ? {} : { structured }) }
}

function errorResult(message) {
  return { content: [{ type: 'text', text: message }], isError: true }
}

const siteInfo = {
  name: 'modelgo_site_info',
  description: 'Report the configured ModelGo site, key source, route and how many models are served. Makes no network request.',
  parameters: obj({}),
  meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false },
  async execute(args, ctx) {
    ctx?.signal?.throwIfAborted?.()
    const config = ready()
    const models = currentModels()
    const byApi = {}
    for (const model of models) {
      const wire = protocolOf.get(model.id) ?? 'openai-completions'
      byApi[wire] = (byApi[wire] ?? 0) + 1
    }
    return textResult(JSON.stringify({
      baseURL: config.baseURL,
      route: 'modelgo',
      apiKeyEnv: config.apiKeyEnv,
      apiKeyConfigured: Boolean(apiKeyFor(config)),
      console: CONSOLE_URL,
      modelCount: models.length,
      modelsByProtocol: byApi,
      imageModel: config.imageModel || null,
      version: VERSION,
    }))
  },
}

const listModels = {
  name: 'modelgo_list_models',
  description: 'List the chat models the ModelGo gateway serves for the configured key, with the protocol each one is called on. Pass refresh=true to read the site (and each model\'s endpoints) instead of the shipped catalog.',
  parameters: obj({ refresh: opt(bool()), api: opt(str({ description: 'Only models served on this protocol: openai-completions, openai-responses or anthropic-messages.' })) }),
  meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true },
  async execute(args, ctx) {
    ctx?.signal?.throwIfAborted?.()
    const config = ready()
    let models = currentModels()
    if (args?.refresh === true) {
      const key = apiKeyFor(config)
      if (!key) {
        return errorResult(`ModelGo: no API key set. Set the plugin's apiKeyEnv variable (${config.apiKeyEnv}) or bind a credential to route "modelgo". Create a key at ${CONSOLE_URL}.`)
      }
      try {
        const entries = chatEntries(await fetchModels({ baseURL: config.baseURL, apiKey: key, signal: ctx?.signal }))
        await fillProtocols(entries, { baseURL: config.baseURL, apiKey: key, signal: ctx?.signal })
        models = []
        for (const entry of entries) {
          const model = modelRecord(entry, { ...shippedOptions(), protocols: entry.protocols })
          if (model) models.push(model)
        }
      } catch (error) {
        if (ctx?.signal?.aborted) throw error
        return errorResult(redact(`ModelGo: cannot read the model list from ${config.baseURL}: ${error?.message ?? error}`, apiKeyFor(config)))
      }
    }
    const wanted = typeof args?.api === 'string' && args.api.trim() ? args.api.trim() : ''
    const shown = wanted ? models.filter((model) => (protocolOf.get(model.id) ?? 'openai-completions') === wanted) : models
    const rows = shown.map((model) => ({ id: model.id, protocol: protocolOf.get(model.id) ?? 'openai-completions', contextWindow: model.contextWindow, maxTokens: model.maxTokens, input: model.input, reasoning: model.reasoning, levels: model.thinkingLevelMap ? Object.keys(model.thinkingLevelMap).filter((level) => model.thinkingLevelMap[level] !== null) : [], cost: model.cost }))
    const text = rows.length
      ? `${rows.length} model(s) on ${config.baseURL}:\n${rows.map((row) => `- ${row.id} — ${row.protocol}, ${row.contextWindow} context, ${row.input.join('+')}${row.reasoning ? `, reasoning${row.levels.length ? ` (${row.levels.join('/')})` : ''}` : ''}${row.cost && (row.cost.input || row.cost.output) ? `, $${row.cost.input}/${row.cost.output} per Mtok` : ''}`).join('\n')}`
      : `No chat models listed by ${config.baseURL}${wanted ? ` on ${wanted}` : ''}.`
    return textResult(text, { baseURL: config.baseURL, count: rows.length, models: rows })
  },
}

const listImageModels = {
  name: 'modelgo_list_image_models',
  description: 'List the image models the ModelGo key may use, with the protocol each one takes on this site.',
  parameters: obj({}),
  meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true },
  async execute(args, ctx) {
    ctx?.signal?.throwIfAborted?.()
    const config = ready()
    const key = apiKeyFor(config)
    if (!key) {
      return errorResult(`ModelGo: no API key set. Set the plugin's apiKeyEnv variable (${config.apiKeyEnv}). Create a key at ${CONSOLE_URL}.`)
    }
    try {
      const models = await imageModels({ baseURL: config.baseURL, apiKey: key, signal: ctx?.signal })
      const text = models.length
        ? `${models.length} image model(s) on ${config.baseURL}:\n${models.map((model) => `- ${model.id} — ${model.protocol}`).join('\n')}`
        : `No image model is offered to this key on a protocol this plugin speaks (${config.baseURL}).`
      return textResult(text, { baseURL: config.baseURL, count: models.length, models })
    } catch (error) {
      if (ctx?.signal?.aborted) throw error
      return errorResult(redact(`ModelGo: cannot read the image models from ${config.baseURL}: ${error?.message ?? error}`, key))
    }
  },
}

const IMAGE_FIELDS = ['prompt', 'model', 'n', 'size', 'aspect_ratio', 'resolution', 'quality']

function parseImageArgs(raw) {
  const args = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const unknown = Object.keys(args).filter((key) => !IMAGE_FIELDS.includes(key))
  if (unknown.length) throw new Error(`unknown argument ${unknown.join(', ')}`)
  const out = {}
  for (const key of IMAGE_FIELDS) {
    const value = args[key]
    if (value === undefined || value === null || value === '') continue
    if (key === 'n') {
      if (!Number.isInteger(value) || value < 1 || value > MAX_IMAGES) throw new Error(`n must be a whole number from 1 to ${MAX_IMAGES}`)
      out.n = value
    } else {
      if (typeof value !== 'string') throw new Error(`${key} must be a string`)
      if (value.trim()) out[key] = value.trim()
    }
  }
  if (!out.prompt) throw new Error('prompt must not be empty')
  out.n = out.n ?? 1
  return out
}

function imageDir() {
  const configured = pluginState.config.imageDir
  return configured || path.join(os.tmpdir(), 'modelgo-images')
}

const generateImage = {
  name: 'modelgo_generate_image',
  description: 'Generate 1-4 images from a text description with a ModelGo image model and save them as files on this computer. Returns the file paths; the images are not embedded in the reply. Every call costs the user money.',
  parameters: obj({
    prompt: str({ description: 'What the image should show, in full: subject, style, composition and any text it must contain.' }),
    model: opt(str({ description: 'ModelGo image model id; defaults to the configured image model.' })),
    n: opt(int({ description: `How many images, 1 to ${MAX_IMAGES}. Each one is charged. Default 1.` })),
    size: opt(str({ description: 'Width x height such as 1024x1024, or a tier such as 1K on models that use tiers.' })),
    aspect_ratio: opt(str({ description: 'Such as 16:9, on models that take a ratio instead of a size.' })),
    resolution: opt(str({ description: 'Resolution tier, on models that use one.' })),
    quality: opt(str({ description: 'Such as low, medium or high. Higher costs more.' })),
  }),
  meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true },
  async execute(args, ctx) {
    ctx?.signal?.throwIfAborted?.()
    const config = ready()
    const key = apiKeyFor(config)
    if (!key) {
      return errorResult(`ModelGo: no API key set. Set the plugin's apiKeyEnv variable (${config.apiKeyEnv}). Create a key at ${CONSOLE_URL}.`)
    }
    let call
    try {
      call = parseImageArgs(args)
    } catch (error) {
      return errorResult(`ModelGo: ${error.message}`)
    }
    const model = call.model ?? config.imageModel
    if (!model) {
      return errorResult('ModelGo: no image model selected. Pass model, or set imageModel in the plugin configuration.')
    }
    let protocol = imageProtocol(
      /gemini/i.test(model) ? [GEMINI_IMAGE, 'modelgo_images', 'openai_images'] : ['modelgo_images', 'openai_images'],
    )
    try {
      const offered = await imageModels({ baseURL: config.baseURL, apiKey: key, signal: ctx?.signal })
      const found = offered.find((entry) => entry.id === model)
      if (found) protocol = found.protocol
    } catch { /* the preferred protocol above still applies */ }
    let body
    try {
      body = imageRequest(protocol, model, call)
    } catch (error) {
      return errorResult(`ModelGo: ${error.message}`)
    }
    let generated
    try {
      generated = await generateImages({ site: config.baseURL, apiKey: key, protocol, model, body, signal: ctx?.signal })
    } catch (error) {
      if (ctx?.signal?.aborted) throw error
      return errorResult(redact(`ModelGo: could not generate the image with ${model} (${protocol}): ${error?.message ?? error}`, key))
    }
    let saved
    try {
      saved = await saveImages(imageDir(), generated.images, { record: { model, args: call } })
    } catch (error) {
      return errorResult(redact(`ModelGo: the images were generated but could not be saved: ${error?.message ?? error}`, key))
    }
    const size = (bytes) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`)
    const text = [
      `Generated ${saved.length} image(s) with ${model}:`,
      ...saved.map((image) => `- ${image.path} (${image.width ? `${image.width}x${image.height}, ` : ''}${size(image.bytes)})`),
      ...(generated.problems.length ? [`${generated.problems.length} more could not be kept: ${generated.problems[0]}`] : []),
      'The files are saved at these paths. Say that they are ready; do not describe details you have not seen.',
    ].join('\n')
    return textResult(text, { model, protocol, images: saved, problems: generated.problems })
  },
}

export const tools = { siteInfo, listModels, listImageModels, generateImage }
export { adapter }

export const main = {
  inject: ['tools', 'providers'],
  async apply(ctx, config) {
    configure(config, shipped())
    // The host provides this module through its import map; a bare author test
    // harness may import this file without it, so fall back to the same kind.
    let modelAdapterKind = { kind: 'model-adapter', scope: 'generation', validate() {} }
    try {
      ({ modelAdapterKind } = await import('@agnes/plugin-runtime'))
    } catch { /* author test host without the runtime import map */ }
    ctx.providers.register(modelAdapterKind, adapter)
    ctx.tools.register(siteInfo)
    ctx.tools.register(listModels)
    ctx.tools.register(listImageModels)
    ctx.tools.register(generateImage)
  },
}

export default main

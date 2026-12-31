/**
 * The ModelGo model adapter: contributes the site's catalog and streams each
 * model over the protocol it advertises.
 */
import { apiKeyFor, chatEntries, fetchModels, fillProtocols, modelRecord, protocolOf, settingsOf, shippedModels, siteRoot, ROUTE_ID, WIRE_ID } from './config.mjs'
import { streamChat } from './wire.mjs'

export const pluginState = {
  config: settingsOf(),
  catalog: null,
  catalogAt: 0,
  profiles: {},
  prices: {},
  outputLimits: {},
}

export function configure(config, shipped = {}) {
  pluginState.config = settingsOf(config)
  pluginState.profiles = shipped.profiles ?? {}
  pluginState.prices = shipped.prices ?? {}
  pluginState.outputLimits = shipped.outputLimits ?? {}
  pluginState.catalog = null
  pluginState.catalogAt = 0
}

const options = () => ({
  baseURL: pluginState.config.baseURL,
  profiles: pluginState.profiles,
  prices: pluginState.prices,
  outputLimits: pluginState.outputLimits,
})

/** Models served now: the last site read while it is fresh, else the shipped catalog. */
export function currentModels() {
  const config = pluginState.config
  if (pluginState.catalog && Date.now() - pluginState.catalogAt < config.catalogTtlMs) return pluginState.catalog
  return shippedModels(options())
}

export function contributedRoute() {
  return {
    route: ROUTE_ID,
    api: WIRE_ID,
    baseUrl: pluginState.config.baseURL,
    displayName: 'ModelGo',
    keyless: true,
    models: currentModels(),
  }
}

/** Read the site's list and the protocols of the models this key may use. */
async function refresh(signal) {
  const config = pluginState.config
  const key = apiKeyFor(config)
  if (!key) return undefined
  try {
    const entries = chatEntries(await fetchModels({ baseURL: config.baseURL, apiKey: key, signal }))
    await fillProtocols(entries, { baseURL: config.baseURL, apiKey: key, signal })
    const models = []
    for (const entry of entries) {
      const model = modelRecord(entry, { ...options(), protocols: entry.protocols })
      if (model) models.push(model)
    }
    if (models.length) {
      pluginState.catalog = models
      pluginState.catalogAt = Date.now()
    }
    return models
  } catch (error) {
    if (signal?.aborted) throw error
    return undefined
  }
}

export const modelgoAdapter = {
  id: WIRE_ID,
  wireApi: WIRE_ID,
  version: '0.16.0',
  capabilities: { imageInput: true, tools: true, streaming: true },
  async contributeRoutes(signal) {
    await refresh(signal)
    return [contributedRoute()]
  },
  create(config) {
    const lifetime = new AbortController()
    const credentials = new Map()
    const declared = Array.isArray(config?.routes) ? config.routes : []
    const routes = declared.length
      ? declared.map((route) => ({
          ...route,
          route: route.route || ROUTE_ID,
          api: WIRE_ID,
          baseUrl: siteRoot(route.baseUrl || pluginState.config.baseURL),
          models: Array.isArray(route.models) && route.models.length ? route.models.map((model) => ({ ...model, route: route.route || ROUTE_ID })) : currentModels(),
        }))
      : [contributedRoute()]
    const byRoute = new Map(routes.map((route) => [route.route, route]))
    const known = new Map()
    for (const route of routes) for (const model of route.models ?? []) known.set(model.id, model)

    return {
      id: WIRE_ID,
      routes: () => routes.map(({ models: _models, keyless: _keyless, ...decl }) => ({ ...decl })),
      models: (route) => (byRoute.get(route)?.models ?? []).map((model) => ({ ...model })),
      bindCredential(route, value) {
        if (typeof value === 'string' && value.trim()) credentials.set(route, value.trim())
        else credentials.delete(route)
      },
      async *stream(route, request, options) {
        const decl = byRoute.get(route)
        if (!decl) {
          yield { type: 'error', reason: 'error', code: 'NO_MODEL', message: `ModelGo: no route named "${route}" is configured`, retryable: false }
          return
        }
        const signal = options?.signal
          ? (typeof AbortSignal.any === 'function' ? AbortSignal.any([options.signal, lifetime.signal]) : options.signal)
          : lifetime.signal
        signal.throwIfAborted()
        const key = credentials.get(route) || apiKeyFor(pluginState.config)
        if (!key) {
          yield {
            type: 'error',
            reason: 'error',
            code: 'AUTH',
            message: `ModelGo: no API key set. Set the plugin's apiKeyEnv variable (${pluginState.config.apiKeyEnv}) or bind a credential to route "${route}". Create a key at https://console.modelgo.ai.`,
            retryable: false,
          }
          return
        }
        // The gateway refuses a call made on a protocol the model does not advertise.
        // The protocol this model advertises; the contributed route id is the adapter's own.
        const api = protocolOf.get(request?.model) ?? 'openai-completions'
        const entry = known.get(request?.model)
        yield* streamChat({ route, request, options: { ...options, signal }, apiKey: key, api, baseURL: decl.baseUrl, model: entry })
      },
      dispose() {
        lifetime.abort()
      },
    }
  },
}

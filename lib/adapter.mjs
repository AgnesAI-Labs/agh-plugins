import { apiKeyFor, fetchModels, modelsFromList, settingsOf, shippedModels, siteRoot, ROUTE_ID, WIRE_ID } from './config.mjs'
import { streamChat } from './wire.mjs'

export const pluginState = {
  config: settingsOf(),
  catalog: null,
  catalogAt: 0,
  shipped: {},
}

export function configure(config, shipped = {}) {
  pluginState.config = settingsOf(config)
  pluginState.shipped = shipped
  pluginState.catalog = null
  pluginState.catalogAt = 0
}

function modelListFor(baseURL, config) {
  const now = Date.now()
  if (pluginState.catalog && now - pluginState.catalogAt < config.catalogTtlMs) return pluginState.catalog
  return shippedModels(baseURL, pluginState.shipped)
}

export function contributedRoute(baseURL, config) {
  return {
    route: ROUTE_ID,
    api: WIRE_ID,
    baseUrl: baseURL,
    displayName: 'ModelGo',
    keyless: true,
    models: modelListFor(baseURL, config),
  }
}

export const modelgoAdapter = {
  id: WIRE_ID,
  wireApi: WIRE_ID,
  version: '0.10.0',
  capabilities: { imageInput: true, tools: true, streaming: true },
  async contributeRoutes(signal) {
    const config = pluginState.config
    const key = apiKeyFor(config)
    if (key) {
      try {
        const body = await fetchModels({ baseURL: config.baseURL, apiKey: key, signal })
        const models = modelsFromList(body, config.baseURL, pluginState.shipped)
        if (models.length) {
          pluginState.catalog = models
          pluginState.catalogAt = Date.now()
        }
      } catch (error) {
        if (signal?.aborted) throw error
      }
    }
    return [contributedRoute(config.baseURL, config)]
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
          models: Array.isArray(route.models) && route.models.length
            ? route.models.map((model) => ({ ...model, api: WIRE_ID, route: route.route || ROUTE_ID }))
            : modelListFor(siteRoot(route.baseUrl || pluginState.config.baseURL), pluginState.config),
        }))
      : [contributedRoute(pluginState.config.baseURL, pluginState.config)]
    const byRoute = new Map(routes.map((route) => [route.route, route]))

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
          yield {
            type: 'error',
            reason: 'error',
            code: 'NO_MODEL',
            message: `ModelGo: no route named "${route}" is configured`,
            retryable: false,
          }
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
        yield* streamChat({ route, request, options: { ...options, signal }, apiKey: key, baseURL: decl.baseUrl })
      },
      dispose() {
        lifetime.abort()
      },
    }
  },
}

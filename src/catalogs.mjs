// Static catalogs shipped with the package: the source's 24 sign-in channels and
// its 77-vendor aggregate registry, kept as data so both the tools and the
// gateway read the same list without a build step.
import { readPackageFile } from './assets.mjs'

const cache = new Map()

function load(name) {
  if (!cache.has(name)) {
    cache.set(name, JSON.parse(readPackageFile(name)))
  }
  return cache.get(name)
}

/** Every vendor the aggregate lane can carry a key for, in registry order. */
export function aggregateVendors() {
  return load('providers-registry.json')
}

/** One registry record, or undefined for an unknown id. */
export function aggregateVendor(id) {
  const needle = String(id || '').trim().toLowerCase()
  return aggregateVendors().find((vendor) => vendor.id === needle)
}

/** The 24 login channels the source serves, in roster order. */
export function loginChannels() {
  return load('channels.json')
}

export function loginChannel(id) {
  const needle = String(id || '').trim().toLowerCase()
  return loginChannels().find((channel) => channel.id === needle)
}

/** Where a channel's user signs in: its domain when known, else the org page. */
export function channelLoginUrl(channel) {
  if (typeof channel.domain === 'string' && channel.domain !== '') {
    return channel.domain.startsWith('http') ? channel.domain : `https://${channel.domain}`
  }
  return ''
}

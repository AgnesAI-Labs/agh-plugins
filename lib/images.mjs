/**
 * Image generation on the ModelGo gateway: the three protocols the site
 * advertises per model, the request each takes, and the files left on disk.
 *
 * The unified `modelgo_images` protocol is preferred: it names every refused
 * parameter and the values it accepts, before anything is charged.
 */
import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fetchJson, redact, siteRoot } from './config.mjs'

export const MAX_IMAGES = 4
export const GEMINI_IMAGE = 'gemini_generate_content_managed'
export const IMAGE_ROUTES = Object.freeze({
  modelgo_images: '/v1/modelgo/images',
  openai_images: '/v1/images/generations',
  [GEMINI_IMAGE]: (model) => `/v1beta/models/${encodeURIComponent(model)}:generateContent`,
})
const FIELDS = Object.freeze({
  modelgo_images: ['size', 'aspect_ratio', 'resolution', 'quality'],
  openai_images: ['size', 'quality'],
})
/** FLUX models take a ratio, a resolution tier and a quality word instead of pixel sizes. */
export const FLUX_VALUES = Object.freeze({
  aspect_ratio: '21:9, 2:1, 16:9, 3:2, 7:5, 4:3, 5:4, 1:1, 4:5, 3:4, 5:7, 2:3, 9:16, 1:2, 9:21',
  resolution: '1K, 1.5K, 2K, 2.5K, 3.5K, 4K',
  quality: 'low for Fast, high for Quality',
})
const isFlux = (model) => /^flux/i.test(String(model ?? ''))
const MAX_IMAGE_BYTES = 40 * 1024 * 1024
const IMAGE_ID = /(image|imagen|seedream)/i

/** Judged from the listing alone. */
export function mayBeImageModel(entry) {
  if (entry?.output?.length) return entry.output.includes('image')
  return IMAGE_ID.test(entry?.id ?? '')
}

/** The protocol to use for a model advertising `codes`, or `undefined` when none is spoken here. */
export function imageProtocol(codes) {
  return Object.keys(IMAGE_ROUTES).find((code) => codes?.includes(code))
}

/** The site's image models, with the protocol each one takes. */
export async function imageModels({ baseURL, apiKey, signal }) {
  const body = await fetchJson(`${siteRoot(baseURL)}/v1/models`, { apiKey, signal })
  const entries = (Array.isArray(body?.data) ? body.data : [])
    .filter((item) => typeof item?.id === 'string' && mayBeImageModel({ id: item.id, output: item.output_modalities }))
  const models = []
  for (const entry of entries) {
    let codes = Array.isArray(entry.public_protocols) ? entry.public_protocols : undefined
    if (!codes) {
      const url = entry.id.includes('/')
        ? `${siteRoot(baseURL)}/v1/models/endpoints?model=${encodeURIComponent(entry.id)}`
        : `${siteRoot(baseURL)}/v1/models/${encodeURIComponent(entry.id)}/endpoints`
      try {
        const listed = await fetchJson(url, { apiKey, signal })
        codes = (Array.isArray(listed?.data) ? listed.data : []).map((item) => item?.code).filter((code) => typeof code === 'string')
      } catch { /* the shipped choice below still applies */ }
    }
    const protocol = imageProtocol(codes) ?? (IMAGE_ID.test(entry.id) ? 'openai_images' : undefined)
    if (protocol) models.push({ id: entry.id, protocol })
  }
  return models
}

function geminiRequest(model, args) {
  if (args.n > 1 || args.quality) throw new Error('Gemini takes one image per request and no quality parameter. Nothing was sent.')
  if (args.resolution && args.size) throw new Error('Use either resolution or size for Gemini. Nothing was sent.')
  const imageConfig = {}
  if (args.aspect_ratio) imageConfig.aspectRatio = args.aspect_ratio
  const tier = args.resolution || args.size
  if (tier) {
    const size = tier.toLowerCase() === '512px' ? '512px' : tier.toUpperCase()
    if (!/^(?:512px|[1-9]\d*K)$/.test(size)) throw new Error('Use a Gemini image size tier (for example 1K), or omit it. Nothing was sent.')
    imageConfig.imageSize = size
  }
  return {
    contents: [{ role: 'user', parts: [{ text: args.prompt }] }],
    generationConfig: { responseModalities: ['IMAGE'], ...(Object.keys(imageConfig).length ? { imageConfig } : {}) },
  }
}

/** The JSON body for one generation; nothing is sent when a parameter does not exist on the protocol. */
export function imageRequest(protocol, model, args) {
  if (protocol === GEMINI_IMAGE) return geminiRequest(model, args)
  const body = { model, prompt: args.prompt }
  if (args.n > 1) body.n = args.n
  // FLUX takes a ratio and a tier on this protocol, and refuses a size in pixels.
  const flux = protocol === 'openai_images' && isFlux(model)
  const fields = flux ? Object.keys(FLUX_VALUES) : FIELDS[protocol] ?? ['size', 'quality']
  for (const field of ['size', 'aspect_ratio', 'resolution', 'quality']) {
    if (args[field] === undefined) continue
    if (!fields.includes(field)) {
      const use = flux ? fields.map((name) => `${name} (${FLUX_VALUES[name]})`).join(', ') : fields.join(' or ')
      throw new Error(`"${model}" does not take ${field} on this site; use ${use} instead, or leave it out. Nothing was sent.`)
    }
    body[field] = args[field]
  }
  if (protocol === 'modelgo_images') body.response_format = 'b64_json'
  return body
}

function geminiItems(answer) {
  const items = []
  for (const candidate of Array.isArray(answer?.candidates) ? answer.candidates : []) {
    for (const part of Array.isArray(candidate?.content?.parts) ? candidate.content.parts : []) {
      const inline = part?.inlineData ?? part?.inline_data
      if (!part?.thought && inline?.data) items.push({ b64_json: inline.data })
    }
  }
  return items
}

function geminiReason(answer, apiKey) {
  const said = new Set()
  const add = (value, label = '') => {
    if (typeof value !== 'string') return
    const line = redact(value, apiKey).replace(/[\s\p{Cc}]+/gu, ' ').trim()
    if (line) said.add(`${label}${line.slice(0, 300)}`)
  }
  add(answer?.promptFeedback?.blockReason, 'prompt blocked: ')
  for (const candidate of Array.isArray(answer?.candidates) ? answer.candidates : []) {
    if (!['STOP', 'FINISH_REASON_UNSPECIFIED'].includes(candidate?.finishReason)) add(candidate?.finishReason, 'stopped: ')
    add((Array.isArray(candidate?.content?.parts) ? candidate.content.parts : []).filter((p) => !p?.thought && typeof p?.text === 'string').map((p) => p.text).join(' '), 'the model said: ')
  }
  return said.size ? [...said].join('; ') : undefined
}

function jpegSize(data) {
  for (let at = 2; at + 9 < data.length && data[at] === 0xff;) {
    const marker = data[at + 1]
    if (marker === 0xff) { at += 1; continue }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: data.readUInt16BE(at + 7), height: data.readUInt16BE(at + 5) }
    at += 2 + data.readUInt16BE(at + 2)
  }
  return {}
}

function webpSize(data) {
  if (data.length < 30) return {}
  switch (data.toString('latin1', 12, 16)) {
    case 'VP8X': return { width: data.readUIntLE(24, 3) + 1, height: data.readUIntLE(27, 3) + 1 }
    case 'VP8L': { const bits = data.readUInt32LE(21); return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 } }
    case 'VP8 ': return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff }
    default: return {}
  }
}

/** Media type and size from the file itself; the declared ones are not trusted. */
export function sniffImage(data) {
  if (data.length < 12) return undefined
  if (data.readUInt32BE(0) === 0x89504e47) {
    return { mediaType: 'image/png', ext: 'png', width: data.length >= 24 ? data.readUInt32BE(16) : undefined, height: data.length >= 24 ? data.readUInt32BE(20) : undefined }
  }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { mediaType: 'image/jpeg', ext: 'jpg', ...jpegSize(data) }
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return { mediaType: 'image/webp', ext: 'webp', ...webpSize(data) }
  if (data.toString('latin1', 0, 4) === 'GIF8') return { mediaType: 'image/gif', ext: 'gif', width: data.readUInt16LE(6), height: data.readUInt16LE(8) }
  return undefined
}

async function download(url, site, signal) {
  let target
  try { target = new URL(url) } catch { throw new Error('the result link is not a URL') }
  if (target.protocol !== 'https:' && target.origin !== new URL(siteRoot(site)).origin) throw new Error('the result link is not https')
  const response = await fetch(target, { signal })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
}

/**
 * Generate images.
 * @returns the decoded images and what kept the others from being delivered.
 */
export async function generateImages({ site, apiKey, protocol, model, body, signal, timeoutMs = 290000 }) {
  const route = IMAGE_ROUTES[protocol]
  if (!route) throw new Error(`the site offers "${model}" on a protocol this plugin does not speak`)
  const endpoint = typeof route === 'function' ? route(model) : route
  const answer = await fetchJson(`${siteRoot(site)}${endpoint}`, { apiKey, signal, body, timeoutMs })
  const images = []
  const problems = []
  const items = protocol === GEMINI_IMAGE ? geminiItems(answer) : answer?.data
  for (const item of Array.isArray(items) ? items : []) {
    try {
      if (item?.error) throw new Error(redact(item.error.message ?? 'not generated', apiKey))
      const data = typeof item?.b64_json === 'string' && item.b64_json
        ? Buffer.from(item.b64_json, 'base64')
        : typeof item?.url === 'string' ? await download(item.url, site, signal) : undefined
      if (!data) throw new Error('the result carried no image')
      if (data.length > MAX_IMAGE_BYTES) throw new Error('the image is too large')
      const kind = sniffImage(data)
      if (!kind) throw new Error('the result is not a PNG, JPEG, WebP or GIF image')
      images.push({ data, ...kind, width: kind.width ?? item.width, height: kind.height ?? item.height })
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      problems.push(error.message)
    }
  }
  if (!images.length) {
    const reason = problems[0] ?? (protocol === GEMINI_IMAGE ? geminiReason(answer, apiKey) : undefined) ?? 'empty result'
    throw new Error(`the site answered but no image could be kept (${reason})`)
  }
  return { images, problems }
}

const two = (n) => String(n).padStart(2, '0')

/**
 * Write each image to its own file, readable by this user only.
 * @returns `[{ path, mediaType, bytes, width, height }]`.
 */
export async function saveImages(dir, images, { now = new Date(), record } = {}) {
  await mkdir(dir, { recursive: true })
  const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`
  const batch = randomBytes(3).toString('hex')
  const saved = []
  for (const [i, image] of images.entries()) {
    const file = path.join(dir, `modelgo-${stamp}-${batch}-${i + 1}.${image.ext}`)
    await writeFile(file, image.data, { flag: 'wx', mode: 0o600 })
    const size = image.width && image.height ? { width: image.width, height: image.height } : {}
    saved.push({ path: file, mediaType: image.mediaType, bytes: image.data.length, ...size })
    if (!record) continue
    const params = Object.fromEntries(['size', 'aspect_ratio', 'resolution', 'quality'].filter((name) => record.args?.[name] !== undefined).map((name) => [name, record.args[name]]))
    try {
      await writeFile(`${file}.json`, `${JSON.stringify({ v: 1, time: now.getTime(), model: record.model, prompt: record.args?.prompt ?? '', params, source: 'chat', ...size })}\n`, { flag: 'wx', mode: 0o600 })
    } catch { /* the prompt is lost, never the image */ }
  }
  return saved
}

// 视觉比对：纯 JS 的 PNG 解码 + SSIM 计算。
//
// 不依赖 sharp / canvas / Python：PNG 是 inflate + 逐行反滤波，灰度化后按
// 8x8 窗口算结构相似度。它只回答“两张图有多像”，不替代理做验收决定。

import { readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 }
const WINDOW = 8
const THRESHOLD = 0.9

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/** 解码 8-bit、非隔行 PNG 为灰度平面 + 宽高。 */
export function decodePngGray(buffer) {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('不是 PNG 文件（签名不匹配）')
  }
  let offset = 8
  let header = null
  const idat = []
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd > buffer.length) throw new Error(`PNG 分块 ${type} 越界`)
    if (type === 'IHDR') {
      header = {
        width: buffer.readUInt32BE(dataStart),
        height: buffer.readUInt32BE(dataStart + 4),
        bitDepth: buffer[dataStart + 8],
        colorType: buffer[dataStart + 9],
        interlace: buffer[dataStart + 12],
      }
    } else if (type === 'IDAT') {
      idat.push(buffer.subarray(dataStart, dataEnd))
    } else if (type === 'IEND') {
      break
    }
    offset = dataEnd + 4
  }
  if (!header) throw new Error('PNG 缺少 IHDR')
  const channels = CHANNELS[header.colorType]
  if (!channels) throw new Error(`不支持的 PNG colorType ${header.colorType}`)
  if (header.bitDepth !== 8) throw new Error(`只支持 8-bit PNG，收到 ${header.bitDepth}-bit`)
  if (header.interlace !== 0) throw new Error('不支持隔行 PNG（interlace=1），请导出普通 PNG')
  if (idat.length === 0) throw new Error('PNG 没有 IDAT 数据')

  const raw = inflateSync(Buffer.concat(idat))
  const bytesPerPixel = channels
  const stride = header.width * bytesPerPixel
  const expected = (stride + 1) * header.height
  if (raw.length < expected) throw new Error(`PNG 数据不足：期望 ${expected} 字节，实际 ${raw.length}`)

  const pixels = Buffer.alloc(stride * header.height)
  let prev = Buffer.alloc(stride)
  for (let y = 0; y < header.height; y += 1) {
    const filter = raw[y * (stride + 1)]
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    const out = pixels.subarray(y * stride, (y + 1) * stride)
    for (let x = 0; x < stride; x += 1) {
      const left = x >= bytesPerPixel ? out[x - bytesPerPixel] : 0
      const up = prev[x]
      const upLeft = x >= bytesPerPixel ? prev[x - bytesPerPixel] : 0
      let value = line[x]
      if (filter === 0) {
        // 无滤波
      } else if (filter === 1) {
        value += left
      } else if (filter === 2) {
        value += up
      } else if (filter === 3) {
        value += Math.floor((left + up) / 2)
      } else if (filter === 4) {
        value += paeth(left, up, upLeft)
      } else {
        throw new Error(`PNG 第 ${y} 行滤波类型 ${filter} 不受支持`)
      }
      out[x] = value & 0xff
    }
    prev = out
  }

  const gray = new Float64Array(header.width * header.height)
  for (let i = 0; i < gray.length; i += 1) {
    const base = i * bytesPerPixel
    if (channels === 1 || channels === 2) {
      gray[i] = pixels[base]
    } else {
      gray[i] = 0.299 * pixels[base] + 0.587 * pixels[base + 1] + 0.114 * pixels[base + 2]
    }
  }
  return { width: header.width, height: header.height, gray }
}

function mean(values) {
  let sum = 0
  for (const value of values) sum += value
  return sum / values.length
}

/** 8x8 窗口 SSIM；两张图按左上角对齐取公共区域。 */
export function ssim(a, b, { window = WINDOW } = {}) {
  const width = Math.min(a.width, b.width)
  const height = Math.min(a.height, b.height)
  if (width === 0 || height === 0) throw new Error('两张图没有可比较的公共区域')
  const c1 = (0.01 * 255) ** 2
  const c2 = (0.03 * 255) ** 2
  let total = 0
  let count = 0
  for (let y = 0; y + window <= height; y += window) {
    for (let x = 0; x + window <= width; x += window) {
      let sumA = 0
      let sumB = 0
      let sumAA = 0
      let sumBB = 0
      let sumAB = 0
      for (let dy = 0; dy < window; dy += 1) {
        for (let dx = 0; dx < window; dx += 1) {
          const va = a.gray[(y + dy) * a.width + (x + dx)]
          const vb = b.gray[(y + dy) * b.width + (x + dx)]
          sumA += va
          sumB += vb
          sumAA += va * va
          sumBB += vb * vb
          sumAB += va * vb
        }
      }
      const n = window * window
      const muA = sumA / n
      const muB = sumB / n
      const varA = sumAA / n - muA * muA
      const varB = sumBB / n - muB * muB
      const cov = sumAB / n - muA * muB
      const numerator = (2 * muA * muB + c1) * (2 * cov + c2)
      const denominator = (muA * muA + muB * muB + c1) * (varA + varB + c2)
      total += denominator === 0 ? 1 : numerator / denominator
      count += 1
    }
  }
  if (count === 0) {
    // 图比窗口还小：整图当单窗口。
    return ssim(a, b, { window: Math.max(1, Math.min(width, height)) })
  }
  return total / count
}

function crop(source, bounds) {
  const x = Math.max(0, Math.floor(bounds.x ?? 0))
  const y = Math.max(0, Math.floor(bounds.y ?? 0))
  const width = Math.min(Math.floor(bounds.width ?? bounds.w ?? 0), source.width - x)
  const height = Math.min(Math.floor(bounds.height ?? bounds.h ?? 0), source.height - y)
  if (width <= 0 || height <= 0) throw new Error(`区块边界无效：${JSON.stringify(bounds)}`)
  const gray = new Float64Array(width * height)
  for (let row = 0; row < height; row += 1) {
    for (let col = 0; col < width; col += 1) {
      gray[row * width + col] = source.gray[(y + row) * source.width + (x + col)]
    }
  }
  return { width, height, gray }
}

function asBounds(value) {
  if (Array.isArray(value)) return { x: value[0], y: value[1], width: value[2], height: value[3] }
  if (value && typeof value === 'object') return value
  return {}
}

export function scoreImages(refPath, candPath, { sectionsPath = null, readFile = readFileSync } = {}) {
  let ref
  let cand
  try {
    ref = decodePngGray(readFile(refPath))
    cand = decodePngGray(readFile(candPath))
  } catch (error) {
    return { ok: false, error: `无法解码截图：${error instanceof Error ? error.message : String(error)}`, ref: refPath, cand: candPath }
  }
  const result = {
    ok: true,
    ref: refPath,
    cand: candPath,
    ref_size: { width: ref.width, height: ref.height },
    cand_size: { width: cand.width, height: cand.height },
    compared_size: { width: Math.min(ref.width, cand.width), height: Math.min(ref.height, cand.height) },
    window: WINDOW,
    ssim: Math.round(ssim(ref, cand) * 10_000) / 10_000,
    threshold: THRESHOLD,
    note: 'SSIM 只是测量：一个总分不能替代逐区块验收；对齐裁剪方式见 compared_size。',
  }
  result.meets_threshold = result.ssim >= THRESHOLD

  if (sectionsPath) {
    let sections
    try {
      sections = JSON.parse(readFile(sectionsPath, 'utf8'))
    } catch (error) {
      return { ...result, ok: false, error: `sections JSON 读取失败：${error instanceof Error ? error.message : String(error)}` }
    }
    if (sections && !Array.isArray(sections) && Array.isArray(sections.sections)) sections = sections.sections
    if (!Array.isArray(sections)) {
      return { ...result, ok: false, error: 'sections JSON 必须是数组，或 {"sections": [...]}' }
    }
    const perSection = []
    for (const entry of sections) {
      const name = entry?.name ?? `section-${perSection.length + 1}`
      try {
        const refCrop = crop(ref, asBounds(entry.ref_bounds))
        const candCrop = crop(cand, asBounds(entry.cand_bounds))
        perSection.push({ name, ok: true, ssim: Math.round(ssim(refCrop, candCrop) * 10_000) / 10_000 })
      } catch (error) {
        perSection.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    }
    result.per_section = perSection
    const scored = perSection.filter((item) => item.ok)
    if (scored.length > 0) {
      result.worst_section = scored.reduce((worst, item) => (item.ssim < worst.ssim ? item : worst), scored[0])
    }
  }
  return result
}

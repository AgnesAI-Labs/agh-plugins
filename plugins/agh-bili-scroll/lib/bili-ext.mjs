// B站 公开接口的扩展读取层：首页推荐流、每周必看、弹幕、封面、故事板帧，
// 以及需要登录凭证才能用的写动作（发评论 @ 人 / 私信）。
// 凭证只从环境变量读（BILI_SESSDATA / BILI_JCT 或整条 BILI_SCROLL_COOKIE），
// 插件不写、不存、不打印任何凭证值。
import { BiliError, normalizeBvid, videoDetail } from './bili.mjs'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'
const REFERER = 'https://www.bilibili.com/'
const TIMEOUT_MS = 8000

// 凭证助手只有一份：这里既导入本地绑定，也对外转出，免得再出现"re-export 但没有本地绑定"的断裂。
import { cookieHeader, hasCredential, csrfToken } from './credential.mjs'

export { cookieHeader, hasCredential }

async function getJson(url, { withCookie = false } = {}) {
  const headers = {
    'user-agent': UA,
    referer: REFERER,
    accept: 'application/json',
  }
  if (withCookie) {
    const c = cookieHeader()
    if (c) headers.cookie = c
  }
  let res
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch (err) {
    throw new BiliError(`${err?.name === 'TimeoutError' ? '请求超时' : '网络不可达'}：${url}`)
  }
  const body = await res.text()
  try {
    return JSON.parse(body)
  } catch {
    throw new BiliError(`接口返回的不是 JSON（HTTP ${res.status}）：${body.slice(0, 140).replace(/\s+/g, ' ')}`)
  }
}

function mapVideo(v) {
  return {
    bvid: v?.bvid ?? '',
    title: v?.title ?? '',
    owner: v?.owner?.name ?? v?.author ?? '',
    view: v?.stat?.view ?? v?.play ?? 0,
    danmaku: v?.stat?.danmaku ?? v?.video_review ?? 0,
    duration: v?.duration ?? 0,
    pubdate: v?.pubdate ?? 0,
    tname: v?.tname ?? '',
    desc: String(v?.desc ?? '').slice(0, 200),
    reason: typeof v?.rcmd_reason === 'object' ? (v.rcmd_reason?.content ?? '') : String(v?.rcmd_reason ?? ''),
  }
}

// 首页推荐流：装了凭证才是「这个账号的推荐流」；匿名时退到排行榜，并如实说明。
export async function recommendFeed(limit = 20) {
  const ps = Math.min(Math.max(Number(limit) || 20, 1), 40)
  if (hasCredential()) {
    const payload = await getJson(
      `https://api.bilibili.com/x/web-interface/index/top/feed/rcmd?ps=${ps}&fresh_type=3&feed_version=V8`,
      { withCookie: true },
    )
    if (payload?.code === 0) {
      const items = payload?.data?.item ?? []
      return { source: 'recommend', authenticated: true, note: '', items: items.slice(0, ps).map(mapVideo) }
    }
    return await rankingFallback(ps, `推荐流接口未返回结果（code=${payload?.code} ${payload?.message ?? ''}）`)
  }
  return await rankingFallback(ps, '没有配置登录凭证（SESSDATA），拿不到这个账号的首页推荐流')
}

async function rankingFallback(ps, note) {
  const payload = await getJson('https://api.bilibili.com/x/web-interface/ranking/v2?rid=0&type=all')
  if (payload?.code !== 0) throw new BiliError(`排行榜也读取失败：code=${payload?.code} ${payload?.message ?? ''}`)
  const list = payload?.data?.list ?? []
  return {
    source: 'ranking',
    authenticated: false,
    note: `${note}；已退到全站排行榜（所有用户看到的候选相同）。`,
    items: list.slice(0, ps).map(mapVideo),
  }
}

export async function weeklyHot(limit = 10) {
  const ps = Math.min(Math.max(Number(limit) || 10, 1), 20)
  const payload = await getJson('https://api.bilibili.com/x/web-interface/popular/series/one?number=1')
  if (payload?.code === 0) {
    const list = payload?.data?.list ?? []
    return { source: 'weekly-series', title: payload?.data?.config?.name ?? '', items: list.slice(0, ps).map(mapVideo) }
  }
  const fb = await getJson('https://api.bilibili.com/x/web-interface/ranking/v2?rid=0&type=all')
  const list = fb?.data?.list ?? []
  return { source: 'ranking', title: '全站排行榜', items: list.slice(0, ps).map(mapVideo) }
}

export async function danmakuList(bvidInput, limit = 100) {
  const detail = await videoDetail(bvidInput)
  const n = Math.min(Math.max(Number(limit) || 100, 1), 500)
  const res = await fetch(`https://api.bilibili.com/x/v1/dm/list.so?oid=${detail.cid}`, {
    headers: { 'user-agent': UA, referer: `https://www.bilibili.com/video/${detail.bvid}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const xml = await res.text()
  const items = []
  for (const m of xml.matchAll(/<d p="([^"]*)">([\s\S]*?)<\/d>/g)) {
    const p = m[1].split(',')
    items.push({ seconds: Number(p[0]) || 0, mode: Number(p[1]) || 1, text: m[2] })
    if (items.length >= n) break
  }
  return { bvid: detail.bvid, title: detail.title, count: items.length, items }
}

// 封面：返回图片地址与尺寸信息。宿主要能把图片交给模型才谈得上"看"；
// AGH 插件面无 attachments/llm 注入时，如实返回 image_attached:false 与原因。
export async function coverInfo(bvidInput) {
  const d = await videoDetail(bvidInput)
  return {
    bvid: d.bvid,
    title: d.title,
    image_url: d.cover,
    image_attached: false,
    image_skip_reason: '宿主未提供把图片交给模型的注入面（attachments/llm），这里只给出图片地址与文字信息；不要据标题猜画面。',
    summary: `封面地址 ${d.cover}（分区 ${d.tname || '未知'}，时长 ${d.durationSeconds} 秒，UP ${d.owner}）`,
  }
}

// 画面帧：用 B站 自带故事板（x/player/videoshot），不解码视频、不依赖 ffmpeg。
// 故事板是一张「拼图」：data.image 是若干张 sheet，每张排成 img_x_len × img_y_len 个
// img_x_size × img_y_size 的小格；data.index 按「时间戳」逐个对应格子，格子按顺序铺满一张 sheet
// 再换下一张。要的是某一格 ⇒ 先算它落在哪张 sheet 的第几行第几列，再算裁剪框
// (x = col*w, y = row*h, w, h)，不是把整张 sheet 当成一帧。
function sheetGeometry(data) {
  const xLen = Math.max(1, Number(data?.img_x_len) || 10)
  const yLen = Math.max(1, Number(data?.img_y_len) || 10)
  const w = Math.max(1, Number(data?.img_x_size) || 480)
  const h = Math.max(1, Number(data?.img_y_size) || 270)
  return { xLen, yLen, w, h, perSheet: xLen * yLen }
}

function normalizeIndexTimestamps(index, duration) {
  const raw = []
  for (const item of Array.isArray(index) ? index : []) {
    const ts = typeof item === 'object' && item !== null ? item.timestamp : item
    const n = Number(ts)
    if (Number.isFinite(n) && n >= 0) raw.push(n)
  }
  if (!raw.length) return []
  // 时间单位实测两种都出现过（秒 / 毫秒）：只在明显超过时长 1.5 倍时才当毫秒。
  const biggest = Math.max(...raw)
  const scale = duration > 0 && biggest > duration * 1.5 ? 1000 : 1
  return raw.map((v) => v / scale)
}

function tileFor(tileIndex, seconds, sheets, geom) {
  const sheet = Math.floor(tileIndex / geom.perSheet)
  const within = tileIndex % geom.perSheet
  const col = within % geom.xLen
  const row = Math.floor(within / geom.xLen)
  const url = sheets[sheet]
  if (!url) return null
  return {
    seconds,
    sheet_index: sheet,
    sheet_url: url,
    col,
    row,
    crop: { x: col * geom.w, y: row * geom.h, w: geom.w, h: geom.h },
  }
}

// index 偶发返回空（源插件实测约 25%）：先用 pvdata 兜底（大端 uint16 秒数数组），
// 两个都空就重试一次；两次都拿不到才算「取不到画面快照」。
async function pvdataEntries(pvdataUrl, duration) {
  const raw = String(pvdataUrl ?? '').trim()
  if (!raw) return []
  const url = raw.startsWith('//') ? `https:${raw}` : raw
  let buf
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': UA, referer: REFERER },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    buf = Buffer.from(await res.arrayBuffer())
  } catch {
    return []
  }
  if (!buf || buf.length === 0 || buf.length % 2 !== 0) return []
  const count = buf.length / 2
  if (count > 20000) return []
  const raw2 = []
  for (let i = 0; i < count; i += 1) raw2.push(buf.readUInt16BE(i * 2))
  const biggest = raw2.length ? Math.max(...raw2) : 0
  const scale = duration > 0 && biggest > duration * 1.5 ? 1000 : 1
  return raw2.map((v) => v / scale)
}

export async function storyboardFrames(bvidInput, num = 3, at = []) {
  const d = await videoDetail(bvidInput)
  const n = Math.min(Math.max(Number(num) || 3, 1), 6)
  const duration = Number(d.durationSeconds) || 0
  const endpoint = `https://api.bilibili.com/x/player/videoshot?bvid=${d.bvid}&cid=${d.cid}&index=1`

  let data = null
  let times = []
  let sheets = []
  let lastNote = ''
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const payload = await getJson(endpoint)
      if (payload?.code === 0 && payload?.data) {
        data = payload.data
        sheets = (Array.isArray(data.image) ? data.image : []).map((u) =>
          String(u).startsWith('//') ? `https:${u}` : String(u),
        )
        times = normalizeIndexTimestamps(data.index, duration)
        if (!times.length) times = await pvdataEntries(data.pvdata, duration)
        if (times.length && sheets.length) break
        lastNote = times.length ? '故事板有格点但没有图片' : '故事板没有格点（index 与 pvdata 都为空）'
      } else {
        lastNote = `code=${payload?.code} ${payload?.message ?? ''}`
      }
    } catch (err) {
      lastNote = err?.message ?? String(err)
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 600))
  }

  if (!data || !times.length || !sheets.length) {
    return {
      bvid: d.bvid,
      title: d.title,
      frames: [],
      image_attached: false,
      note: `取不到画面快照（试了 2 次）：${lastNote || '未知原因'}。这不是「视频没有画面」，可以换一条或稍后再试。`,
    }
  }

  const geom = sheetGeometry(data)
  const picked = []
  const wantAt = (Array.isArray(at) ? at : []).map(Number).filter((v) => Number.isFinite(v) && v >= 0).slice(0, n)
  if (wantAt.length) {
    for (const target of wantAt) {
      let best = 0
      for (let i = 1; i < times.length; i += 1) {
        if (Math.abs(times[i] - target) < Math.abs(times[best] - target)) best = i
      }
      if (!picked.includes(best)) picked.push(best)
    }
  } else {
    const step = times.length > n ? Math.floor(times.length / n) : 1
    for (let i = 0; i < times.length && picked.length < n; i += step) picked.push(i)
  }
  const frames = picked
    .map((tileIndex) => tileFor(tileIndex, Math.round(times[tileIndex]), sheets, geom))
    .filter(Boolean)
  return {
    bvid: d.bvid,
    title: d.title,
    durationSeconds: duration,
    grid: { x_len: geom.xLen, y_len: geom.yLen, tile_w: geom.w, tile_h: geom.h, sheets: sheets.length, tiles: times.length },
    timestamp_source: normalizeIndexTimestamps(data.index, duration).length ? 'index' : 'pvdata',
    frames,
    image_attached: false,
    image_skip_reason:
      'AGH 插件面没有把图片交给模型的注入面，这里给的是「哪张 sheet 的哪一格 + 裁剪框」；按 crop 裁出 480×270 才是这一帧。',
  }
}

export async function postComment({ bvid, message, replyTo = 0 }) {
  const cookie = cookieHeader()
  const csrf = csrfToken()
  if (!cookie || !csrf) {
    throw new BiliError(
      '没有登录凭证：发评论需要 BILI_SESSDATA 与 BILI_JCT（或整条 BILI_SCROLL_COOKIE）。插件不代管账号，也不替你登录。',
    )
  }
  const text = String(message ?? '').trim()
  if (!text) throw new BiliError('评论内容不能为空')
  const of = (value) => String(value ?? '').replace(/[\r\n\u0000]/g, ' ').slice(0, 1000)
  const detail = await videoDetail(bvid)
  const form = new URLSearchParams({
    type: '1',
    oid: String(detail.aid),
    message: text.slice(0, 1000),
    plat: '1',
    csrf: csrf,
  })
  if (Number(replyTo) > 0) {
    form.set('root', String(Number(replyTo)))
    form.set('parent', String(Number(replyTo)))
  }
  const res = await fetch('https://api.bilibili.com/x/v2/reply/add', {
    method: 'POST',
    headers: {
      'user-agent': UA,
      referer: `https://www.bilibili.com/video/${detail.bvid}`,
      cookie,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const payload = JSON.parse(await res.text())
  if (payload?.code !== 0) throw new BiliError(`评论没有发出去：code=${payload?.code} ${payload?.message ?? of(text)}`)
  return { bvid: detail.bvid, title: detail.title, rpid: payload?.data?.rpid ?? 0, message: text }
}

export async function dmSessions(limit = 10) {
  const cookie = cookieHeader()
  if (!cookie) throw new BiliError('私信需要登录凭证（BILI_SESSDATA）；插件不代管账号。')
  const payload = await getJson(
    `https://api.vc.bilibili.com/session_svr/v1/session_svr/get_sessions?session_type=1&group_id=0&count=${Math.min(
      Math.max(Number(limit) || 10, 1),
      20,
    )}`,
    { withCookie: true },
  )
  if (payload?.code !== 0) throw new BiliError(`私信列表读取失败：code=${payload?.code} ${payload?.message ?? ''}`)
  const list = payload?.data?.session_list ?? []
  return list.map((s) => ({
    talkerId: s.talker_id,
    unread: s.unread_count ?? 0,
    at: s.session_ts,
    preview: String(s?.last_msg?.content ?? '').slice(0, 120),
  }))
}

export async function dmSend({ uid, content }) {
  const cookie = cookieHeader()
  const csrf = csrfToken()
  if (!cookie || !csrf) throw new BiliError('私信需要登录凭证（BILI_SESSDATA + BILI_JCT）；插件不代管账号。')
  const receiver = Number(uid)
  if (!Number.isInteger(receiver) || receiver <= 0) throw new BiliError('uid 需要是数字（B站 UID）')
  const form = new URLSearchParams([
    ['msg[sender_uid]', '0'],
    ['msg[receiver_id]', String(receiver)],
    ['msg[receiver_type]', '1'],
    ['msg[msg_type]', '1'],
    ['msg[msg_status]', '0'],
    ['msg[content]', JSON.stringify({ content: String(content ?? '').slice(0, 500) })],
    ['msg[dev_id]', '0'],
    ['csrf', csrf],
  ])
  const res = await fetch('https://api.vc.bilibili.com/web_im/v1/web_im/send_msg', {
    method: 'POST',
    headers: { 'user-agent': UA, referer: REFERER, cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const payload = JSON.parse(await res.text())
  if (payload?.code !== 0) throw new BiliError(`私信没有发出去：code=${payload?.code} ${payload?.message ?? ''}`)
  return { uid: receiver, msgKey: payload?.data?.msg_key ?? 0 }
}

export { normalizeBvid }

// B站公开接口的只读访问层。所有请求都带浏览器 UA 与 Referer，并自带超时，
// 失败时抛可读错误（由工具层转成 { content, isError }），不让插件崩溃。

import { cookieHeader } from './credential.mjs'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'
const REFERER = 'https://www.bilibili.com/'
const DEFAULT_TIMEOUT_MS = 8000

export class BiliError extends Error {}

async function requestJson(url, { timeoutMs = DEFAULT_TIMEOUT_MS, withCookie = false } = {}) {
  let res
  const headers = { 'user-agent': UA, referer: REFERER, accept: 'application/json' }
  // 字幕列表（x/player/v2）带凭证才有 AI 字幕下发——和源插件一样，凭证来自环境变量。
  if (withCookie) {
    const cookie = cookieHeader()
    if (cookie) headers.cookie = cookie
  }
  try {
    res = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    const name = err?.name === 'TimeoutError' ? '请求超时' : '网络不可达'
    throw new BiliError(`${name}：${url}（${err?.message ?? err}）`)
  }
  const body = await res.text()
  let payload
  try {
    payload = JSON.parse(body)
  } catch {
    throw new BiliError(`接口返回的不是 JSON（HTTP ${res.status}）：${body.slice(0, 160).replace(/\s+/g, ' ')}`)
  }
  return { status: res.status, payload }
}

export function normalizeBvid(input) {
  const raw = String(input ?? '').trim()
  const match = /(BV[0-9A-Za-z]{8,})/.exec(raw)
  if (!match) throw new BiliError(`需要 BV 号（例如 BV1d8pU6xEZX），收到：「${raw.slice(0, 60)}」`)
  return match[1]
}

export async function videoDetail(bvidInput) {
  const bvid = normalizeBvid(bvidInput)
  const { payload } = await requestJson(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`)
  if (payload?.code !== 0 || !payload?.data) {
    const feng = payload?.code === -412 ? '（B站 风控拦截：别连续重试，隔一会儿再试；同一工具失败两次就按「跳过」记一笔）' : ''
    throw new BiliError(`视频信息读取失败：code=${payload?.code} ${payload?.message ?? ''}${feng}`)
  }
  const d = payload.data
  return {
    bvid,
    aid: d.aid,
    cid: d.cid,
    title: d.title,
    owner: d.owner?.name ?? '',
    ownerMid: d.owner?.mid ?? 0,
    durationSeconds: d.duration ?? 0,
    pubdate: d.pubdate ?? 0,
    view: d.stat?.view ?? 0,
    like: d.stat?.like ?? 0,
    reply: d.stat?.reply ?? 0,
    danmaku: d.stat?.danmaku ?? 0,
    tname: d.tname || d.tname_v2 || '',
    desc: String(d.desc ?? '').slice(0, 600),
    cover: d.pic ?? '',
  }
}

export async function videoComments(bvidInput, limit = 10) {
  const detail = await videoDetail(bvidInput)
  const ps = Math.min(Math.max(Number(limit) || 10, 1), 20)
  const { payload } = await requestJson(
    `https://api.bilibili.com/x/v2/reply?type=1&oid=${detail.aid}&sort=1&ps=${ps}&pn=1`,
  )
  if (payload?.code !== 0) throw new BiliError(`评论读取失败：code=${payload?.code} ${payload?.message ?? ''}`)
  const replies = Array.isArray(payload?.data?.replies) ? payload.data.replies : []
  return {
    bvid: detail.bvid,
    title: detail.title,
    total: payload?.data?.page?.count ?? replies.length,
    comments: replies.map((r) => ({
      user: r?.member?.uname ?? '',
      like: r?.like ?? 0,
      text: String(r?.content?.message ?? '').slice(0, 300),
      replies: r?.rcount ?? 0,
    })),
  }
}

export async function videoSubtitles(bvidInput) {
  const detail = await videoDetail(bvidInput)
  const { payload } = await requestJson(
    `https://api.bilibili.com/x/player/v2?bvid=${detail.bvid}&cid=${detail.cid}`,
    { withCookie: true },
  )
  if (payload?.code !== 0) {
    return { bvid: detail.bvid, title: detail.title, lines: [], note: `字幕接口不可用：code=${payload?.code} ${payload?.message ?? ''}` }
  }
  const list = Array.isArray(payload?.data?.subtitle?.subtitles) ? payload.data.subtitle.subtitles : []
  if (!list.length) {
    return {
      bvid: detail.bvid,
      title: detail.title,
      lines: [],
      note: '这条视频没有下发字幕（可能是纯音乐/纯录屏，或字幕需登录凭证）。演示类（教程/游戏/手工/舞蹈/美食/开箱）先用 bili_frames 看画面再决定，不要无条件跳过。',
    }
  }
  // 字幕轨优先级：AI 中文 → 简中 → 中文（源插件的口径），其余才按接口顺序取第一条。
  const PRIORITY = ['ai-zh', 'zh-CN', 'zh-Hans', 'zh', 'ai-zh-Hans']
  let picked = null
  for (const lan of PRIORITY) {
    picked = list.find((t) => String(t?.lan ?? '') === lan)
    if (picked) break
  }
  if (!picked) picked = list.find((t) => /^zh/i.test(String(t?.lan ?? ''))) ?? list[0]
  // 字幕地址常是协议相对写法（//aisubtitle.hdslb.com/...），源插件显式补 https:，
  // 这里照做；只有真正没有地址时才算缺失。
  let url = String(picked?.subtitle_url ?? '').trim()
  if (url.startsWith('//')) url = `https:${url}`
  if (!/^https?:\/\//.test(url)) {
    return { bvid: detail.bvid, title: detail.title, lines: [], note: `字幕轨没有下发地址（轨 ${picked?.lan ?? 'unknown'}）。` }
  }
  const body = await requestJson(url)
  const items = body?.payload?.body
  const lines = Array.isArray(items) ? items.map((i) => String(i?.content ?? '').trim()).filter(Boolean) : []
  const tracks = list.map((t) => String(t?.lan ?? '')).filter(Boolean)
  return {
    bvid: detail.bvid,
    title: detail.title,
    language: picked?.lan ?? '',
    tracks,
    lines,
    note: lines.length
      ? ''
      : '字幕轨存在但没有正文（常见于仅署名或空轨）⇒ 先在会话里判断是不是演示类；是就用 bili_frames 看画面，看过还说不清才算读不到内容。',
  }
}

export async function popularFeed(limit = 10) {
  const ps = Math.min(Math.max(Number(limit) || 10, 1), 20)
  const { payload } = await requestJson(`https://api.bilibili.com/x/web-interface/popular?ps=${ps}&pn=1`)
  if (payload?.code !== 0) throw new BiliError(`热门榜读取失败：code=${payload?.code} ${payload?.message ?? ''}`)
  const list = Array.isArray(payload?.data?.list) ? payload.data.list : []
  return list.map((v) => ({
    bvid: v.bvid,
    title: v.title,
    owner: v.owner?.name ?? '',
    view: v.stat?.view ?? 0,
    pubdate: v.pubdate ?? 0,
    tname: v.tname ?? '',
    desc: String(v.desc ?? '').slice(0, 200),
  }))
}

// 站内搜索接口现在要求 wbi 签名，匿名请求会被挡成 HTML。这里先按公开接口试一次，
// 被挡就退回热门池里按关键词过滤，并明确说明结果来自热门池而不是搜索结果。
export async function searchVideos(keyword, limit = 10) {
  const kw = String(keyword ?? '').trim()
  if (!kw) throw new BiliError('需要关键词（例如「手冲咖啡」）。')
  const ps = Math.min(Math.max(Number(limit) || 10, 1), 20)
  const url = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(kw)}&page=1`
  let searchNote = ''
  try {
    const { payload } = await requestJson(url)
    if (payload?.code === 0 && Array.isArray(payload?.data?.result)) {
      return {
        keyword: kw,
        source: 'search',
        note: '',
        items: payload.data.result.slice(0, ps).map((v) => ({
          bvid: v.bvid,
          title: String(v.title ?? '').replace(/<[^>]+>/g, ''),
          owner: v.author ?? '',
          view: v.play ?? 0,
          pubdate: v.pubdate ?? 0,
          desc: String(v.description ?? '').slice(0, 200),
        })),
      }
    }
    searchNote = `站内搜索未返回结果（code=${payload?.code} ${payload?.message ?? ''}）`
  } catch (err) {
    searchNote = `站内搜索接口不可用（${err?.message ?? err}）`
  }
  const pool = []
  for (const pn of [1, 2]) {
    try {
      const { payload } = await requestJson(`https://api.bilibili.com/x/web-interface/popular?ps=20&pn=${pn}`)
      const list = payload?.data?.list
      if (Array.isArray(list)) pool.push(...list)
    } catch {
      break
    }
  }
  const needles = kw.toLowerCase().split(/[\s,，、]+/).filter(Boolean)
  const hits = pool
    .filter((v) => {
      const hay = `${v.title ?? ''} ${v.desc ?? ''} ${v.tname ?? ''} ${v.owner?.name ?? ''}`.toLowerCase()
      return needles.every((n) => hay.includes(n))
    })
    .slice(0, ps)
    .map((v) => ({
      bvid: v.bvid,
      title: v.title,
      owner: v.owner?.name ?? '',
      view: v.stat?.view ?? 0,
      pubdate: v.pubdate ?? 0,
      desc: String(v.desc ?? '').slice(0, 200),
    }))
  return {
    keyword: kw,
    source: 'popular-filter',
    note: `${searchNote}。结果来自热门池中标题/简介命中的条目（不是站内搜索结果），共 ${hits.length} 条；热词以外可能为空。`,
    items: hits,
  }
}

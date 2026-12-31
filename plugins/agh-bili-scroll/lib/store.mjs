// 本地数据：判重台账（JSONL）、月度归档（digest/<月>.md）、日报（out/<日期>.md）、转写任务。
// 数据目录**显式**给：$BILI_SCROLL_HOME → $AGH_PLUGIN_DATA_DIR/bili-scroll → <当前工作目录>/bili-scroll-data。
// 不从宿主家目录推导路径：插件只碰自己这份目录。
import fs from 'node:fs'
import path from 'node:path'

export function dataDir() {
  const explicit = process.env.BILI_SCROLL_HOME?.trim()
  if (explicit) return path.resolve(explicit)
  const pluginData = process.env.AGH_PLUGIN_DATA_DIR?.trim()
  if (pluginData) return path.join(path.resolve(pluginData), 'bili-scroll')
  return path.resolve(process.cwd(), 'bili-scroll-data')
}

export const seenPath = () => path.join(dataDir(), 'seen.jsonl')
export const reportPath = (day) => path.join(dataDir(), 'out', `${day}.md`)
export const digestPath = (month) => path.join(dataDir(), 'digest', `${month}.md`)
export const jobsDir = () => path.join(dataDir(), 'jobs')

export function todayKey(now = new Date()) {
  const tz = process.env.BILI_SCROLL_TZ || 'Asia/Shanghai'
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
  } catch {
    return now.toISOString().slice(0, 10)
  }
}

export const monthKey = (day = todayKey()) => String(day).slice(0, 7)

export function readSeen({ limit = 40, bvid = '' } = {}) {
  const file = seenPath()
  if (!fs.existsSync(file)) return { path: file, exists: false, rows: [] }
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim())
  const want = String(bvid ?? '').trim()
  const rows = []
  for (const line of lines) {
    try {
      const row = JSON.parse(line)
      if (want && row.bvid !== want) continue
      rows.push(row)
    } catch {
      // 坏行跳过，不让一条脏数据挡住整张表
    }
  }
  const n = Math.min(Math.max(Number(limit) || 40, 1), 200)
  return { path: file, exists: true, total: rows.length, rows: rows.slice(-n).reverse() }
}

export function appendSeen({ bvid, title, verdict, note = '' }) {
  const clean = String(bvid ?? '').trim()
  if (!clean) throw new Error('bvid 不能为空')
  const target = seenPath()
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const row = {
    at: new Date().toISOString(),
    day: todayKey(),
    bvid: clean,
    title: String(title ?? '').slice(0, 200),
    verdict: String(verdict ?? 'picked').slice(0, 40),
    note: String(note ?? '').slice(0, 300),
  }
  fs.appendFileSync(target, `${JSON.stringify(row)}\n`, 'utf8')
  return { path: target, row }
}

export function writeReport({ day, content, mode = 'append' }) {
  const key = /^\d{4}-\d{2}-\d{2}$/.test(String(day ?? '')) ? day : todayKey()
  const body = String(content ?? '')
  if (!body.trim()) throw new Error('content 不能为空：先在会话里把这一天的条目写好')
  const target = reportPath(key)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  if (mode === 'replace') {
    fs.writeFileSync(target, body.endsWith('\n') ? body : `${body}\n`, 'utf8')
    return { path: target, mode: 'replace', bytes: fs.statSync(target).size }
  }
  if (!fs.existsSync(target)) fs.writeFileSync(target, `# ${key} 刷B站日报\n\n`, 'utf8')
  fs.appendFileSync(target, body.endsWith('\n') ? body : `${body}\n`, 'utf8')
  return { path: target, mode: 'append', bytes: fs.statSync(target).size }
}

export function appendDigest({ month, content }) {
  const key = /^\d{4}-\d{2}$/.test(String(month ?? '')) ? month : monthKey()
  const body = String(content ?? '')
  if (!body.trim()) throw new Error('content 不能为空：写一段这个月值得回看的东西')
  const target = digestPath(key)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  if (!fs.existsSync(target)) fs.writeFileSync(target, `# ${key} 归档\n\n`, 'utf8')
  fs.appendFileSync(target, body.endsWith('\n') ? body : `${body}\n`, 'utf8')
  return { path: target, bytes: fs.statSync(target).size }
}

export function jobPath(jobId) {
  return path.join(jobsDir(), `${String(jobId).replace(/[^A-Za-z0-9_-]/g, '')}.json`)
}

export function readJob(jobId) {
  const file = jobPath(jobId)
  if (!fs.existsSync(file)) return null
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

export function writeJob(job) {
  fs.mkdirSync(jobsDir(), { recursive: true })
  fs.writeFileSync(jobPath(job.id), JSON.stringify(job, null, 2), 'utf8')
  return job
}

// 本地转写（没字幕的视频）：把慢活丢到后台进程，结果落盘，跨轮可继续。
// 转写器不是插件自带的依赖：未配置 BILI_SCROLL_ASR_CMD 时如实报"未安装"，不假装转写过。
// 命令模板按 argv 拆开、不经 shell 执行；{audio} {out} {bvid} 只做整参数替换，
// bvid 先经 normalizeBvid 收紧成 BV 号，绝不带路径分隔符或 shell 元字符进来。
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { normalizeBvid } from './bili.mjs'
import { jobsDir, readJob, writeJob } from './store.mjs'

export function asrConfigured() {
  return Boolean(process.env.BILI_SCROLL_ASR_CMD?.trim())
}

// 只接受规范化后的 BV 号：它要拼进文件名，所以先收紧。
export function transcriptPath(bvidInput) {
  const bvid = normalizeBvid(bvidInput)
  return path.join(jobsDir(), `${bvid}.txt`)
}

export function readTranscript(bvidInput) {
  const file = transcriptPath(bvidInput)
  if (!fs.existsSync(file)) return ''
  return fs.readFileSync(file, 'utf8')
}

export function listJobs() {
  const dir = jobsDir()
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJob(f.replace(/\.json$/, '')))
    .filter(Boolean)
}

function argvFor(bvid, out) {
  const template = process.env.BILI_SCROLL_ASR_CMD?.trim()
  if (!template) {
    throw new Error(
      '本地转写没有配置：需要 BILI_SCROLL_ASR_CMD（命令 + 参数模板，支持 {audio} {out} {bvid}），插件不自带模型也不下载。没配置时没字幕的视频按「跳过」处理。',
    )
  }
  return template
    .split(/\s+/)
    .filter(Boolean)
    .map((token) =>
      token
        .replaceAll('{out}', out)
        .replaceAll('{bvid}', bvid)
        .replaceAll('{audio}', path.join(jobsDir(), `${bvid}.m4a`)),
    )
}

// 一轮最多排一条：已经有排队/运行中的任务就直接返回它。
export function startTranscribe(bvidInput) {
  const bvid = normalizeBvid(bvidInput)
  const existing = listJobs().find((j) => j.bvid === bvid && (j.state === 'queued' || j.state === 'running'))
  if (existing) return { job: existing, reused: true }
  const cached = readTranscript(bvid)
  if (cached.trim()) {
    const job = writeJob({
      id: `done-${bvid}`,
      bvid,
      state: 'done',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      bytes: Buffer.byteLength(cached, 'utf8'),
    })
    return { job, reused: true }
  }
  fs.mkdirSync(jobsDir(), { recursive: true })
  const out = transcriptPath(bvid)
  const argv = argvFor(bvid, out)
  const [cmd, ...cmdArgs] = argv
  if (!cmd) throw new Error('BILI_SCROLL_ASR_CMD 为空：转写不可用。')
  const child = spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore' })
  child.unref()
  const job = writeJob({
    id: `${bvid}-${crypto.randomBytes(3).toString('hex')}`,
    bvid,
    state: 'running',
    pid: child.pid ?? 0,
    out,
    startedAt: new Date().toISOString(),
  })
  return { job, reused: false }
}

export function jobStatus(jobId) {
  const job = readJob(jobId)
  if (!job) throw new Error(`没有这个转写任务：${jobId}`)
  if (job.state === 'running') {
    const bytes = job.out && fs.existsSync(job.out) ? fs.statSync(job.out).size : 0
    if (bytes > 0) job.bytes = bytes
    const alive = job.pid ? isAlive(job.pid) : false
    if (!alive) {
      job.state = job.bytes > 0 ? 'done' : 'failed'
      job.finishedAt = new Date().toISOString()
      writeJob(job)
    }
  }
  const preview = job.out && fs.existsSync(job.out) ? fs.readFileSync(job.out, 'utf8').slice(0, 1200) : ''
  return { job, preview }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

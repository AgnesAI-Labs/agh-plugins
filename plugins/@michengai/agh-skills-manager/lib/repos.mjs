import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { readSkill, slugRe } from './roots.mjs'
import { backupsBase } from './state.mjs'

// GitHub skill repositories: subscribe, batch install, update check with diff review, star counts,
// local backup and rollback. Upstream drove these through host routes; the durable behaviour lives
// here so it works from ordinary tools without any host UI surface.

const API = 'https://api.github.com'

export function parseRepo(input) {
  const raw = String(input || '').trim()
  const match = /^(?:https?:\/\/github\.com\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:[#/].*)?$/.exec(raw)
  if (!match) throw new Error(`not a GitHub repository: ${input}`)
  return { owner: match[1], repo: match[2], fullName: `${match[1]}/${match[2]}`, url: `https://github.com/${match[1]}/${match[2]}` }
}

async function api(url, { method = 'GET', body, timeoutMs = 20000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const headers = { accept: 'application/vnd.github+json', 'user-agent': 'agh-skills-manager' }
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
    if (token) headers.authorization = `Bearer ${token}`
    const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: controller.signal })
    if (!res.ok) throw new Error(`GitHub API HTTP ${res.status} for ${url}`)
    return res.json()
  } finally {
    clearTimeout(timer)
  }
}

export async function repoInfo(input) {
  const repo = parseRepo(input)
  const info = await api(`${API}/repos/${repo.owner}/${repo.repo}`)
  return { ...repo, stars: Number(info.stargazers_count || 0), description: info.description || '', defaultBranch: info.default_branch || 'main', commit: null, pushedAt: info.pushed_at || null }
}

export async function repoTree(input, ref) {
  const repo = typeof input === 'string' ? parseRepo(input) : input
  const branch = ref || repo.defaultBranch || 'main'
  const info = await api(`${API}/repos/${repo.owner}/${repo.repo}`)
  const sha = (info.default_branch === branch ? info.default_branch : branch)
  const tree = await api(`${API}/repos/${repo.owner}/${repo.repo}/git/trees/${encodeURIComponent(sha)}?recursive=1`)
  const skills = []
  for (const node of tree.tree || []) {
    const match = /^((?:[^/]+\/)*)?([^/]+)\/SKILL\.md$/.exec(node.path)
    if (!match) continue
    const dir = node.path.slice(0, -'/SKILL.md'.length)
    if (dir.split('/').length > 3) continue
    skills.push({ dir, path: node.path, sha: node.sha })
  }
  const commit = await api(`${API}/repos/${repo.owner}/${repo.repo}/commits/${encodeURIComponent(branch)}`)
  return { ...repo, branch, commit: commit.sha, stars: Number(info.stargazers_count || 0), description: info.description || '', skills: skills.sort((a, b) => a.dir.localeCompare(b.dir)) }
}

function readTar(buffer) {
  const entries = []
  let offset = 0
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const size = parseInt(header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim() || '0', 8)
    const type = header.subarray(156, 157).toString('utf8') || '0'
    const dataStart = offset + 512
    if (type === '0' || type === '') entries.push({ name, data: buffer.subarray(dataStart, dataStart + size) })
    offset = dataStart + Math.ceil(size / 512) * 512
  }
  return entries
}

async function downloadArchive(repo, branch) {
  const url = `https://codeload.github.com/${repo.owner}/${repo.repo}/tar.gz/refs/heads/${encodeURIComponent(branch)}`
  const res = await fetch(url, { headers: { 'user-agent': 'agh-skills-manager' } })
  if (!res.ok) throw new Error(`archive download failed: HTTP ${res.status} for ${url}`)
  const buffer = Buffer.from(await res.arrayBuffer())
  return readTar(gunzipSync(buffer))
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

export async function installFromRepo({ input, dirs, rootPath, deltaMode = false }) {
  const repo = await repoInfo(input)
  const tree = await repoTree(repo)
  const wanted = dirs && dirs.length ? tree.skills.filter((skill) => dirs.includes(skill.dir)) : tree.skills
  if (!wanted.length) throw new Error(`repository ${repo.fullName} has no matching skill folders`)
  for (const skill of wanted) if (!slugRe(skill.dir.split('/').pop())) throw new Error(`unsafe skill folder: ${skill.dir}`)
  const entries = await downloadArchive(repo, tree.branch)
  const prefix = `${repo.repo}-${tree.branch}/`
  const installed = []
  for (const skill of wanted) {
    const targetName = skill.dir.split('/').pop()
    const target = join(rootPath, targetName)
    if (deltaMode && existsSync(target)) continue
    if (existsSync(target)) throw new Error(`skill already exists: ${target}`)
    mkdirSync(target, { recursive: true })
    const files = entries.filter((entry) => entry.name.startsWith(`${prefix}${skill.dir}/`))
    if (!files.length) throw new Error(`archive missing ${skill.dir}`)
    for (const file of files) {
      const rel = file.name.slice(`${prefix}${skill.dir}/`.length)
      if (!rel || rel.includes('..')) continue
      const dest = join(target, rel)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, file.data)
    }
    const read = readSkill(target)
    installed.push({ name: read ? read.name : targetName, dir: targetName, path: target, files: files.length })
  }
  return { repo: repo.fullName, branch: tree.branch, commit: tree.commit, stars: tree.stars, installed }
}

export async function checkUpdates(record) {
  if (!record || !record.repo) throw new Error('install record has no repository')
  const repo = await repoInfo(record.repo)
  const tree = await repoTree(repo, record.branch || repo.defaultBranch)
  const commit = record.branch ? tree.commit : repo.defaultBranch
  const changed = tree.commit !== record.commit
  let files = []
  if (changed && record.commit) {
    try {
      const compare = await api(`${API}/repos/${repo.owner}/${repo.repo}/compare/${record.commit}...${tree.commit}`)
      files = (compare.files || []).slice(0, 200).map((file) => ({ path: file.filename, status: file.status, additions: file.additions, deletions: file.deletions }))
    } catch {
      files = []
    }
  }
  return { repo: repo.fullName, installedCommit: record.commit || null, remoteCommit: tree.commit, updateAvailable: changed, changedFiles: files, stars: tree.stars }
}

export function backupSkill(path, label) {
  const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${label}`
  const target = join(backupsBase(), id)
  mkdirSync(dirname(target), { recursive: true })
  cpSync(path, target, { recursive: true })
  return { id, path: target, restoredFrom: path }
}

export function rollbackSkill(backupPath, targetPath) {
  if (!existsSync(backupPath)) throw new Error(`backup not found: ${backupPath}`)
  rmSync(targetPath, { recursive: true, force: true })
  cpSync(backupPath, targetPath, { recursive: true })
  return { restored: true, from: backupPath, to: targetPath }
}

export function hashTree(path) {
  const hash = createHash('sha256')
  const walk = (dir) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && statSync(full).isFile()) hash.update(full.slice(path.length)).update(readFileSync(full))
    }
  }
  walk(path)
  return `sha256:${hash.digest('hex')}`
}

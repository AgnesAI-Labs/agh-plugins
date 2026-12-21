// 确定性门禁内核：指纹扫描与传输体积测量。
//
// 两个函数都是纯函数式的只读操作：给定一棵目录树，返回可 JSON 序列化的报告。
// 它们不访问网络、不写文件、不调用模型。

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { gzipSync } from 'node:zlib'

/** 指纹模式：源站框架泄漏的固定特征，大小写不敏感。 */
export const FINGERPRINT_PATTERNS = [
  'shopify',
  'myshopify',
  'template--[\\w-]+__',
  'data-shopify',
  'original\\.css',
  'shopify-section',
]

const TEXT_EXTS = new Set(['.html', '.htm', '.css', '.js', '.jsx', '.ts', '.tsx', '.json', '.mjs', '.cjs'])

const TEXT_EXT_TO_TYPE = {
  '.html': 'html',
  '.htm': 'html',
  '.css': 'css',
  '.js': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.jsx': 'js',
  '.ts': 'js',
  '.tsx': 'js',
  '.json': 'json',
  '.svg': 'svg',
}

export const DEFAULT_BUDGET_KB = 120

function walk(dirpath) {
  const out = []
  const stack = [dirpath]
  while (stack.length > 0) {
    const current = stack.pop()
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      let isDirectory = entry.isDirectory()
      let isFile = entry.isFile()
      if (entry.isSymbolicLink()) {
        try {
          const stat = statSync(full)
          isFile = stat.isFile()
          isDirectory = false
        } catch {
          continue
        }
      }
      if (isDirectory) stack.push(full)
      else if (isFile) out.push(full)
    }
  }
  return out
}

/**
 * 扫描树中的源站指纹。
 * @returns {{ok: boolean, total: number, by_pattern: Record<string, number>, files: string[], dir: string, exists: boolean}}
 */
export function scanFingerprints(dirpath, { root = process.cwd() } = {}) {
  const absDir = path.resolve(root, dirpath)
  const exists = existsSync(absDir)
  const byPattern = {}
  const offending = new Set()

  if (exists) {
    const compiled = FINGERPRINT_PATTERNS.map((pattern) => new RegExp(pattern, 'gi'))
    for (const file of walk(absDir)) {
      if (!TEXT_EXTS.has(path.extname(file).toLowerCase())) continue
      let text
      try {
        text = readFileSync(file, 'utf8')
      } catch {
        continue
      }
      let hits = 0
      FINGERPRINT_PATTERNS.forEach((pattern, index) => {
        const matches = text.match(compiled[index])
        if (matches && matches.length > 0) {
          byPattern[pattern] = (byPattern[pattern] || 0) + matches.length
          hits += matches.length
        }
      })
      if (hits > 0) offending.add(file)
    }
  }

  const total = Object.values(byPattern).reduce((sum, count) => sum + count, 0)
  return {
    ok: total === 0,
    total,
    by_pattern: byPattern,
    files: [...offending].sort(),
    dir: absDir,
    exists,
    ...(exists ? {} : { warning: `扫描目录不存在：${absDir}（无匹配即视为无泄漏，但仍然没有可验收的 dist 目录）` }),
  }
}

function round3(value) {
  return Math.round(value * 1000) / 1000
}

/**
 * 测量目录的传输体积：文本按 gzip 估算，二进制按原始大小。
 * @returns {object} 与上游一致：ok / total_kb / budget_kb / by_type / code_kb / asset_kb ...
 */
export function measureWeight(dirpath, { budgetKb = DEFAULT_BUDGET_KB, assetBudgetKb = null, root = process.cwd() } = {}) {
  const absDir = path.resolve(root, dirpath)
  const exists = existsSync(absDir)
  const byTypeBytes = { html: 0, css: 0, js: 0 }

  if (exists) {
    for (const file of walk(absDir)) {
      const ext = path.extname(file).toLowerCase()
      const bucket = TEXT_EXT_TO_TYPE[ext]
      let size = 0
      try {
        if (bucket !== undefined) {
          size = gzipSync(readFileSync(file), { level: 9 }).length
        } else {
          size = statSync(file).size
        }
      } catch {
        size = 0
      }
      const key = bucket === undefined ? 'assets' : bucket
      byTypeBytes[key] = (byTypeBytes[key] || 0) + size
    }
  }

  const totalBytes = Object.values(byTypeBytes).reduce((sum, bytes) => sum + bytes, 0)
  const assetBytes = byTypeBytes.assets || 0
  const codeKb = (totalBytes - assetBytes) / 1024
  const assetKb = assetBytes / 1024
  const budgetKbOk = Number.isFinite(budgetKb) && budgetKb !== null
  const codeOk = budgetKbOk ? codeKb <= budgetKb : false
  const assetOk = assetBudgetKb === null || assetBudgetKb === undefined ? true : assetKb <= assetBudgetKb

  const byTypeKb = {}
  for (const [key, bytes] of Object.entries(byTypeBytes)) byTypeKb[key] = round3(bytes / 1024)

  return {
    ok: codeOk && assetOk,
    total_kb: round3(totalBytes / 1024),
    budget_kb: budgetKbOk ? budgetKb : null,
    by_type: byTypeKb,
    code_kb: round3(codeKb),
    asset_kb: round3(assetKb),
    code_budget_kb: budgetKbOk ? budgetKb : null,
    asset_budget_kb: assetBudgetKb ?? null,
    code_ok: codeOk,
    asset_ok: assetOk,
    dir: absDir,
    exists,
    ...(exists ? {} : { warning: `测量目录不存在：${absDir}（0 KB 不代表已构建，请先跑 build）` }),
  }
}

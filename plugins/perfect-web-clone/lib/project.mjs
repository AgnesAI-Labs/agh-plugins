// 拼装与构建：把区块计划变成可构建的 Vite + React 外壳，并跑真实的 npm build。
//
// 拼装只写“共享文件”（App.jsx / index.css / 运行账本）与模板骨架，绝不发明
// 区块组件：缺哪个组件就在报告里点名。构建在复刻项目目录里跑，输出尾部原样
// 回传，错误分类由代理自己判断——这里只给事实。

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { sourceDir } from './capture.mjs'

const MAX_OUTPUT = 200_000
const BUILD_TIMEOUT_MS = 600_000
const INSTALL_TIMEOUT_MS = 600_000

function copyMissing(fromDir, toDir) {
  const written = []
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const source = path.join(current, entry.name)
      const target = path.join(toDir, path.relative(fromDir, source))
      if (entry.isDirectory()) {
        mkdirSync(target, { recursive: true })
        walk(source)
        continue
      }
      if (!entry.isFile()) continue
      if (existsSync(target)) continue
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, readFileSync(source))
      written.push(target)
    }
  }
  if (!existsSync(fromDir)) return written
  walk(fromDir)
  return written
}

function run(command, args, { cwd, timeoutMs }) {
  return new Promise((resolve) => {
    const env = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue
      if (/(TOKEN|API_KEY|SECRET|CREDENTIAL|PASSWORD)/i.test(key)) continue
      env[key] = value
    }
    let child
    try {
      child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ spawnError: error instanceof Error ? error.message : String(error), stdout: '', stderr: '', code: null })
      return
    }
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const append = (buffer, chunk) => (buffer.length >= MAX_OUTPUT ? buffer : buffer + chunk.slice(0, MAX_OUTPUT - buffer.length))
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout = append(stdout, chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr = append(stderr, chunk)
    })
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {
        // 进程可能已经退出。
      }
    }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ spawnError: error instanceof Error ? error.message : String(error), stdout, stderr, code: null, timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    })
  })
}

function readPlan(root, sourceId) {
  const planPath = path.join(sourceDir(root, sourceId), 'plan.json')
  if (!existsSync(planPath)) return null
  return JSON.parse(readFileSync(planPath, 'utf8'))
}

function renderApp(plan) {
  if (!plan || plan.sections.length === 0) {
    return [
      '// App.jsx — 由 pwc_assemble 生成，不要手改。',
      'export default function App() {',
      '  return (',
      '    <main className="min-h-screen flex items-center justify-center text-gray-500">',
      '      <p>No sections to assemble yet.</p>',
      '    </main>',
      '  );',
      '}',
      '',
    ].join('\n')
  }
  const imports = plan.sections
    .map((section) => `import ${section.component_name} from "./components/sections/${section.name}/${section.component_name}.jsx";`)
    .join('\n')
  const renders = plan.sections.map((section) => `        <${section.component_name} />`).join('\n')
  return [
    '// App.jsx — 由 pwc_assemble 生成，不要手改；区块组件由代理各自编写。',
    `// page_title: ${plan.page_title || ''}`,
    `// source_url: ${plan.source_url || ''}`,
    `// sections: ${plan.section_count}`,
    '',
    imports,
    '',
    'export default function App() {',
    '  return (',
    '    <>',
    renders,
    '    </>',
    '  );',
    '}',
    '',
  ].join('\n')
}

const INDEX_CSS = ['@tailwind base;', '@tailwind components;', '@tailwind utilities;', ''].join('\n')

export function assembleProject(sourceId, { root, templateDir }) {
  const plan = readPlan(root, sourceId)
  if (!plan) {
    return { ok: false, error: `source_id ${sourceId} 还没有区块计划（先跑 pwc_plan）` }
  }
  const projectDir = path.join(root, 'clone')
  mkdirSync(projectDir, { recursive: true })
  const copied = copyMissing(templateDir, projectDir)

  const written = []
  const appPath = path.join(projectDir, 'src', 'App.jsx')
  mkdirSync(path.dirname(appPath), { recursive: true })
  writeFileSync(appPath, renderApp(plan))
  written.push('src/App.jsx')
  const cssPath = path.join(projectDir, 'src', 'index.css')
  writeFileSync(cssPath, INDEX_CSS)
  written.push('src/index.css')

  const expected = []
  const missing = []
  for (const section of plan.sections) {
    const componentPath = path.join(projectDir, section.component_path)
    const exists = existsSync(componentPath)
    expected.push({
      name: section.name,
      namespace: section.namespace,
      component_path: section.component_path,
      exists,
    })
    if (!exists) missing.push(section.component_path)
  }

  const ledgerDir = path.join(projectDir, '.pwc')
  mkdirSync(ledgerDir, { recursive: true })
  const ledgerPath = path.join(ledgerDir, 'run.json')
  const ledgerExists = existsSync(ledgerPath)
  if (!ledgerExists) {
    const ledger = {
      schema: 1,
      source_id: sourceId,
      source_url: plan.source_url || '',
      page_title: plan.page_title || '',
      section_count: plan.section_count,
      sections: plan.sections.map((section) => ({ name: section.name, component_path: section.component_path })),
      created_at: new Date().toISOString(),
      stages: ['assembled'],
    }
    writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`)
    written.push('.pwc/run.json')
  }

  const notes = []
  if (missing.length > 0) {
    notes.push(`${missing.length} 个区块组件还没写：${missing.join(', ')}。App.jsx 会 import 它们，构建必然失败，直到代理逐个写出。`)
  }
  if (plan.sections.length === 0) {
    notes.push('区块计划为空：只拼出了占位 App，请检查抓取到的页面结构。')
  }

  return {
    ok: missing.length === 0 && plan.sections.length > 0,
    source_id: sourceId,
    section_count: plan.section_count,
    project_dir: projectDir,
    written_files: written,
    template_files: copied.map((file) => path.relative(projectDir, file)),
    expected_section_files: expected,
    missing_section_files: missing,
    page_title: plan.page_title || '',
    source_url: plan.source_url || '',
    run_ledger: path.relative(projectDir, ledgerPath),
    run_ledger_created: !ledgerExists,
    notes,
  }
}

export async function buildProject({ root }) {
  const projectDir = path.join(root, 'clone')
  if (!existsSync(path.join(projectDir, 'package.json'))) {
    return { ok: false, success: false, error: `复刻项目还没拼装：${projectDir} 缺少 package.json（先跑 pwc_assemble）` }
  }
  const started = Date.now()
  let install = null
  if (!existsSync(path.join(projectDir, 'node_modules'))) {
    const installRes = await run('npm', ['install', '--no-audit', '--no-fund'], { cwd: projectDir, timeoutMs: INSTALL_TIMEOUT_MS })
    install = {
      exit_code: installRes.code,
      timed_out: Boolean(installRes.timedOut),
      stdout_tail: (installRes.stdout || '').slice(-2_000),
      stderr_tail: (installRes.stderr || '').slice(-2_000),
      ...(installRes.spawnError ? { error: installRes.spawnError } : {}),
    }
    if (installRes.spawnError || installRes.code !== 0) {
      return {
        ok: false,
        success: false,
        project_dir: projectDir,
        install,
        duration_ms: Date.now() - started,
        error: 'npm install 失败，构建未开始。',
      }
    }
  }

  const buildRes = await run('npm', ['run', 'build'], { cwd: projectDir, timeoutMs: BUILD_TIMEOUT_MS })
  const distDir = path.join(projectDir, 'dist')
  const distExists = existsSync(distDir) && statSync(distDir).isDirectory()
  const success = buildRes.code === 0 && distExists
  return {
    ok: success,
    success,
    exit_code: buildRes.code,
    timed_out: Boolean(buildRes.timedOut),
    dist_dir: distExists ? distDir : null,
    project_dir: projectDir,
    duration_ms: Date.now() - started,
    ...(install ? { install } : {}),
    ...(buildRes.spawnError ? { error: buildRes.spawnError } : {}),
    stdout_tail: (buildRes.stdout || '').slice(-2_000),
    stderr_tail: (buildRes.stderr || '').slice(-2_000),
  }
}

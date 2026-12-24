// AGH 社区插件：像素级网页复刻（perfect-web-clone 3.0.0 的 AGH 转换）。
//
// 上游把确定性内核放在 Python 包里、插件只 spawn `pwc` 子进程。AGH 工具调用
// 跑在宿主进程内，依赖外部解释器会让工具在没有该内核的机器上整体不可用，
// 因此这里把内核直接内置成 JS：
//   - gates.mjs    指纹扫描、gzip 体积测量（纯读目录）
//   - capture.mjs  HTTP 抓取、区块计划、单区块证据（写 .pwc/sources）
//   - project.mjs  拼装 Vite+React 外壳、真实 npm build
//   - score.mjs    PNG 解码 + SSIM 视觉比对
// 八个工具与上游一致地输出 JSON，失败返回可读文本而不是抛错；工具不调用模型。

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { scanFingerprints, measureWeight, DEFAULT_BUDGET_KB } from './lib/gates.mjs'
import { extractPage, planSource, sectionData } from './lib/capture.mjs'
import { assembleProject, buildProject } from './lib/project.mjs'
import { scoreImages } from './lib/score.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const here = path.dirname(fileURLToPath(import.meta.url))
const SKILL_FILE = path.join(here, 'SKILL.md')
const CONTRACT_FILE = path.join(here, 'references', 'harness-contract.md')
const TEMPLATE_DIR = path.join(here, 'templates', 'base-project')

const SKILL_NAME = 'perfect-web-clone'
const SKILL_DESCRIPTION =
  '把线上网页复刻成可测量的 Vite + React 项目：抓取证据、规划整页区块、逐区块写真实组件、构建、按指纹/体积/视觉门禁度量并定点修复，最后以 ready_for_user_review 或 failed_with_residuals 交付。当用户要求 clone / copy / reproduce / replicate / 复刻某个 URL 或网页时使用。'

let pluginConfig = {}

function collectConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return
  for (const [key, value] of Object.entries(config)) {
    if (!/^(AGH_PWC_|PWC_)[A-Z0-9_]+$/.test(key)) continue
    if (value === null || value === undefined || typeof value === 'object') continue
    pluginConfig[key] = String(value)
  }
}

function setting(name) {
  const fromConfig = pluginConfig[name]
  if (typeof fromConfig === 'string' && fromConfig.trim() !== '') return fromConfig.trim()
  const fromEnv = process.env[name]
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return ''
}

/** 复刻工作区：所有证据与项目文件都落在这里，默认当前工作目录。 */
function workspaceDir() {
  const configured = setting('AGH_PWC_WORKSPACE') || setting('PWC_WORKSPACE')
  if (configured === '') return process.cwd()
  if (configured.startsWith('~/') && process.env.HOME) return path.join(process.env.HOME, configured.slice(2))
  return path.resolve(process.cwd(), configured)
}

function str(description) {
  return { [Kind]: 'String', type: 'string', description }
}

function num(description) {
  return { [Kind]: 'Number', type: 'number', description }
}

function opt(type, extra = {}) {
  return { [Kind]: type, [Optional]: 'Optional', type, ...extra }
}

function objectSchema(properties, required = []) {
  return {
    [Kind]: 'Object',
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length === 0 ? {} : { required }),
  }
}

function textOutput(value) {
  return { content: [{ type: 'text', text: value }] }
}

function failure(value) {
  return { content: [{ type: 'text', text: value }], isError: true }
}

function requiredString(args, key, toolName) {
  const value = args[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`[${toolName}] 缺少必填参数 ${key}（非空字符串）`)
  }
  return value.trim()
}

const READ_ONLY_META = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
}

/** 抓取会访问外网并写出证据目录。 */
const CAPTURE_META = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: true,
}

/** 拼装与构建写项目文件、跑 npm。 */
const BUILD_META = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: false,
}

const TOOLS = [
  {
    name: 'pwc_extract',
    description:
      'Capture a live URL into immutable local evidence and return a stable source_id. Deterministic HTTP fetch only — no model call, no browser install. The report states its ceiling (no computed styles or screenshots) so the agent knows what still has to be measured.',
    parameters: objectSchema({ url: str('https URL of the page to clone, for example https://example.com') }, ['url']),
    meta: CAPTURE_META,
    async run(args, toolName) {
      return extractPage(requiredString(args, 'url', toolName), { root: workspaceDir() })
    },
  },
  {
    name: 'pwc_plan',
    description:
      'Deterministic section plan for a captured source_id: ordered sections with namespace, component path, byte bounds, element counts and a task_description per section. Empty plans are reported as failures instead of invented sections.',
    parameters: objectSchema({ source_id: str('source_id returned by pwc_extract') }, ['source_id']),
    meta: READ_ONLY_META,
    async run(args, toolName) {
      return planSource(requiredString(args, 'source_id', toolName), { root: workspaceDir() })
    },
  },
  {
    name: 'pwc_section',
    description:
      'Full captured evidence for one planned section: raw HTML slice, text, headings, images and links. Read it before authoring that section component.',
    parameters: objectSchema(
      {
        source_id: str('source_id returned by pwc_extract'),
        name: str('section name from the plan (its namespace, for example hero)'),
      },
      ['source_id', 'name'],
    ),
    meta: READ_ONLY_META,
    async run(args, toolName) {
      return sectionData(requiredString(args, 'source_id', toolName), requiredString(args, 'name', toolName), {
        root: workspaceDir(),
      })
    },
  },
  {
    name: 'pwc_assemble',
    description:
      'Write the shared Vite + React shell (App.jsx, index.css, .pwc/run.json) from the plan and copy the base template. Never invents section components; missing section files are listed, not filled in.',
    parameters: objectSchema({ source_id: str('source_id returned by pwc_extract') }, ['source_id']),
    meta: BUILD_META,
    async run(args, toolName) {
      return assembleProject(requiredString(args, 'source_id', toolName), {
        root: workspaceDir(),
        templateDir: TEMPLATE_DIR,
      })
    },
  },
  {
    name: 'pwc_build',
    description:
      'Run npm install (only when node_modules is absent) then npm run build for the assembled clone, and report exit code, dist_dir and output tails. Requires a prior pwc_assemble in the same workspace.',
    parameters: objectSchema({}),
    meta: BUILD_META,
    async run() {
      return buildProject({ root: workspaceDir() })
    },
  },
  {
    name: 'pwc_fingerprints',
    description:
      'Scan a built tree for source-framework fingerprints (Shopify class names, original.css, template-- refs). Any hit is a hard gate failure for the clone.',
    parameters: objectSchema({ dirpath: str('directory to scan, usually the clone dist/ directory') }, ['dirpath']),
    meta: READ_ONLY_META,
    async run(args, toolName) {
      return scanFingerprints(requiredString(args, 'dirpath', toolName), { root: workspaceDir() })
    },
  },
  {
    name: 'pwc_weight',
    description:
      'Measure gzipped HTML/CSS/JS/JSON/SVG transfer weight of a dist tree against a KB budget, splitting code from binary assets. Default budget is 120 KB.',
    parameters: objectSchema(
      {
        dirpath: str('clone dist/ directory'),
        budget_kb: num('gzip code budget in KB, default 120'),
        asset_budget_kb: opt('Number', { description: 'optional raw binary asset budget in KB; omitted means assets never fail the gate' }),
      },
      ['dirpath'],
    ),
    meta: READ_ONLY_META,
    async run(args, toolName) {
      const budget = args.budget_kb
      const assetBudget = args.asset_budget_kb
      return measureWeight(requiredString(args, 'dirpath', toolName), {
        root: workspaceDir(),
        budgetKb: typeof budget === 'number' && Number.isFinite(budget) && budget > 0 ? budget : DEFAULT_BUDGET_KB,
        assetBudgetKb: typeof assetBudget === 'number' && Number.isFinite(assetBudget) && assetBudget > 0 ? assetBudget : null,
      })
    },
  },
  {
    name: 'pwc_score',
    description:
      'SSIM-score a clone screenshot PNG against the captured reference, optionally per section with a bounds JSON. Returns the ratio and per-section scores; one aggregate number is never the acceptance decision.',
    parameters: objectSchema(
      {
        ref: str('reference PNG path captured from the source page'),
        cand: str('clone screenshot PNG path'),
        sections: opt('String', { description: 'optional path to a per-section bounds JSON (list of {name, ref_bounds, cand_bounds})' }),
      },
      ['ref', 'cand'],
    ),
    meta: READ_ONLY_META,
    async run(args, toolName) {
      const sections = typeof args.sections === 'string' ? args.sections.trim() : ''
      return scoreImages(requiredString(args, 'ref', toolName), requiredString(args, 'cand', toolName), {
        sectionsPath: sections === '' ? null : sections,
      })
    },
  },
]

function render(payload) {
  const body = JSON.stringify(payload, null, 2)
  if (payload && typeof payload === 'object' && (payload.ok === true || payload.success === true)) {
    return textOutput(body)
  }
  return failure(body)
}

async function executeTool(tool, rawArgs) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {}
  try {
    const payload = await tool.run(args, tool.name)
    return render(payload)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return failure(JSON.stringify({ ok: false, tool: tool.name, error: message }, null, 2))
  }
}

function skillBody() {
  const body = readFileSync(SKILL_FILE, 'utf8')
  const contract = readFileSync(CONTRACT_FILE, 'utf8')
  return `${body.trimEnd()}\n\n---\n\n${contract.trim()}\n`
}

export const main = {
  name: 'perfect-web-clone',
  inject: ['tools', 'skills'],
  apply,
}

export default main

async function apply(ctx, config) {
  try {
    collectConfig(config)
  } catch {
    // 配置不可读时回退到 process.env。
  }

  const disposers = []
  try {
    for (const tool of TOOLS) {
      disposers.push(
        ctx.tools.register({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          meta: { ...tool.meta },
          async execute(args) {
            return executeTool(tool, args)
          },
        }),
      )
    }
    disposers.push(
      ctx.skills.register({
        name: SKILL_NAME,
        description: SKILL_DESCRIPTION,
        body: skillBody(),
      }),
    )
  } catch (error) {
    for (const dispose of disposers.reverse()) {
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        // 清理失败不掩盖原始错误。
      }
    }
    throw error
  }
}

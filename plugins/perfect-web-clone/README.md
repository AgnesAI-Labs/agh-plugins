# Perfect Web Clone（AGH 插件）

把线上网页复刻成可测量的 Vite + React 项目：抓取证据 → 规划整页区块 →
逐区块写真实组件 → 构建 → 按门禁度量 → 定点修复。

本插件是上游 `perfect-web-clone@3.0.0` 的 AGH 转换。上游把确定性内核放在
Python 包里，插件只 `spawn` `pwc` 子进程；这要求每台机器先
`pip install` + `playwright install`，否则所有工具一起失效。这里把同一套
确定性逻辑直接内置成 JS 模块，工具调用不再依赖外部解释器、浏览器驱动或
网络安装步骤。

## 工具

| 工具 | 作用 |
| --- | --- |
| `pwc_extract` | HTTP 抓取目标 URL，把原始 HTML 与元数据写到 `.pwc/sources/<source_id>/`，返回稳定的 `source_id` 与本次抓取的 ceiling。 |
| `pwc_plan` | 依据标签结构与标题层级做确定性区块切分，写 `plan.json`，返回有序区块（namespace、组件路径、边界、元素计数、任务说明）。 |
| `pwc_section` | 返回单个计划区块的原始 HTML 切片、文本、标题、图片与链接。 |
| `pwc_assemble` | 写共享外壳（`src/App.jsx`、`src/index.css`、`.pwc/run.json`）并复制 Vite + React + Tailwind 基础模板到 `clone/`；绝不发明区块组件。 |
| `pwc_build` | 必要时先 `npm install`，再跑 `npm run build`，返回退出码、`dist_dir` 与输出尾部。 |
| `pwc_fingerprints` | 扫描目录里的源站框架指纹（类名、`original.css`、`template--` 引用），任何命中即硬门禁失败。 |
| `pwc_weight` | 文本按 gzip 估算、二进制按原始大小，分别对照代码预算与可选资产预算。默认代码预算 120 KB。 |
| `pwc_score` | 纯 JS 解码 PNG 并计算 SSIM，支持按区块边界给出 `per_section` 与 `worst_section`。 |

所有工具输出 JSON；失败时返回 `isError` 和可读原因，不抛未捕获异常。
工具本身不调用模型，也不读取任何凭据。

## 安装与使用

```sh
agh plugins install perfect-web-clone
```

装好后直接对代理说：

```text
复刻 https://example.com
```

插件会随包注册 `perfect-web-clone` 技能，技能规定捕获、计划、逐区块编写、
构建、门禁顺序、残差表格式与交付状态（`ready_for_user_review` /
`failed_with_residuals`）。

工作区默认为当前工作目录，可用 `AGH_PWC_WORKSPACE` / `PWC_WORKSPACE`
指定；证据与项目落在：

```text
.pwc/sources/<source_id>/page.html
.pwc/sources/<source_id>/meta.json
.pwc/sources/<source_id>/plan.json
clone/                      # pwc_assemble 生成的 Vite + React 项目
```

## 与上游的差异

- **去掉了外部内核依赖**：`extract / plan / section / assemble / build /
  fingerprints / weight / score` 的行为由本包内的确定性模块实现，不需要
  Python、Playwright 或 `pip install`。
- **抓取是无头 HTTP**：只保存响应 HTML 与元数据，不采集计算样式和截图。
  `pwc_extract` 会在 `ceiling` 里明说这一点；视觉比对需要另行提供截图。
- **构建在用户工作区**：上游把子进程 cwd 固定在包目录，构建容易跑错目录；
  这里统一在 `<workspace>/clone/` 里执行。
- **体积门禁区分代码与资产**：与上游一致，代码走 gzip 预算，二进制资产只在
  显式给出 `asset_budget_kb` 时才参与判定。
- **新增 `pwc_section` 的文本与链接摘要**：便于代理在不读完整个 DOM 的情况下
  拿到该区块的真实文案与目标地址。

## 限制

- 动态渲染页面（WebGL、canvas、滚动编排）只有静态标记可复刻，运行时光效
  无法保证；技能要求在开工前说明这个上限。
- `pwc_score` 只支持 8-bit、非隔行的 PNG；其他格式返回可读错误。
- 视觉门禁需要截图输入，插件不内置浏览器截图能力。

## 许可

MIT。见 `LICENSE`。

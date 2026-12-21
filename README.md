# Oil UI（AGH 插件）

把 [oil-ui](https://github.com/oil-oil/oil-ui) 的界面设计流程接进 AGH：在同屏对比页里摆开多个真正不同的方向，挑定后直接在当前工作目录写代码、截真图、点交互、查多端。

本插件是 `上游 Oil UI 插件` 的 AGH 社区插件移植版，保留五个原生工具与内置公开 Skill：

| 工具 | 作用 |
| --- | --- |
| `oil_ui_skill_status` | 内置 Skill 版本、更新状态、生图来源与 oiloil 余额 |
| `oil_ui_explorer` | 把候选 HTML 打包成独立单文件 `style-explorer.html` |
| `oil_ui_shoot` | 本机 Chrome 截图：视口、整页、元素、状态与交互步骤 |
| `oil_ui_media` | 公有领域素材检索与下载，记录 `SOURCES.md` |
| `oil_ui_image` | 本机 image-gen 或 oiloil 生图 |

内置 Skill：`oil-ui`、`oil-ux`、`oil-motion-effect`（均为 MIT，来自公开 oil-ui 仓库）。

## 安装与要求

- Node.js 22.19+；AGH 插件清单要求 `agh >=0.1.0 <0.2.0`。
- 截图需要本机 Chrome、Chromium 或 Edge；也可用 `CHROME_PATH` 指向浏览器可执行文件。
- `oil_ui_image` 优先使用本机 image-gen 脚本（`OIL_UI_IMAGE_GEN_SCRIPT` 或 `<AGH_HOME>/skills/image-gen/scripts/image_gen.py`），否则使用 oiloil 生图（需 `oil` 登录，或 `OIL_TOKEN`）。
- 截图与生图都在当前工作目录读写；输出路径不允许逃逸工作区。

## 与上游的差异

以下能力依赖 宿主内部面，AGH 社区插件 API 不可表达，移植时改为可读提示或文本替代：

- 宿主 System Prompt 段落注入、`/oil-ui-status`、`/oil-ui-explore`、`/oil-ui-review` 斜杠命令、子代理评审手册注入与 Pro Skill Provider。内置 Skill 文本仍完整保留，工具说明承担同样的路由职责。
- `oil_ui_status` 读取宿主实际胜出的 Skill 定义（`ctx.skills.get`）、比对原文并用公开 versions API 检查更新；不伪造 ready 或版本。
- `oil_ui_shoot` 复用内置 `skills/oil-ui/scripts/shoot.mjs`，完整支持 `shot` / `compare` / `evidence` 模式与 `before`、`after`、`compare`、`stitch`、`crop`、`record`、`frames`、`motion`、`sheet`、`mask`、`mark`、`steps` 等参数。
- `oil_ui_media` 复用内置 `skills/oil-ui/scripts/curate-media.mjs`，保留博物馆/开放图库/科学版画/NASA 视频/3D-PBR 材质全部来源、`maps`、`resolution`、`videoSize` 与联系表 PNG。
- `oil_ui_explorer` 支持 `manifest.json`、候选目录、多个 HTML、回环 URL 候选与 `serve` 配置，并通过本地 HTTP 预览服务返回 `pageUrl`。
- 对比页内嵌本地 CSS、脚本与图片（单资源上限 4 MiB、总预算 24 MiB）；超大资源保留原始相对路径。

## 失败处理

缺少 Chrome、未登录 oiloil、余额不足、参考图过大、图片格式不支持等情况都返回可读的修复提示，不抛出未捕获异常，也不中断当前任务。

## 许可

MIT。内置 Skill 文本与资源来自公开 `oil-ui` 仓库（MIT）。

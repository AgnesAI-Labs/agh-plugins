# Next AI Draw.io 绘图工作流

本技能说明如何通过 `drawio` 这个 MCP 连接画 draw.io 图：连接启用后工具来自服务端
`tools/list`（形如 `mcp__drawio__start_session`），本技能不复制任何工具，只给用法约定。
没有连上服务端时，先用 `drawio_connection_status` 看启动命令、node/npx 与端口情况，
不要把没发生的绘图说成已完成。

## 1. 每个对话先开一次 session

- 先调 `start_session`。它返回**绘图指南**（XML 格式、布局、走线、样式、编辑规则）和
  **预览 URL**，并在有图形界面时替你打开浏览器标签页。
- 一个对话只开一次。后续请求沿用同一个 session；换 session 会再开一个标签页、
  重发整份指南，还会让你下一次编辑被判为过期。
- 预览链接要交给用户：无图形界面（SSH、容器、`BROWSER=none`）时服务不会开标签页，
  `start_session` 仍返回带 `?mcp=` 的 URL，你把它原样贴给用户。
- 指南已经不在上下文里时，用 `get_drawing_guide` 取回；只要某一节时传 `topic`
  （`tables`、`layers`、`groups`，或 `sequence`、`swimlane`、`usecase` 这类图型名，
  **画该图型前先取该图型的指南**）。

## 2. 图标必须查名字

用到 AWS、Azure、GCP、Kubernetes、Cisco 等图标形状前，先 `get_shape_library`
（如 `aws4`、`kubernetes`、`flowchart`），用它返回的**精确名字**，不要凭记忆猜。

## 3. 画新图：create_new_diagram

- `create_new_diagram` 会**整份替换**文档（旧状态进 History；要加页用 `add_page`，
  要改单元格用 `edit_diagram`）。
- 最简单最稳的写法：只给一页的 `mxCell` 元素，服务补 `<mxfile>`、`<mxGraphModel>`、
  `<root>` 与根单元格 `0`、`1`：

  ```xml
  <mxCell id="2" value="Shape" style="rounded=1;" x="40" y="40" w="120" h="60"/>
  ```

- 也可以给带 `<root>` 的裸 `<mxGraphModel>`，或一页以上的完整 `<mxfile>`
  （每页 `<root>` 以 `<mxCell id="0"/><mxCell id="1" parent="0"/>` 开头）。
- 规则：单元格是兄弟节点（不嵌套）、id 在页内唯一且从 `2` 起、`parent` 只给容器里的形状、
  不要 XML 注释、形状留在 x 0–800 / y 0–600 内；多处复用的样式先用
  `<mxStyle name="..." value="..."/>` 定义再按名引用。
- `html=1` 与 `whiteSpace=wrap` 自动加，不用手写。
- `type` 指定图型（sequence / swimlane / usecase 等）时，服务会按图型排版并给线绕开形状。
- 复杂图最后一次调用带 `screenshot: true`，自己看一眼渲染结果再补漏。

## 4. 改图：edit_diagram（全有或全无）

- 操作数组 `operations` 里每项是 `add` / `update` / `delete`；`add` 与 `update` 给
  `cell_id` 与完整的 `new_xml`，`delete` 只给 `cell_id`（容器会连同子节点与连线一起删）。
- 任一项失败则**一项都不生效**，并逐条列出失败原因。
- 过期检查：服务记得你最后看过的状态，只有用户在浏览器里手改过才拒绝。被拒绝时
  调用不改变任何东西，并把该页当前 XML 一起返回——按它重建操作重试即可。
  只有确实不知道当前内容（不是本对话画的图、或记不准）时才先 `get_diagram`。
- 多页可用 `page_id` / `page_name` / `page_index` 选页，都不给时改**第一页**；
  先 `list_pages` 看清楚有哪些页。
- 字符串里的 `"` 要转义成 `\"`。

## 5. 读回与选中的形状

- `get_diagram` 返回当前 XML（含用户在浏览器里的手改）。用户说「这两个」「选中的」
  时，用 `get_selection` 拿到他在预览里选中的形状，不要猜。
- `screenshot_diagram` 返回一张 PNG 让你自检，需要预览标签页开着。

## 6. 导出与保存

- `export_diagram`：`.drawio`（XML）、`.png`、`.svg`、`.drawio.svg`（内嵌图、可被
  `load_diagram` 再打开）。格式按扩展名判断，也可显式传 `format`。
- **给绝对路径**：相对路径按服务进程的工作目录解析，通常不是用户的项目目录。
- 不传页选择器时：`.drawio` 写整份多页文档，`.png`/`.svg` 导出浏览器当前页。
  `.svg`/`.drawio.svg` 带页选择器会临时切页截图再切回（用户看到一次闪）。
- 图片有 20 px 边距与白底；`transparent: true` 去底（SVG 也会保留浅色，避免深色阅读器看不清）。
- 写不了 `.pdf`、`.jpg`、`.vsdx` 这类格式：直接说明只能给 `.drawio`/`.png`/`.svg`。
- 已有文件用 `load_diagram` 打开（`.drawio`、`.drawio.svg`）。

## 7. 版本、撤销与再打开

- 每次改动自动进 History，预览页画布旁最多 20 个版本卡片。
- 用户说「撤销 / 撤回 / 回到上一步」时用 `restore_version`（`steps_back` 默认 1，
  连撤就 2、3……；撤销本身也能再撤销）。
- 保存目录默认 `~/.next-ai-drawio`（`DRAWIO_DATA_DIR` 可改，`off` 关闭保存）：
  每个会话一个 `<session-id>.drawio`。跨对话继续用 `list_saved_diagrams` 找到它，
  再用 `start_session` 的 `session_id` 接着画。

## 8. 页（标签）

`list_pages`、`add_page`、`rename_page`、`delete_page`：多页图按页 id / 名称 / 序号操作，
新建的页要回到 `edit_diagram` 并带上该页选择器才画得进去。

## 9. 排障

- **提示没有活动 session**：先 `start_session`；重启后再用原 session id `start_session`
  就能接着那张图。
- **预览不刷新**：打开 `start_session` 返回的 URL（`?mcp=` 那段负责连接）。
- **截图或 PNG/SVG 导出超时**：预览标签页在后台会被浏览器降频，把标签页切到前台再试。
- **端口**：起始 6002，被占用就顺延到 6020；容器里要映射端口才能从外部看预览。
- **预览内嵌不了**：页面默认拒绝被别的站点内嵌，用普通浏览器打开；本机页面内嵌需要
  `DRAWIO_ALLOW_EMBED=true`。
- **自定义绘图规则**：`~/.next-ai-drawio/instructions.md` 前 5000 字符会附在指南里，
  改完不用重启。

## 10. 如实报告

画完就说画完，导出就说清实际写出的路径与格式；服务返回错误（端口占用、截图超时、
没有 History 版本）时把错误原文与下一步给用户，不要编造一张没生成的图。

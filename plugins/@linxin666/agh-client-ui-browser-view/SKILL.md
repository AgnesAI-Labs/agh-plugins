---
name: browser-view
description: 用 browser_* 工具在真实 Chromium 里验证页面——先快照拿 ref，再点击/输入/等待/读控制台与网络，最后截图留证据。
---

# 浏览器验证技能

这套工具直接驱动一个 Chromium（CDP）。先确认连接，再按“快照 → 定位 → 动作 → 复查”的顺序走，不要凭猜测点坐标。

## 开局

1. `browser_status`：看配置的端点是否可达。不可达时读 `connectError`，用 `browser_navigate` 触发自动启动（若 `launch` 已打开），或先手动启动带 `--remote-debugging-port` 的浏览器。
2. `browser_tabs`：列出标签页（隔离模式首次调用返回空列表，不会为了列表明启动浏览器）。省略 `tabId` 时用当前会话已挂上的那一页。
3. `browser_navigate(url)`：打开目标页，等 `states` 变成 interactive/complete。

## ref 的生命周期

`browser_snapshot` 返回的 `ref` 是**一次观察内的 depth-first 序号**，指向页面上那个具体元素：

- 只在产生它的那次快照里有效。页面重渲染、SPA 换页后，旧 ref 会明确报“已失效”，不会误点到别的节点。
- 因此每次动作后如果需要继续点，重新 `browser_snapshot`（或 `browser_find` 省 token）。
- `browser_find(query)` 只返回匹配节点，适合“找一个按钮”。

## 动作

| 工具 | 用法 |
| --- | --- |
| `browser_click` | 传 `ref` 最稳；已知元素可用 `selector`，拿不到 DOM 才用 `x`/`y` |
| `browser_hover` | 触发悬停菜单、tooltip |
| `browser_type` | 先聚焦再插入文本；`submit: true` 补回车 |
| `browser_press` | Enter / Tab / Escape / 方向键 / 单字符 |
| `browser_scroll` | 默认向下 600px，也可按元素滚动 |
| `browser_wait` | 等文本、选择器、URL 或选择器状态；多个条件要**同时成立**，超时会明确报等待条件 |
| `browser_evaluate` | 有界表达式，返回值 JSON 化；大结果截断并标记 `truncated` |

`browser_evaluate`、`browser_console`、`browser_network`、`browser_network_request` 是四把诊断工具：
`exposeDebugTools` 默认打开（全部十七个工具），关掉后只留十二个核心浏览与截图工具。

点击、悬停、滚动都会先滚动到可见，再派发真实输入事件；动作返回 `{ url, title, revision }` 作为复查起点。

## 证据

- `browser_screenshot` 把 PNG/JPEG 作为图片块随结果回到对话（`clip` 必须在视口内），不再写临时副本；只有超长快照 / 表达式结果会溢出到私有临时文件并返回 `overflowPath`。
- `clip` 用 CSS 像素，坐标与 `browser_snapshot` 的 `box` 同源；`scale` 默认 2，便于放大细节。
- 控制台：`browser_console`（最近 200 条环形缓冲，含异常与来源位置）。
- 网络：`browser_network` 看列表，`browser_network_request(index|requestId)` 取响应头、请求头与有限长度的响应体。

## 边界

- 隔离模式（默认）从不探测、也不附着 9222 上已有的浏览器：它自己启动一个一次性 profile、OS 分配端口的无头 Chromium，退出时连 profile 一起删除。可执行文件会先在 `AGH_BROWSER_VIEW_CHROME` / `CHROME_PATH`、固定安装位置、`PATH` 和 Playwright / Puppeteer / AGH 自带浏览器缓存里找；容器里系统沙箱不可用时用 `--no-sandbox` 重试一次，`browser_status` 会给出 `sandboxDisabled`。
- 端点不可达就是错误，不会静默降级到另一个浏览器。
- `browser_close` 只关本插件打开的页（给 `tabId` 关那一页，不给就关全部自有页，返回 `closed` 列表）；别人的页面一律不碰。
- `idleCloseDays`（默认 3 天）会让插件在每次巡检时关掉自己打开、且超过该天数没被工具碰过的页；附着模式不回收。
- 溢出文本落在本机临时目录（0700/0600），随插件卸载删除，不上传。

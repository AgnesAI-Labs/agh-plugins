# Browser View（AGH 插件）

把上游 Web GUI 插件的“实时浏览器视图”落到 AGH 的插件面上：agent 直接驱动一个 Chromium
（Chrome DevTools Protocol）做页面验证，而不是靠截图猜。

上游包（`0.4.43`，BSD-3-Clause）由两半组成：宿主半侧持有 CDP 连接、标签注册、WebSocket 推流和
十六个 agent 工具；浏览器半侧把 screencast 帧画进右侧栏标签页。AGH 宿主没有同源的内置 web 路由
面和前端插槽，所以这个包里**只有能在 AGH 面上跑通的那一半**：

- **tools** —— 十七个 `browser_*` 工具：`browser_status`、`browser_tabs`、`browser_navigate`、
  `browser_snapshot`、`browser_find`、`browser_click`、`browser_hover`、`browser_type`、
  `browser_press`、`browser_scroll`、`browser_wait`、`browser_evaluate`、`browser_screenshot`、
  `browser_console`、`browser_network`、`browser_network_request`、`browser_close`；
  其中 `browser_evaluate`、`browser_console`、`browser_network`、`browser_network_request`
  是四把诊断工具，可用 `exposeDebugTools` 关掉，只留十二个核心浏览与截图工具；
- **skills** —— 捆绑 `browser-view` 技能，讲清 ref 的生命周期、动作可点性与取证口径。

**明确不发布的部分**：右侧栏实时画面（依赖上游宿主的 web 路由、WebSocket 推流与前端插槽）、
标签页 chip、设置卡片和动作叠加动画。AGH 没有等价面，这里不做假实现；同样的信息用快照、
控制台、网络和截图图片块读回来。

## 两种模式

默认是**隔离模式**：插件自己启动一个无头 Chromium，用 `--remote-debugging-port=0` 让系统分配端口、系统临时目录里的随机 profile；启动前**不**探测也不附着任何已有浏览器，所以 9222 上就算有一个已登录的 Chrome 也不会被接管。插件卸载
或进程退出时杀掉进程、删掉 profile。

可执行文件的查找顺序：`AGH_BROWSER_VIEW_CHROME` / `CHROME_PATH` / `AGH_CHROMIUM_PATH` 显式指定 →
`/usr/bin/chrome` 一类固定位置 → `PATH` → 本机浏览器缓存（Playwright、Puppeteer、AGH 自带浏览器的
`chrome-linux64/chrome`）。已经装过 AGH 内置浏览器或 Playwright 的机器不需要再装一个 Chrome。
容器里 Chromium 的系统沙箱不可用时（AppArmor 禁了非特权 user namespace，进程在暴露 DevTools 前就退出），
插件会用 `--no-sandbox` 重试一次，并在 `browser_status` 里把 `sandboxDisabled` 标成 `true`；
仍然是一次性 profile，与宿主自己的浏览器、用户数据目录无关。

要看你自己浏览器里已登录的页面，才打开**附着模式**（`realBrowserEnabled: true`，或设
`AGH_BROWSER_VIEW_REAL_BROWSER=1`）。先在那边把远程调试打开，并显式给一个非默认数据目录：

```bat
"C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="C:\chrome-cdp-profile"
```

```sh
google-chrome --remote-debugging-port=9222 --user-data-dir=/tmp/chrome-cdp-profile
```

端点用 `AGH_BROWSER_VIEW_CDP` 覆盖（默认 `http://127.0.0.1:9222`），**只对附着模式生效**。两种模式都**只接受
loopback**：端点主机、以及 `/json/version` 返回的 `webSocketDebuggerUrl`，都必须是
`127.0.0.1` / `localhost` / `::1`，带凭据或异常路径的 socket 一律拒绝。端点不可达就是错误，
不会静默换成另一个浏览器。

Chrome 136 起，默认数据目录忽略 `--remote-debugging-port`，所以附着模式必须显式给一个
非默认 `--user-data-dir`。

## 工具约定

- 参数是 TypeBox 形状（带 `TypeBox.Kind`），返回 `{ content: [{ type: 'text' }] }`；失败附
  `isError: true` 并给出可读原因。
- `browser_snapshot` 的 `ref` 只对这次观察有效：页面变化后旧 ref 明确报失效，不会误点别的节点。
  传 `since_revision` 且仍是当前修订时返回增量（`added` / `changed` / `removedRefs` / `unchanged`）。
  `max_nodes` 上限 4000；`truncated` 只表示命中上限，过滤导致的收窄不算截断。
- 点击、悬停、输入、滚动前会等目标**可见、可用、未被遮挡**（`timeout_ms` 默认 5000），
  超时按具体原因报错（not-visible / disabled / covered / outside-viewport / detached）。
- `browser_type` 不给目标时写进当前焦点元素；给 `x`/`y` 也按坐标聚焦。
- `browser_wait` 的多个条件是**全部同时成立**（文本、URL、选择器、选择器状态），不是任一。
- `browser_navigate` 接受 http/https/data/about/file 地址；`new_tab: true` 另开一页并记为本插件自有，
  同时把它设为本会话的当前页；任何显式传 `tabId` 的调用也会切换当前页，之后省略 `tabId` 的操作都跟着它。
- `browser_evaluate` 对返回 `undefined` 的表达式（`window.scrollTo(...)`、赋值等）返回文本 `undefined`，
  不当作错误；`browser_press` 的 `code` 用 DOM code 字符串（Enter / Space / KeyA），虚拟键码单独传。
- `browser_screenshot` 把图片本身作为 `image` 内容块随工具结果回到对话（PNG/JPEG），**不落盘**；
  `clip` 必须落在视口内，越界直接报错而不是截一块没渲染过的区域。
- 超长快照 / 表达式结果溢出到本机私有临时目录（目录 0700、文件 0600），随插件卸载整目录删除，
  返回 `overflowPath`。
- `browser_close` 只关闭本插件打开的标签页：给 `tabId` 关那一页，不给就关全部自有页，返回
  `closed` 列表；别人的页面一律不碰。还没启动浏览器、没有自有页时，清理本身成功（空列表 +
  一句说明），不会为了关页去拉起一个浏览器。
- `idleCloseDays`（默认 3 天）真的会回收：插件自己打开、且超过该天数没有任何工具碰过的页
  会在每 10 分钟的巡检里关闭；`0` 关闭该功能；附着模式一律不回收。
- `exposeDebugTools`（默认 `true`）控制四把诊断工具：`browser_evaluate`、`browser_console`、
  `browser_network`、`browser_network_request`。省略或给 `true` 就是全部十七个；给 `false`
  （或设 `AGH_BROWSER_VIEW_DEBUG_TOOLS=0`）只注册十二个核心浏览与截图工具，`browser_status`
  的 `debugTools` 字段会说明当前是哪一种，`browser_close`、`browser_screenshot` 等核心工具不受影响。

## 安全边界

- loopback-only，见上；不做远端转发，也没有打开远端端点的开关。
- 隔离模式的 profile 在系统临时目录，进程退出即删除；附着模式只读页面，不搬运 cookie。
- 宿主没有可用 Chromium 系统沙箱时，只在启动失败后重试 `--no-sandbox`（一次性 profile、无用户数据），
  并在 `browser_status` 的 `sandboxDisabled` 里如实标出，不静默降级。
- 截图不写到工作区，也不留临时副本；CDP 本身没有凭据，所以附着模式默认关闭。

## 安装

```sh
agh plugins add ./browser-view-0.4.43.tgz --yes
agh tools --json | grep browser_
```

许可证：BSD-3-Clause（与上游一致）。

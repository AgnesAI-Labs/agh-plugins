# Liquid glass / 液态玻璃

AGH 网页界面的液态玻璃皮肤：应用区、侧栏、右栏、对话区、输入框、弹窗、设置面板与工作台底栏的釉层、
镜面高光与发丝边。皮肤只使用公开的区域选择器与主题令牌，正文可读性下限保留（浅色 0.45 / 深色 0.59）。

This package ports the liquid-glass surfaces of the wallpaper engine glass row to AGH: the
per-region glaze, the soft top sheen, the hairline edge and the readability floor. It ships
two skins and a small profile query service.

## 皮肤 / Skins

| id | 名称 | 说明 |
| --- | --- | --- |
| `liquid-glass` | 液态玻璃 | 作者预设：白釉（深色主题为深蓝釉）、20px 镜头模糊、saturate 1.8、brightness 1.04 |
| `liquid-glass-lowpower` | 液态玻璃（低功耗） | 同一套釉色与高光，去掉 backdrop-filter，改用更实的表面 —— 软件渲染或长时间使用 |

## 使用 / Usage

1. 安装并启用本包（插件行 `ext:wallpaper-engine-glass/main`）。
2. 在首页的「Liquid glass」入口里调釉层：透明度 / 模糊 / 釉光 / 保真度滑杆、追光亮度、浅深两色、皮肤切换，
   11 个区域各自的 `inherit / custom / native / solid` 策略（`custom` 可单独设该面的透明度、模糊与两色；
   `native` 把该面交回宿主原生，`solid` 取曲线最实档），额外补雾化选择器，以及预设的保存 / 应用 / 删除
   （删除两步确认）与 JSON 导入导出。面板把同一组自定义属性写到页面根元素或该面元素，所以拖动即时生效，
   「生成配方」可复制成皮肤里的 `:root`。软件渲染（swiftshader / llvmpipe / softpipe）会被自动识别并切到低功耗皮肤，同时关闭折射与追光的勾选（面板给出说明）；已保存的皮肤不会被覆盖。
3. 停用本行即回到宿主原生外观。

## 宿主半边 / Host half


可读性下限不是只写在文档里的数字：两份皮肤里**每一个**承载文字的面（侧栏、右栏、工作台右/底栏、顶栏、
对话区、输入框、弹窗、设置面板、审批卡）都用
`color-mix(in srgb, var(--agnes-bg-page) var(--glass-floor-light|dark), color-mix(in srgb, 釉色 var(--glass-alpha)…, 表面令牌))`
把主题底色压在釉层之下（浅色 45% / 深色 59%，与原插件 `glass-css.js` 的 floor 同值），
所以壁纸再亮也不会把正文对比度压到原生面以下。

皮肤里所有会画出去的值都是自定义属性（`--glass-floor-*`、`--glass-alpha`、`--glass-blur`、`--glass-sheen`、
`--glass-tint-*`）。`glass_resolve` 输出的就是这块 `:root` 声明与逐面 `color-mix`，与皮肤逐字一致
（`test/skin.test.mjs` 逐条比对），所以改透明度 / 模糊 / 釉色 / 镜面强度 / 保真度不再是死输出：
把这组声明换进皮肤即可生效。

三个只读工具把 `glass.js` 的取值解析搬成可执行入口（不依赖浏览器，可在 AGH 里直接调用）：

| 工具 | 作用 |
| --- | --- |
| `glass_catalog` | 皮肤、表面、可调参数、默认值、floor、公开区域清单 |
| `glass_resolve` | 由一组设置算出 `:root` 声明块与 11 个面的 `color-mix`（与皮肤逐字一致）；`mode: light|dark` 返回"玻璃关闭" |
| `glass_preset` | `export` 生成整机快照，`validate` 校验导入快照（范围与色值） |
| `glass_extra_css` | 校验用户给的额外选择器并生成 `::before` 补雾规则（面板同一个校验器） |
| `glass_skin` | 把一份设置渲染成皮肤文件（基础样式表 + 该设置解析出的配方）；全局设置同样生效 |
| `glass_skin_save` | 把渲染结果经 `ctx.fs` 写进工作区（package.json + 描述符 + CSS），可直接作为插件安装 |

每个面都可单独设 `mode`：`inherit` 读全局、`custom` 读自己的透明度 / 模糊 / 釉色 / 镜面 / 保真度、`off` 取曲线最实档
（alpha 0.25、模糊 0、无釉光，下限照旧）；
`fidelity` 乘的是可读性下限（0.45/0.59），不是 alpha —— 与原插件 `glass-css.js` 一致。低功耗皮肤有自己的配方
（釉更实、无模糊），它的 `:root` 与 `glass_resolve({skin: 'liquid-glass-lowpower'})` 逐字一致。

另外注册一个 profile 作用域的查询服务 `wallpaperengineglass.catalog`（无入参），返回本行状态、
可读性下限与预设清单：

```json
{
  "row": "glass",
  "enabled": true,
  "readabilityFloor": { "light": 0.45, "dark": 0.59 },
  "presets": [{ "id": "liquid-glass", "css": "./skins/liquid-glass.css", "fallback": false }]
}
```

它对应原插件 `GET <base>/glass-row-state` 的自观测通道：服务能应答 = 本行启用；停用本行后
服务随插件卸载消失，消费方按"查不到"判定停用。`glass_catalog` / `glass_resolve` / `glass_preset` 与 `test/skin.test.mjs` 都消费同一份 `CATALOG`、floor 常量与描述符，避免两边漂移。

## 结构 / Layout

```
package.json                       # agnes.plugins / clientDescriptors / provides
index.mjs                          # 宿主半边：4 个只读工具 + 1 个写入工具 + catalog 查询服务
extensions/main/agnes.client.json  # 皮肤描述符（skins）+ 客户端入口（client.entry / homeEntries）
extensions/main/client.js          # 「Liquid glass」首页面板：滑杆、逐面策略、生成配方
extensions/main/skins/*.css        # 公开区域选择器上的釉层、高光与 color-mix 可读性下限
test/skin.test.mjs                 # 描述符 ↔ 客户端面板 ↔ 工具 ↔ CSS 一致性（node --test）
```

## 许可 / License

MIT，见 `LICENSE`（原始作者 elysia395）。

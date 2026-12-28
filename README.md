# agh-plugin-wallpaper-engine-composer-mascots

Wallpaper Engine 桌面壳「屋檐像素灵宠」的 AGH 原生改写：输入栏屋檐上的 12 位 AI 形象像素舞台、
设置卡片，以及它们背后的数据与配置工具。上游通过四条 HTTP 路由把数据交给浏览器半边渲染；
AGH 没有路由面，因此同样四件事改为四个工具，保留原有不变量而不是起监听。

## 与上游包的关系

| 上游能力 | 本包实现 |
| --- | --- |
| `GET <base>/composer-mascots-row-state` | `wallpaper_engine_mascot_state` 返回行信号：`enabled` 取自持久化配置、`assetsReady` 取自图集实测、`signal: "plugin-instance"`，并附旧路由名 |
| `GET <base>/composer-mascots/config` | 同一工具的 `config` / `configSource` / `configFile` 字段；文件损坏时回退默认值并附 `configError` |
| `PUT <base>/composer-mascots/config` | `wallpaper_engine_mascot_configure`：同一条白名单、同目录临时文件原子写入，额外回报被忽略的键 |
| `GET <base>/composer-mascots/manifest` | `wallpaper_engine_mascot_manifest`：目录逐项标注基础/季节图集是否真的在包里 |
| `GET/HEAD <base>/composer-mascots/atlas` | `wallpaper_engine_mascot_atlas`：先查目录再拼路径，返回元数据；`inline: true` 时返回 PNG 字节 |

浏览器半边随包发布为 AGH 客户端描述符 `client/agnes.client.json`：舞台挂在输入栏屋檐的
`conversation.composer.bar`，设置卡片挂在 `settings.section`。舞台读取目录里自带的图集 PNG，
按 80x80 帧逐列播放，状态机与上游一致由真实输入驱动：宿主运行中 → working，等待审批/追问 →
waiting，输入框正在输入 → typing，页面隐藏 → sleep，其余 → idle/peek；`peek-first` 用探头行，
`full` 模式在屋檐上左右巡逻并镜像朝向。点击摸头切到 pet 行，2.2 秒内连点五次进入 celebrate 行
并给出 GitHub Star 入口，季节联动开启时 celebrate 使用当季或当日节庆的季节图集行。
形象默认跟随当前选中的模型（含 Claude/GPT/Gemini/DeepSeek/GLM/Qwen/Grok/Kimi/Hunyuan/MiniMax/
Muse/MiMo 与旧别名），设置卡片里另有「Auto · 跟随模型」可随时回到自动；强调色与显示名读包内
`client/assets/catalog.json`，文案按 `client/locale/{zh,en}.json` 与内置词表跟随宿主语言。设置卡片通过宿主工具桥
（`wallpaper_engine_mascot_state` / `wallpaper_engine_mascot_configure`）读写同一份配置，
工具不可达时明确提示「只保存在本机浏览器」，不假装保存成功。

## 配置与白名单

默认值：`enabled: true`、`mode: "peek-first"`、`sizePx: 64`、`positionXRatio: 0.72`、
`overrideHarnessId: null`、`seasonalInteractionEnabled: true`。

| 字段 | 规则 |
| --- | --- |
| `enabled` | 布尔 |
| `mode` | `peek-first` 或 `full` |
| `sizePx` | 48、64 或 80 |
| `positionXRatio` | 夹到 0.04–0.84，四舍五入到三位小数 |
| `overrideHarnessId` | `^[a-z0-9-]{2,32}$`；空串等于取消覆盖 |
| `seasonalInteractionEnabled` | 布尔 |

白名单外的值不会被写入：工具在 `ignored` 里列出被拒绝的键，其余字段照常合并。
`reset: true` 直接把默认值写回。

配置文件位置按优先级解析：工具配置里的 `dataDir`、`AGH_MASCOTS_DATA_DIR`，最后是
`<AGH_HOME>/plugin-data/agh-plugin-wallpaper-engine-composer-mascots/`。工具会回报
`configDirSource`（`config` / `env` / `agh-home-fallback`）。这一版 AGH 只在插件声明过的
facet 上暴露上下文，未声明的 `ctx.paths` / `ctx.storage` 不能读，因此没有可用的宿主数据目录
入口，兜底目录就是插件自己的 plugin-data 子目录。写入经同目录临时文件加 `rename`，读取时
任何 JSON 错误都退回默认值。

## 图集

`assets/catalog.json` 描述 12 位形象：`claude`、`deepseek`、`gemini`、`gpt`、`grok`、
`hunyuan`、`kimi`、`mimo`、`minimax`、`muse`、`glm`、`qwen`。基础图集 `atlases/<id>.png`
为 6 列 x 9 行（80x80 帧，行按 10 态映射），季节图集 `atlases/seasonal/<id>.png` 为 6 列
x 17 行（行按活动与节庆映射）。图集请求只接受目录里存在的 id，随后再用 `path.relative`
复核解析结果严格位于资源树内；不存在的图集报 404 语义，不拿占位图顶替。

## 安装与自检

```sh
agh plugins add ./agh-plugin-wallpaper-engine-composer-mascots-1.5.6.tgz --yes
agh package status --json
agh tools --json | grep wallpaper_engine_mascot
```

工厂自检（静态合约、去品牌化、隔离安装、只读工具探针）通过后才会进入独立验真。

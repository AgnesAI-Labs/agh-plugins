# agh-plugin-wallpaper-engine-media-bridge

壁纸引擎的系统媒体桥（AGH 原生半边）。上游壁纸引擎媒体桥插件（1.5.6）把媒体数据做成五条宿主 HTTP 路由发给壁纸渲染页；AGH 没有宿主路由面，这里把同一份数据面
落实到四个工具，并保留源包内置实现（`lib/legacy.js`）的采集与降级语义。

## 工具

- `media_status` — 后端名与音频 / Now Playing 两路采集的状态及降级提示（只读）
- `now_playing` — 曲目 / 歌手 / 专辑 / 播放态 / 进度 / 封面类型（只读）
- `audio_spectrum` — 64 段 0-255 频谱；`running=false` 表示没有采集（只读）
- `media_control` — `play` / `pause` / `play-pause` / `next` / `previous`（会改变系统状态；Linux `playerctl`、macOS `osascript`，不触发采集）

另附一份 `wallpaper-engine-media-bridge` 技能，说明调用顺序与各路降级含义。

## 范围边界（如实说明）

源包同时承载壁纸域的 14 族宿主路由（清单 / 幻灯片 / 媒体字节与派生 / 场景帧与载荷 /
属性 / 上传 / URL 导入 / 官方素材源 / 遮挡）与浏览器半边（六个壁纸库/播放页签面板）。
这两块**不在本包内**：它们的每个处理函数都从主包宿主内核取键（`buildInventory`、
`mediaMap`/`tokenFor`、`listImages`、场景探针、`readConfig` 等），本快照只有子包、
没有主包；AGH 也没有宿主 HTTP 路由面与壁纸渲染页的浏览器槽位。把它们的函数体照抄进本包
只会得到一堆永远拿不到内核的桩，因此这里只保留**自足的媒体数据面**（源包 `legacy.js`
本来就是完整实现，不依赖主包）。

## 数据来源

`lib/legacy.js` 是源包的内置回落实现，逐字保留其采集方式：

- macOS：`media-control`（MediaRemote）取 Now Playing；封面可走 `osascript`（Spotify）；
  频谱由随包分发的 `lib/audio-tap.swift`（CoreAudio Process Tap）首次使用时 `swiftc -O` 编译
- Linux：`playerctl`（MPRIS）；频谱走 `ffmpeg` 的 monitor / 虚拟设备
- Windows：惟一的媒体集成在源包的 media-bridge 子进程里；本包只用 `ffmpeg` 探测 dshow 设备

采集是懒启动的：第一次问到数据才起轮询、编译 tap 或申请音频权限。任何一路不可用只改
`media_status` 的状态与提示，不影响其它工具，也不伪造数据。

## 安装

```sh
agh plugin install ./agh-plugin-wallpaper-engine-media-bridge-1.5.6.tgz
```

## 许可

MIT，见 `LICENSE`。

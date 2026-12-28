---
name: wallpaper-engine-media-bridge
description: Read the machine media state (now playing, 64-band audio spectrum) and send playback commands through the wallpaper engine media bridge tools.
---

# 壁纸引擎媒体桥

本技能对应上游壁纸引擎媒体桥插件 的媒体数据面：源包用五条宿主 HTTP
路由（`/media-status`、`/audio-spectrum`、`/now-playing`、`/now-playing/artwork`、`/media-control`）
把这些数据发给壁纸渲染页；AGH 没有宿主路由面，同样的语义落在四个工具上。

## 工具

| 工具 | 对应源路由 | 只读 | 说明 |
| --- | --- | --- | --- |
| `media_status` | `/media-status` | 是 | 后端名 + 音频 / Now Playing 两路采集的状态与降级提示 |
| `now_playing` | `/now-playing`（含封面类型） | 是 | 曲目、歌手、专辑、播放态、进度/总长、封面类型 |
| `audio_spectrum` | `/audio-spectrum` | 是 | 64 段 0-255；`running=false` 表示没有采集 |
| `media_control` | `/media-control` | 否 | 白名单动作：`play`、`pause`、`play-pause`、`next`、`previous` |

## 使用顺序

1. 先 `media_status`：`audio.status` 为 `denied` / `unavailable` 时，后面的频谱一定是全 0，
   不要把它当"静音的音乐"解释，也不要把分析器接到它上面。
2. 要展示当前曲目就 `now_playing`；返回"没有曲目在播"是正常结果（`null` 之一），不是错误。
3. 需要频谱动画时 `audio_spectrum`：`running=false` 时各段恒为 0，调用方必须跳过接线 ——
   这与源包对渲染页的约定一致（喂一屏 0 会把音频反应从内置模拟源变成一条死线）。
4. 要改播放状态才用 `media_control`。它直接下发到系统媒体会话（Linux `playerctl`，
   macOS `osascript` 驱动 Spotify / Music），**不会**顺带启动采集；拿不到播放器或平台不支持时
   如实回错误并说明原因（Windows 的系统媒体会话只在外部子进程后端里可达，本包不提供）。

## 边界

- 采集是**懒启动**的：第一次问到数据才会起轮询、编译音频 tap 或申请音频权限。没人用就不该弹授权框。
- macOS 首次采样会申请「音频录制」权限；被拒绝时 `media_status` 的 `audio.hint` 给出系统设置路径。
- 频谱采集的是**系统输出**的 loopback，不是麦克风。
- Linux 需要 `playerctl`（MPRIS）与 `ffmpeg`（monitor 源）；Windows 的媒体集成只在子进程后端里，
  回落后端不提供 —— 缺依赖只降级，不影响其它工具。
- 工具只读系统媒体会话，不读写壁纸工程文件，也不访问网络。

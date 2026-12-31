# 刷B站（agh-bili-scroll）

每天替你刷一轮 B站：找候选、**读过/看过了再判断**、把值得的写成 Markdown 日报，
并记一张判重表——同一条视频不会第二天再被挑一次。

## 工具对照（源插件 → 本插件）

| 源插件能力 | 本插件 | 说明 |
|---|---|---|
| `bili_search` | `bili_search_videos` | 站内搜索要 wbi 签名，匿名请求常被挡；被挡时退回热门池按关键词过滤，并在 note 里说明来源 |
| `bili_recommend`（默认发现路径） | `bili_recommend` | 有凭证 = 该账号首页推荐流；无凭证退到全站排行榜并说明 |
| `bili_weekly_hot` | `bili_weekly_hot` | 每周必看；接口不可用退排行榜 |
| `bili_video_info` | `bili_video_detail` | 标题/UP/时长/播放/简介 |
| `bili_subtitle` | `bili_video_subtitles` | 字幕原文；空字幕 ⇒ 先看画面再决定 |
| `bili_comments` | `bili_video_comments` | 热门评论 |
| `bili_danmaku` | `bili_danmaku` | 弹幕（时间点 + 文本） |
| `bili_cover` | `bili_cover` | 封面图片地址 + 文字；宿主无图片注入面时 `image_attached:false` + 原因 |
| `bili_frames` | `bili_frames` | 用 B站 故事板抽 1–6 帧（默认 3），不解码视频、不用 ffmpeg |
| `bili_reply` | `bili_reply` | 发评论 @ 人：需 `BILI_SESSDATA` + `BILI_JCT`，且必须 `confirm:true`；无凭证返回可读错误 |
| `bili_send_message` / 私信 | `bili_send_message` / `bili_dm_list` | 同上需凭证；`bili_dm_list` 只读会话列表 |
| `bili_transcribe` / `_start` / `_result` | `bili_transcribe_start` / `bili_transcribe_result` | 转写器不随插件分发：需 `BILI_SCROLL_ASR_CMD`；未配置时启动即报「未配置」，按跳过处理 |
| `duty_report_append` | `bili_report_write` | `out/<日期>.md` |
| `duty_seen_append` / `duty_seen_recent` | `bili_seen_append` / `bili_seen_recent` | `seen.jsonl` |
| `duty_digest_append` | `bili_digest_append` | `digest/<月>.md` |
| `duty_paths` | `bili_paths` | 数据目录/台账/日报路径 |

## 没有移植的部分（AGH 插件面没有对应注入）

- **设置页 / `/api/bili-duty/*` 路由 / 扫码登录**：AGH 插件只要 tools/skills/hooks/… 这些注入面，
  没有 `webServer` 路由与自定义设置页；因此配置改为环境变量（见下），登录凭证也用环境变量给。
- **峰谷定时器 / headless 起一轮**：AGH 插件不注入定时器；请用宿主自带的定时任务给会话发「刷一轮 B站」。
- **私信监听自动回复**：赖在定时器与凭证上，未移植（`bili_dm_list` 只提供只读列表）。

## 环境变量

| 变量 | 作用 |
|---|---|
| `BILI_SCROLL_HOME` | 数据目录（显式指定） |
| `AGH_PLUGIN_DATA_DIR` | 未给 `BILI_SCROLL_HOME` 时，用它的 `bili-scroll/` 子目录 |
| `BILI_SCROLL_COOKIE` 或 `BILI_SESSDATA` + `BILI_JCT` | 登录凭证，**只读环境变量、不落盘、不打印**；缺省时只读能力照常可用 |
| `BILI_SCROLL_ASR_CMD` | 本地转写命令模板（`{audio}` `{out}` `{bvid}` 占位），未配置则转写不可用 |
| `BILI_SCROLL_TZ` | 日报日期时区，默认 `Asia/Shanghai` |

## 数据与安全

- 只写插件自己的数据目录：`seen.jsonl`、`out/`、`digest/`、`jobs/`；**不接受任意路径参数**。
- 不读宿主家目录、不读与插件无关的文件；凭证只在内存里用于请求头。
- 外部接口不可达或返回非 JSON 时返回可读错误文本（`isError: true`），不抛未捕获异常。

## 许可

MIT。基于上游「刷B站」插件 2.5.5 改造，保留原 LICENSE 版权行与正文。
原插件内置的 bilibili-mcp（MIT，Copyright (c) 2026 AGI_Ananas）未随本包分发：采集改为直接调用公开接口。

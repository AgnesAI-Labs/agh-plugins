# WorkBuddy 连接器

把这个连接器接在本机已经登录的 WorkBuddy 账号上：两条模型供应商路由（国内版 `workbuddy`、国际版 `workbuddy-global`）、模型目录与积分倍率、只读积分余额、国内版每日签到、生图/改图、生视频，以及一个默认关闭的本机 CodeBuddy CLI 桥接。凭据只从本机桌面端登录态读，不发往任何第三方；每个失败都给出可读的原因和下一步。

## 登录态从哪来

插件不提供账号，也不共享凭据，用的是 WorkBuddy 桌面端自己写在本机的活文件：`workbuddy-desktop.info`（Windows 5.7.x 实测为 `workbuddy-desktop-ai.info`，升级期间两者可能并存，按顺序都探）。探测顺序：

| 平台 | 目录（先命中先用） |
| --- | --- |
| macOS | `~/.workbuddy/auth` → `~/Library/Application Support/CodeBuddyExtension/Data/Public/auth` |
| Windows | `%USERPROFILE%\.workbuddy\auth` → `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth` → `%APPDATA%\...` |
| Linux | `$XDG_CONFIG_HOME/CodeBuddyExtension/Data/Public/auth` → `$XDG_DATA_HOME/CodeBuddyExtension/Data/Public/auth` |

都没命中时回退到 harness home 里插件自己留下的分区副本（`.workbuddy-auth.cn.json` / `.workbuddy-auth.global.json` / `.workbuddy-auth.json`）。`config.authFile`（或环境变量 `WORKBUDDY_AUTH_FILE`）可指定一份具体文件，覆盖上面的顺序。

字段被桌面端加密（`$wbEncrypted` 信封）时插件不解密：它会把这件事写成一条限制，并让你在桌面端重新登录或指定一份明文文件。

## 区域

域名以 `workbuddy.ai` 结尾的账号按国际版处理，其余按国内版处理。国内版计费主机 `www.codebuddy.cn`、聊天主机 `copilot.tencent.com`；国际版 `www.workbuddy.ai`。公司网络按 SNI 拦截时会看到连接重置，此时把 `config.cnBase` 指向一个可达的国内备选主机。

## 七个工具

| 工具 | 读/写什么 | 副作用 |
| --- | --- | --- |
| `workbuddy_status` | 平台、登录态目录探测结果、账号区域与有效期、供应商路由注册状态、七个工具的清单 | 无（纯本地，无网络请求） |
| `workbuddy_models` | `/v3/config` 的模型行（国内版失败时降级到 `/v2/enterprises/personal/models`） | 无 |
| `workbuddy_credits` | 剩余积分：个人账号按 credits 计量单位求和，企业账号读企业额度表 | 无 |
| `workbuddy_checkin` | 国内版今日签到状态 | 默认无；`claim=true` 才领取 |
| `workbuddy_draw_image` | 国内区先走 `/miora/v1`（capabilities → uploads → tasks → tasks/batch-get），仅在路由明确缺失（404/405）时回退旧 /v2/images/generations 与 /v2/images/edits；国际区直接走旧接口 | 按张扣积分 |
| `workbuddy_draw_video` | 按能力标签（text-to-video / image-to-video）选模型，提交 /v2/videos/generations，轮询 /v2/videos/tasks 到 status=completed | 真实扣费，比生图贵 |
| `codebuddy_ask` | 把一句话交给本机 CodeBuddy CLI | CLI 自己动手，默认关闭 |

## 生图的使用规则

1. **先报价再画**：一次调用只出一张图，按张扣积分。开画之前把「这一次会扣多少、一共要几张」讲清楚，拿到明确同意再调用。
2. **一次一张**：要四张就调用四次，每次一张；不要指望一次参数拿到多张。
3. `size` 省略时按 `1024x1024` 发；上游对尺寸有上下限，越界会拒绝，按报错调整而不是猜。
4. 非 hunyuan 模型（例如国际版的 `hy-image-3.5`）上游回 base64，工具按 `response_format: b64_json` 请求并把结果转成 `data:` URL 返回。
5. 改图必须把参考图写成数组（一张也要写成 `["/abs/a.png"]`）；数组里混入空串或非字符串会被拒绝，不会静默退回文生图。
6. 失败后不要立刻重试：生图按张计费，几秒内连重试会烧掉几十积分。先看清错误。
7. 想逐模型控制图片输入、选无水印模型、卡尺寸上限，需要源包的设置卡；本连接器没移植那张卡，只能通过参数显式指定。

## 生视频的使用规则

1. 视频比生图贵得多，同样先讲清代价再调用。
2. 提交成功即可能已经扣费：**即使后面轮询失败或超时，也不要自动重复提交**，把 task id 报给用户，让他决定。
3. 轮询到 `status=completed` 才算完成，URL 在 `data.data[].url`；工具按这条契约解析，完成即返回，不会把已完成的任务当超时。
4. 上游的业务错误信封（例如 6004 限流）会立即报错，不会被当成「还在跑」吞掉。

## 失败文案怎么读

| 现象 | 含义 | 下一步 |
| --- | --- | --- |
| 读不到登录态 | 活文件不存在，或字段被 `$wbEncrypted` 加密 | 桌面端重新登录；或指定一份明文登录态文件 |
| HTTP 401 | 凭据被上游拒绝（过期或换号） | 重新登录桌面端 |
| HTTP 403 | 该账号没有这条能力 | 换账号或在官方客户端操作 |
| HTTP 429 / code 6004 | 限流或并发限制 | 等冷却结束，别连续重试 |
| 域名解析失败 / 连接重置 | DNS 或网络拦截 | 检查代理；国内版可设 `cnBase` |
| 模型供应商显示未注册 | 宿主没有 providers 面或缺少 model-adapter 种类令牌 | 状态里会写出具体原因；工具仍然可用 |

## 供应商路由

`workbuddy` 与 `workbuddy-global` 两条路由共用同一份 model-adapter，按路由名挑对应区域的登录态，聊天打到该区的 `/v2/chat/completions` 并把 SSE 增量翻成宿主的 `text_delta` / `reasoning_delta` / `done` 事件。注册结果由 `workbuddy_status` 读出，失败不会静默。

## 没有移植的部分

`web_search` 接管（需要改写宿主的搜索提供方）、设置面板与输入框里的积分胶囊（源包约 20 个 React 组件，依赖源宿主的设置服务）、多账号自动换号与账号池。本连接器不声明客户端入口（`agnes.clientDescriptors`），也不发占位槽位：读数一律通过工具返回。这些缺口在 `workbuddy_status` 的输出里也会写明。

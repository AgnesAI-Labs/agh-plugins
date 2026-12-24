# agh-connect-trae

把本机登录的 Trae 账号接入 AGH：注册 Trae 的模型供应商，查询国内版积分与国际版订阅状态，领取每日签到（手动与自动错峰），并用 Trae 的文生图能力出图。

## 能力面

| AGH 面 | 注册内容 |
| --- | --- |
| `tools` | `trae_accounts`、`trae_usage`、`trae_checkin`、`trae_connect_status`，以及仅在 `imageOptIn: true` 时注册的 `trae_draw_image` |
| `skills` | `trae-usage` |
| `providers` | `trae`（国内版）、`trae-enterprise`（租户）、`trae-global`（国际版）三个模型供应商适配器 |
| `projections` | `trae-usage`：把积分/订阅状态整理成一段可渲染读数 |
| `slots` | `trae-usage-card`：设置卡片，渲染上面的投影 |

宿主没有某个面时（例如尚未提供 `ctx.providers.register`），插件只降级、不抛错，`trae_connect_status` 会逐条如实回报「已注册 / 宿主未提供 / 注册失败」以及每日自动签到是否启用。

## 工具

| 工具 | 作用 | 读/写 | 外部请求 |
| --- | --- | --- | --- |
| `trae_accounts` | 列出本机可读的 Trae 登录（区域、来源、Token 到期、x-device-id） | 只读 | 无 |
| `trae_usage` | 国内版积分总额 / 已消耗 / 逐包明细；国际版订阅与试用状态 | 只读 | 有，不消耗额度 |
| `trae_checkin` | 读取签到状态；`claim: true` 时领取当日奖励 | 状态改变（仅 claim） | 有 |
| `trae_draw_image` | 文生图（`seedream_5` 同步端点），下载到 `<工作目录>/trae-images/` 并返回路径。**默认不注册**，需先开 `imageOptIn: true` | 写本地文件 | 有，按张消耗积分 |
| `trae_connect_status` | 回报各能力面注册结果与自动签到状态 | 只读 | 无 |

## 每日自动签到

默认**关闭**，必须显式开启 `autoCheckin: true`（或 `TRAE_AUTO_CHECKIN=true`）才会启动后台定时器；没有国内版账号时不启动。

- 首次尝试落在启动后 0～20 分钟的随机窗口内，避开所有机器同一时刻撞上游 `9074`「参与用户太多」；
- 命中 `9074` 或出现失败时按 30 秒 × 2^n 退避（上限 30 分钟，叠加 0～20% 只增不减的抖动）；
- 一轮结束按「领取 / 已领（9095）/ 失败 / 9074 拥挤」分别计数，写进 `trae_connect_status`；
- `claimed` 或 `9095` 表示这台机器今天的名额已经结束，当天不再重试，并在下一个本地零点后的随机窗口继续新一天；跨日会重置当日轮次、失败计数与 `deviceBlocked`。

## 供应商开关与模型名册

`cnEnabled` / `aiEnabled` / `enterpriseEnabled` 与设置卡片里的同名开关是**同一个开关**：关掉一个供应商，它就不再对外提供任何路由，模型选择器里看不到它（不是只把卡片上的显示翻个面）。企业租户面板 `trae-enterprise` 是唯一默认关闭的面板（消费级账号用不了租户池，开着只会得到一个首次调用就失败的路由）；`refreshIntervalMinutes`（默认 30）控制名册与用量读数的刷新间隔。

`models()` 依次退回：内存里未过期的实时名册 → 上一次成功抓到并落盘的名册（`<AGH_HOME>/trae/last-catalog.json`，或 `~/.agh-connect-trae/`）→ 区域静态名册（国内 4 个、国际 7 个，每个都带 `contextWindow`）。三者任一可用都不会给模型选择器一个空列表。

多账号时按区域组成账号池：账号级失败（HTTP 401/403、业务码 `4011` / `1001` / `1005`）会自动换下一个账号重试（仅在还没有输出任何增量时），出池的账号冷却 10 分钟并排在后面；网络与 5xx 不算账号级失败，不会静默换号。

## 凭据从哪来

按顺序尝试，找到即用：

1. `TRAE_ACCESS_TOKEN` 环境变量（可配 `TRAE_REGION=cn|sg`，以及 `TRAE_DEVICE_ID`）。
2. `~/.trae-auth*.json`（本插件族的明文凭据文件；`TRAE_HOME` 可指向别的目录）。
3. Trae CLI 写入的 `~/.trae-cn/trae-jwt-token` 或 `~/.trae/trae-jwt-token`。
4. **Trae 桌面版的 `storage.json`**：`iCubeAuthInfo://icube.cloudide` 这个值由桌面应用用 `[6 字节头][32 字节随机量][AES-128-CBC 密文]` 封装，密钥与 IV 由 `sha512(sha512(random) || salt)` 派生，salt 是上游已公开的静态字节。插件按与上游相同的算法在**本地**解密（`src/decrypt.ts` 的等价实现），因此默认安装路径上的登录会被自动发现；同一份文件里的 `telemetry.devDeviceId` 继续作为签到的 `x-device-id`。解密失败时 `trae_accounts` 会写明原因（密文太短 / 头不认识 / 完整性校验失败），不会断言“无凭据”。

解密得到的明文只用于向 Trae 自己的网关发请求，不会写到磁盘、不会交给浏览器页，也不会发往任何其他端点。

## 上游协议

网关与路径保持上游原样，未做改写：

- 国内版：`https://api.trae.cn`
  - `POST /trae/api/v2/pay/web_user_ent_usage`
  - `POST /trae/api/v2/ug/checkin_credits/status`
  - `POST /trae/api/v2/ug/checkin_credits/claim`（带 `x-device-id`）
- 国际版：`https://growsg-normal.trae.ai`
  - `POST /trae/api/v1/pay/ide_user_pay_status`
- 文生图（chat 网关：国内 `https://trae-api-cn.mchost.guru`，国际 `https://coresg-normal.trae.ai`）
  - `POST /api/ide/v1/tool_text_to_image`（`{ prompt, image_size? }`，模型 `seedream_5`）
  - `POST /api/ide/v1/get_resource_url`（`{ uri_list: [key] }` → `url_map[key]` 为签名下载地址）
- 主对话（模型供应商的流式通道，按区域/版本分流）：
  - 国内版消费池（4.20.0 起）：`POST /api/agent/v3/create_agent_task`，请求体以 `x-request-pin` 派生的 AES-256-GCM 密钥加密（`x-requested-at` 作 AAD），SSE 帧按文本增量 / 工具调用增量 / 用量 / 结束统一转成桥接事件（`thought` 等上游专属帧目前只透传可读字段，不做结构化重放）；带图请求明确返回「暂不支持」，不会悄悄改走会被拒的旧入口。
  - 企业版与国际版：`POST /api/agent/v3/llm_utils_chat`（明文 JSON，OpenAI 风格 SSE）。
  - 拒绝映射：`HTTP 403 + 4011 access_rejected` 按软限流处理，不判定登录失效；`1001` 按认证失败处理并触发刷新或换号。
- 鉴权头：`Authorization: Cloud-IDE-JWT <token>`
- 版本头：国内版与企业租户池发送 `x-app-version-code` / `x-ide-version-code: 20261124`（4.19.26 起企业池也使用实测值），尚无实测的 SG 国际版保留 `20260716`。

## 已知边界

- 签到按「每台设备每天一次」计；缺少 `x-device-id` 时领取会被上游 `9004` 拒绝。本机名额已被别的账号用掉时，状态里是 `did_checked_in: true` 而 `checked_in: false`。
- 国际版是订阅制，没有积分包，也没有签到活动。
- 美国区（`userRegion: "US"`）识别但不接入：不会把 US 凭据当新加坡区发出去。
- `trae_draw_image` 只做文生图同步端点，而且**默认不注册**（`imageOptIn` 默认 false，每张约 8.8 积分）：不开这个开关时模型根本没有可调用的入口，不会误花额度。改图需要先把本地文件预签名上传，流式与视频端点也留着未接；生图按张扣积分，服务端对认不出的 key 会回空 `url_map`，此时图片已计费但拿不到字节，工具会如实报错而不是谎报成功。
- 企业版（`tob_online` 租户）注册成独立供应商 `trae-enterprise`，但用量数字仍来自个人消费池。

## 许可

MIT，见 [LICENSE](LICENSE)。

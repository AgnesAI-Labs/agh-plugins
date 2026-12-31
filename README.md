# agh-connect-workbuddy

把本机已登录的 WorkBuddy / CodeBuddy 账号接到 Agnes：读模型目录与积分倍率、只读积分余额、国内版每日签到状态。移植自上游 WorkBuddy 连接器 5.43.13（MIT），只保留能独立成立的那一层。

## 工具

| 工具 | 读/写什么 | 副作用 |
| --- | --- | --- |
| `workbuddy_status` | 平台、登录态探测、区域与有效期、供应商路由状态、七个工具清单 | 无（本地，无网络） |
| `workbuddy_models` | 模型目录与积分倍率（国内版失败时降级到旧名单） | 无 |
| `workbuddy_credits` | 剩余积分（个人/企业两张额度表） | 无 |
| `workbuddy_checkin` | 国内版今日签到状态 | 默认无；`claim=true` 才领取 |
| `workbuddy_draw_image` | 文生图 / 改图 | 按张扣积分 |
| `workbuddy_draw_video` | 生视频（提交后轮询到 `completed`） | 真实扣费 |
| `codebuddy_ask` | 本机 CodeBuddy CLI | 默认关闭 |

## 技能

`workbuddy-connection` 说明登录态来源、区域判定、失败文案解读和未移植清单。

## 配置

| 键 | 作用 |
| --- | --- |
| `authFile` | 指定登录态文件，覆盖平台默认探测顺序 |
| `cnBase` | 国内版网关/计费主机覆盖（SNI 拦截时的备选主机） |
| `requestTimeoutMs` | 单次上游请求超时，默认 20000 毫秒 |

## 边界

- 不提供账号、不共享凭据、不绕过计费：每次上游调用都用**你自己的**登录态。
- 插件从不写入登录态文件；`workbuddy_checkin` 之外没有会改动上游账号状态的调用。
- 模型供应商由 `providers` 面的 model-adapter 承载（路由 `workbuddy` / `workbuddy-global`），生图/生视频与 CLI 桥接是显式工具，客户端界面（设置卡、积分胶囊、账号池面板）未移植：本连接器不声明 `agnes.clientDescriptors`，也不发布只做占位的槽位。仍未移植：`web_search` 接管、设置面板与输入框积分胶囊、多账号自动换号。
- 上游是 WorkBuddy 客户端的非公开接口，上游调整后可能需要跟着改；账号风险自行评估。

## 许可证

MIT，见 `LICENSE`。版权归原作者 LaoDing。

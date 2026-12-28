# agh-desktop-onboarding

首启内测须知 / First-run onboarding notice.

上游是桌面端的首启公告：一个阻塞式对话框，包含内测声明、项目介绍、两个公开链接，以及一次持久化确认，使已确认的安装在升级后不再重复提示。

## 映射到 AGH

| 上游 | 本包 |
| --- | --- |
| 客户端对话框（settings.onboarding 插槽） | `client/agnes.client.json` 声明的「首启须知」profile 页面（homeEntries） |
| `POST /api/desktop-onboarding/acknowledge` | 工具 `onboarding_acknowledge`（写入插件自有存储） |
| 只读资格判断 | 工具 `onboarding_status`（只读） |
| 安装标记 + 确认文件 | 插件存储中的 `acknowledgement` 记录 |

社区插件不能占据宿主的启动对话框，也没有 `connection.fetch` 路由面；因此确认改由工具写入插件存储（`capabilities.store`），页面只负责展示与指引。资格判定只看本配置文件的确认记录：未确认即视为首次，已确认则任何升级都不再提示。上游依赖桌面宿主预先写入的安装标记，AGH 没有对应文件，因此不复刻该标记，也不读取环境变量或家目录。

## 工具

- `onboarding_status`：只读，返回 `eligible`、`acknowledged`、`acknowledgedAt`、`noticeVersion`。
- `onboarding_acknowledge`：幂等写入 `{ schemaVersion: 1, acknowledged: true, acknowledgedAt, noticeVersion }`；已确认时返回原时间戳且不重复写入。

## 许可

MIT，见 LICENSE。上游根仓库自身声明 MIT；本包沿用清单中的 MIT。

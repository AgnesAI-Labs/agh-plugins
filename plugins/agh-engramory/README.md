# agh-engramory

AGH 社区插件：把 Engramory 的**文件式长期记忆纪律**带进 AGH。

每条记忆是一个小的 markdown 文件，一个始终加载的索引（默认
`.engramory-memory/MEMORY.md`）列出它们。索引有**行数与字节上限**，并且这个上限
在写入前由插件确定性执行，而不是只写在提示词里。

## 能力

| 面 | 名称 | 说明 |
| --- | --- | --- |
| 钩子 `tool_call` | — | `write` / `edit` 写入索引时，若写入后会超限**且**相对当前文件变大，则拒绝并说明该压缩哪一维（行数或字节）。缩减改写永远放行。 |
| 钩子 `context` | — | 把未超限的索引作为**不可信上下文**送给模型；索引超限时不注入，只提示先压缩。可用 `injectIndex: false` 关闭。 |
| 槽位 `status.line` | — | 上游记忆页的用量读数：宿主渲染的状态行显示索引 `行数/上限`、`字节/上限` 与 OK / WARN / OVER，随 tick 刷新。 |
| 配置表单 `configSchema` | — | 上游设置页的对应物：宿主按本包的 `configSchema` 渲染配置表单（存储根、索引名、两项上限、companion、audience、两个提醒开关），保存由宿主负责。 |
| 技能 | `engramory` | 完整的存储布局、召回协议、写入协议、类型、压缩步骤与可靠性边界。 |
| 工具 | `engramory_status` | 存储位置、索引行数/字节与 OK / WARN / OVER 判定。只读。 |
| 工具 | `engramory_check` | 同上并给出压缩顺序与 `.gitignore` 提示。只读。 |
| 工具 | `engramory_search` | 在存储内做大小写不敏感的字面检索，返回 `文件:行号`。只读。 |
| 工具 | `engramory_add` | 新建一条记忆并维护索引中的一行指针；会超限时拒绝，不改文件也不改索引。 |
| 工具 | `engramory_init` | 建立存储骨架（索引、`archive/`、存储内 `.gitignore`），不覆盖已有文件。 |

`audience: "social"`（配合 `companion: true`）是上游的社交门：此时工具、技能、
索引注入、companion 规则与状态行**全部不注册**，外部受众的对话拿不到任何记忆。

## 配置

在 AGH 的插件配置里写入（设置页表单，或 `agh plugins config set agh-engramory`）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `storeRoot` | `<workspace>/.engramory-memory` | 存储根；相对路径按会话工作区解析 |
| `indexName` | `MEMORY.md` | 索引文件名 |
| `indexPath` | — | 把守卫钉在**一个**文件上；设置后只保护该文件，不再按文件名匹配 |
| `maxLines` | `200` | 索引行数上限 |
| `maxBytes` | `25600` | 索引字节上限 |
| `companion` | `false` | 大肥鱼模式：允许 `moment` / `upcoming` / `self` 三类记忆，并按角色口吻回忆 |
| `audience` | `private` | `private` 只对用户本人；`social` 时不注册任何记忆面（工具、技能、索引、状态行） |
| `injectIndex` | `true` | 是否把未超限的索引注入上下文 |
| `compactionReminder` | `true` | 是否在上下文里带上压缩前落盘提醒 |

## 与上游的差异

上游插件附带一个 Web 客户端（`client.js`）：记忆页列出存储与
逐条打开记忆，设置页做带 revision 校验的保存，另有 locale 与图标。AGH 没有
逐页客户端路由，但同样的两件事由宿主表面承接：

- **记忆页的用量读数** → `slots` 表面的 `status.line`（宿主渲染，每 tick 用
  索引的真实行数与字节重新计算，超限时显示 OVER 并要求先压缩）；
- **记忆页的逐条打开** → 本包不复制文件浏览器：`engramory_search` 返回
  `文件:行号`，`read` 直接打开对应 markdown；
- **设置页的带校验保存** → 宿主按 `configSchema` 渲染并保存配置，插件在每次
  读取时重新解析（`settingsOf`），不再自建页面状态。

上游把索引作为每条消息的附件发送；此处改为 `context` 钩子注入，且超限时注入的
是压缩提示而不是内容，避免把超限索引塞进每一轮请求。

## 可靠性边界

- 上限只对 `write` / `edit` 生效；`shell`、外部编辑器或其它工具写同一个文件
  不会被拦住 —— 写完后运行 `engramory_check`。
- 守卫是纪律护栏，不是安全边界。索引若是符号链接、或大到无法在有限窗口内读取，
  守卫不会把它当作可测量对象。
- `engramory_add` 遇到存在但无法测量的索引（超过读取窗口、符号链接或非普通
  文件）会直接拒绝并保持文件原样，绝不会用新骨架覆盖已有指针。
- 记忆常含机器本地细节，存储目录应当不进版本库；`engramory_init` 会在存储内写入
  `.gitignore`。

## 许可

MIT，见 `LICENSE`（沿用上游 `tinqiao-oss/engramory`）。

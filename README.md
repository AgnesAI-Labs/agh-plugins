# agh-pentest

渗透测试闭环插件（Agnes 社区插件，`native_plugin` 路线）。把一次授权渗透测试拆成
「提议 → 决策 → 执行」闭环：决策 agent 用 `pentest_add_*` 记录目标、意图、事实、漏洞与资产，
执行子 agent 只用 `pentest_submit` 把已确认结果写回指定父 intent，最后用 `pentest_report`
产出含可复现步骤与资产图的报告。

## 工具

| 工具 | 作用 | 读/写 |
| --- | --- | --- |
| `pentest_add_goal` | 写入目标、目的与授权声明；重置本会话探索图 | 写（破坏性） |
| `pentest_add_intent` | 记录意图节点（spawns / derived_from 锚定） | 写 |
| `pentest_add_fact` | 记录由意图产出的事实（yields 边） | 写 |
| `pentest_add_finding` | 记录由意图证明的漏洞（proves 边，必须有复现步骤） | 写 |
| `pentest_add_asset` | 记录资产并可挂父资产（parent 边） | 写 |
| `pentest_submit` | 子 agent 向父 intent 提交事实 / 资产 / 漏洞 | 写 |
| `pentest_state` | 读取目标、计数与简短列表 | 只读 |
| `pentest_graph` | 导出完整探索图 JSON | 只读 |
| `pentest_report` | 生成 Markdown 报告 | 只读 |

附带技能 `pentest-engagement`（`SKILL.md`）承载完整中文协议：链路结构、委派纪律、
异步委派、漏洞必须有可复现步骤、以及禁止偏离授权范围。

## 状态存储

上游用一个宿主侧 storage domain 保存节点与边；社区插件面没有该能力，因此本插件自带
按会话隔离的 JSON 存储：

- 位置：插件自有数据目录（`AGH_PENTEST_DATA_DIR`，缺省为系统临时目录下的
  `agh-pentest-store/`）中的 `<session>.json`；不读取、不写入 AGH 安装目录；
- 写入：先写临时文件再 `rename`，保证原子性；
- 落盘失败时降级为进程内存储，工具结果会附一句可读提示，不会静默丢数据。

节点 id 内嵌会话标签（如 `intent-4f2a1c-1`），因此子 agent 用 `pentest_submit` 时可直接
按 `intentId` 反查父会话，无需宿主提供会话树接口。

## 与上游的差异

- 宿主 storage domain / session projection / system prompt 段，分别映射为「自带 JSON 存储」
  「工具返回值」「打包技能正文」。不注册 projection，也不注入系统提示词段。
- 上游的 invariant 包对「节点必须挂在同会话记录上」的约束，在写入路径内联实现：
  goal 必须先存在；intent 必须锚定当前 goal 或已记录事实；fact / finding 必须引用本会话 intent；
  finding 必须有至少一条可复现步骤；资产父节点与受影响资产必须已存在。
- `pentest_add_goal` 会重置本会话已有探索图，这一行为按破坏性工具标注。

## 许可

MIT。见 `LICENSE`。

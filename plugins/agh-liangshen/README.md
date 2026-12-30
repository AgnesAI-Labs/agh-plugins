# agh-liangshen · 梁神模式（Anchored Standard）

把「锚定工作纪律」搬进 Agnes：事实台账、一行工作上下文、R5 派发简报，以及 R0–R9 派发规则技能。
源自 npm 上的梁神模式插件 0.4.45（Apache-2.0，作者 linxin666）。

## 为什么不是逐行照搬

上游是**宿主预设**：它在宿主提示装配阶段注入最小人格、派发规则、工具目录与工作上下文，并附加一个
客户端拨杆与设置卡。它依赖的宿主接口（提示装配钩子、工具线格式折叠 `ptc`/`native`、高扇出工具族
分页、Agent Teams 自动启动、客户端插槽）在本宿主上没有等价接口。因此本插件只移植**已经具备独立
确定性逻辑**的部分，并把它们做成真实可用的工具与技能，而不是伪装成能改变宿主行为。

| 上游能力 | 本插件处理 |
| --- | --- |
| 事实台账 `fact_register` | `liangshen_fact_register` + `liangshen_fact_list`：按会话落盘，≤160 字符/条、≤12 条、按 tag 或原文撤销 |
| 工作上下文投影 | `liangshen_working_context`：事实行 + 预设开关压成一行；同时注册同名 projection |
| 派发纪律 R0–R9 | `liangshen-anchored-standard` 技能正文（规则原文附录，未改写） |
| R5 紧凑增量简报 | `liangshen_dispatch_brief`：六槽位生成，缺项点名 |
| 设置卡（presentation/dispatcher/planApprovalGate…） | `liangshen_settings`：读写 `AGH_HOME/liangshen/config.json` |
| 工具分页、线格式折叠、Agent Teams 自动启动、提示预测/增强 | 不移植（宿主无对应接口），仅在 README 与 `liangshen_settings` 的描述里如实标注 |

## 工具

- `liangshen_fact_register`：`{ fact?, tag?, revoke? }` — 钉住或撤销一条事实。
- `liangshen_fact_list`：`{ tag? }` — Markdown 表格列出已钉事实。
- `liangshen_working_context`：`{}` — 一行工作上下文。
- `liangshen_dispatch_brief`：`{ goal, boundary, acceptance, evidence, sourcePointers?, constraints?, overrides? }` — R5 简报。
- `liangshen_settings`：`{ action: "get"|"set", ...开关 }` — 预设开关读写。

## 状态位置

- `AGH_HOME/liangshen/ledger/<session>.json` — 会话事实台账（纯 JSON，可直接检查或备份）。
- `AGH_HOME/liangshen/config.json` — 预设开关。
- 可用 `AGH_LIANGSHEN_DATA_DIR` 覆盖根目录。落盘失败时工具结果会如实说明「仅本进程有效」。

## 使用示例

```
liangshen_fact_register { "fact": "用户要求 TypeScript strict，禁用 any", "tag": "constraints" }
liangshen_dispatch_brief {
  "goal": "给登录接口加限流",
  "sourcePointers": "src/auth/login.ts, src/auth/login.test.ts",
  "boundary": "仅 src/auth/**，不改数据库 schema 与接口契约",
  "acceptance": "单 IP 300 次/分钟，超出返回 429 且响应体保持不变，附单测",
  "evidence": "测试输出 + 一次触发 429 的 curl 记录"
}
```

## 许可

Apache-2.0，见 `LICENSE`。派发规则原文取自上游 `presets/liangshen/dispatcher-rules.mjs`（该模块导出的
规则文本，连同上游的 Standing Subagent Contract / Report Protocol / Anti-Patterns 段落一并保留）；
上游在同文件的 provenance 记录里标注它继承自 eddyskywalker 的 chatgpt-subscription 0.72.0，并逐条记录了
后续增补、删减与更正及理由。

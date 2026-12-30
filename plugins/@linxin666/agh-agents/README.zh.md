# Agnes Harness Agent 小队

可复用的编队定义：一支小队包含一个 Lead 运行时和一组队员；每名队员带自己的简报、权限、模型固定参数与推理强度。定义保存在本地账本；Lead 把整支小队读成一份名册；队员以自己的简报原文开头；一次编队操作可以被规划、闸控、汇报并按真实测试目标结算。

## 功能

- **小队账本**：小队、队员、编队操作、运行记录与 harness 配置以 JSON 保存在 harness 主目录（`$AGH_HOME/agent-squads/ledger.json`，未设置时为 `~/.agh/agent-squads/ledger.json`），结构版本 2。每次写入先写临时文件再改名，崩溃不会截断账本；文件损坏时按名称报错并保持原样。
- **权限**：队员固定参数只能是 `read-only`、`workspace-write` 或 `danger-full-access`；创建与更新时其他取值一律拒绝。
- **harness 配置**：外部 CLI agent（`claude-code`、`codex`、`kimi-code`、`antigravity`）可保存为配置，含 local 或 ssh 传输、`auto` 或 `manual` 权限模式、可选命令、模型、参数、工作目录与非敏感环境变量。队员或 Lead 只能引用存在且启用的配置，被引用的配置不能删除。
- **名册与委派文本**：`squads_roster` 输出 Lead 读到的内容——小队、目标、每名队员一行（运行时、固定参数、委派 target、完整简报）与委派约定；`squads_delegation_plan` 返回队员启动文本与启动合约。
- **运行与委派**：`squads_run_member`、`squads_run_squad`、`agents_delegate` 解析目标、以简报原文开头写提示，并把运行记录为 `awaiting-launch` 阶段的启动合约。harness 队员或 harness Lead 会真正执行已启用的 CLI 配置，并结算为 settled 或 failed；宿主会话无法由本插件 API 启动，这类运行保留启动合约并可用 `squads_settle_run` 结算。
- **编队操作**：`squad_formation_plan` 生成 relay、pincer、race、cover 的槽位、编号步骤、异构评审规则、目标与简报闸门；`squad_formation_step` 领取槽位、汇报、累计返工、记录经验并支持暂停；`squad_formation_debrief` 真实执行目标并结算；`squad_formation_status` 读取以上全部。
- **五个内置技能**：`agent-squads` 说明简报、固定参数、委派与编队闸门；`formation-relay`、`formation-pincer`、`formation-race`、`formation-cover` 分别说明对应编队的闸门、区域归属、分支与返工规则。
- **状态槽位**：`status.line` 显示小队数量、进行中的编队与待启动的运行。

## 工具

| 工具 | 输入 | 结果 |
| --- | --- | --- |
| `squads_catalog` | `{}` | 账本、权限、适配器、编队、harness 配置、上限 |
| `squads_list` | `{}` | 全部小队与紧凑名册、委派 target |
| `squads_read` | `{ squadId }` | 完整定义，含简报 |
| `squads_create` | `{ name, description?, workspace?, leadPreset?, leadHarness?, members? }` | 已保存的小队 |
| `squads_update` | `{ squadId, ...字段 }` | 已保存的小队 |
| `squads_delete` | `{ squadId, confirm: true }` | 删除内容 |
| `squad_member_add` | `{ squadId, name, runtime?, harness?, preset?, permission?, model?, reasoningEffort?, brief? }` | 队员与小队 |
| `squad_member_update` | `{ squadId, memberId, ...字段 }` | 更新后的队员与小队 |
| `squad_member_remove` | `{ squadId, memberId, confirm: true }` | 移除内容 |
| `squads_roster` | `{ squadId, goal? }` | Lead 读到的名册文本 |
| `squads_delegation_plan` | `{ squadId, memberId, task, name? }` | 队员启动文本与启动合约 |
| `squads_run_member` | `{ squadId, memberId, firstMessage? }` | 运行记录与启动合约 |
| `squads_run_squad` | `{ squadId, goal? }` | 运行记录、名册与 Lead 启动合约 |
| `agents_delegate` | `{ target, prompt, name?, description? }` | `{ kind: "activation", name }`：harness 目标真实执行并返回输出，宿主成员返回启动合约 |
| `squads_runs` | `{ squadId?, kind?, phase?, limit? }` | 运行历史（成员、整队、委派），含阶段、退出码与输出末尾 |
| `squads_settle_run` | `{ runId, outcome, summary? }` | 结算调用方启动的运行，清理待启动计数 |
| `squad_formation_plan` | `{ formation, task, squadId?, candidates?, engineerTargets?, engineerCount?, reviewerTarget?, scoutTarget?, areas?, objectives?, cwd?, confirmBriefing?, maxRework?, timeoutMs? }` | 操作、名册与当前允许的槽位 |
| `squad_formation_status` | `{ operationId? }` | 单个操作，或预设与最近操作 |
| `squad_formation_step` | `{ operationId, action?, slotKeys?, reports?, text?, target? }` | 已领取槽位或推进后的操作 |
| `squad_formation_debrief` | `{ operationId, signoff?, cwd?, timeoutMs? }` | 判定、目标结果与阶段 |
| `harness_profiles` | `{}` | 适配器、权限模式与全部配置 |
| `harness_profile_add` | `{ name, adapter, transport?, sshHost?, permissions?, command?, model?, args?, env?, cwd?, description?, timeoutMs? }` | 已保存配置 |
| `harness_profile_update` | `{ profileId, ...字段, enabled? }` | 更新后的配置 |
| `harness_profile_remove` | `{ profileId, confirm: true }` | 删除内容；仍被引用时拒绝 |

编辑时传入的字段替换原值，`null` 清除，未传的字段保持不变。删除小队、移除队员、删除配置必须带 `confirm: true`。

## 编队生命周期

`briefing`（仅 scout 槽位可领取）→ `start-briefing` → `battle`（当前步骤每个任务都成功才推进；失败槽位可在 `maxRework` 内返工并留下经验）→ `squad_formation_debrief` → 全部目标退出码为 0 才 `won`，否则停留在 `battle` 并记录失败输出。`pause`、`resume`、`end` 随时可用。

## 仍由调用方负责

harness 队员与 harness Lead 会真正执行：插件以一次性方式启动已启用的 CLI 配置，把提示写入标准输入、应用超时并记录输出末尾，运行会结算为 settled 或 failed。宿主会话无法由本插件 API 启动，因此宿主队员保留启动合约交给调用方执行。本包只在两处执行进程：一是队员或 Lead（或 `agents_delegate` 目标）指定的 harness 配置，以一次性方式启动，提示写入标准输入、参数原样传递且不经 shell；二是结算时的测试目标，它在工作区根目录内通过 shell 运行，拒绝目录逃逸并受超时限制。

UI：本包附带一个 AGH Web 面板（`client/agnes.client.json` 与 `client/client.js`，主页入口 "Agent squads"），读取只读服务 `agents.squads`，渲染小队与队员固定参数、最近编队的阶段与步骤进度、最近运行的阶段与退出码，另有 `status.line` 槽位显示实时数量。上游那些打开单个会话的页面、实时转录与 `@` 唤醒不在本包内，因为面板不读取会话运行时。

## 账本格式

```json
{
  "version": 2,
  "squads": [
    {
      "id": "sq_...",
      "name": "audit-squad",
      "workspace": "/srv/app",
      "leadPreset": "lead",
      "createdAt": 0,
      "updatedAt": 0,
      "members": [
        { "id": "mb_...", "squadId": "sq_...", "name": "reviewer", "runtime": "host",
          "permission": "read-only", "brief": "评审改动并给出结论。" }
      ]
    }
  ],
  "operations": [],
  "runs": [],
  "harnessProfiles": []
}
```

## 许可

Apache-2.0。

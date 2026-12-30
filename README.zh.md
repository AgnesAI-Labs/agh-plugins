# Agnes Harness Agent 小队

可复用的编队定义：一支小队包含一个 Lead 运行时和一组队员；每名队员带自己的简报、权限、模型固定参数与推理强度。定义保存在本地账本，Lead 把整支小队读成一份名册，每名队员以自己的简报原文开头。

## 功能

- **小队账本**：小队与队员以 JSON 保存在 harness 主目录（`$AGH_HOME/agent-squads/ledger.json`，未设置该变量时为 `~/.agh/agent-squads/ledger.json`）。每次写入都先写临时文件再改名，崩溃不会截断账本；文件损坏时按名称报错并保持原样。
- **定义工具**：`squads_catalog`、`squads_list`、`squads_read`、`squads_create`、`squads_update`、`squads_delete`、`squad_member_add`、`squad_member_update`、`squad_member_remove`。
- **名册生成**：`squads_roster` 输出 Lead 读到的内容——小队、目标、每名队员一行（运行时、固定参数、委派 target、完整简报），以及委派约定。简报从不被压缩成摘要。
- **队员启动文本**：`squads_delegation_plan` 返回队员开头收到的文本——简报原文加任务——以及要发起的 subagent 调用。
- **编队计划**：`squads_formation_plan` 把一个任务展开为 `relay`、`pincer`、`race`、`cover` 四种编号步骤，`squads_formation_status` 读取已记录的操作。候选允许时评审者优先选与第一位工程师 agent 不同的成员，不能做到时如实报告 `reviewerHeterogeneous` 与 `reviewerSeparateMember`。
- **内置技能**：`agent-squads` 说明如何写出经得起委派的简报、哪些固定参数是诚实的，以及如何执行一次编队。

## 工具

| 工具 | 输入 | 结果 |
| --- | --- | --- |
| `squads_catalog` | `{}` | 账本位置、权限名、编队预设、上限 |
| `squads_list` | `{}` | 全部小队及紧凑名册与委派 target |
| `squads_read` | `{ squadId }` | 完整定义，含简报 |
| `squads_create` | `{ name, description?, workspace?, leadPreset?, leadHarness?, members? }` | 已保存的小队 |
| `squads_update` | `{ squadId, name?, description?, workspace?, leadPreset?, leadHarness? }` | 已保存的小队 |
| `squads_delete` | `{ squadId, confirm: true }` | 删除内容 |
| `squad_member_add` | `{ squadId, name, runtime?, harness?, preset?, permission?, model?, reasoningEffort?, brief? }` | 队员与小队 |
| `squad_member_update` | `{ squadId, memberId, ...字段 }` | 更新后的队员与小队 |
| `squad_member_remove` | `{ squadId, memberId, confirm: true }` | 移除内容 |
| `squads_roster` | `{ squadId, goal? }` | Lead 读到的名册文本 |
| `squads_delegation_plan` | `{ squadId, memberId, task, name? }` | 队员启动文本与 subagent 调用 |
| `squads_formation_plan` | `{ formation, task, squadId?, candidates?, reviewerTarget?, areas? }` | 已记录的操作与步骤 |
| `squads_formation_status` | `{ operationId? }` | 单个操作，或最近若干操作 |
| `squads_runs` | `{ runId?, status?, limit? }` | 运行记录，最新在前 |
| `squads_run_settle` | `{ runId, status, note? }` | 已结算的运行 |
| `squads_catalog_set` | `{ presets?, models?, workspaces?, replace? }` | 已登记的部署目录 |
| `squads_run_member` | `{ squadId, memberId, firstMessage?, cwd?, timeoutMs? }` | 运行记录与启动文本 |
| `squads_run_squad` | `{ squadId, goal?, firstMessage? }` | 小队运行、Lead 名册与启动文本 |
| `agents_delegate` | `{ target, prompt, name?, description? }` | 委派 target 与运行 id |
| `squad_formation_step` | `{ operationId, action, slotKeys?, reports?, text?, target?, lost?, answer? }` | 推进后的操作 |
| `squad_formation_debrief` | `{ operationId, signoff?, timeoutMs? }` | 目标退出码、截断输出与教训 |

编辑时传入的字段替换原值，`null` 清除该字段，未传的字段保持不变。删除小队或移除队员必须带 `confirm: true`。

## 本版本不做的事

本插件提供 tools、skills 与一个浏览器插槽，但没有会话运行时：宿主队员与会话无法由本包直接开启，这类运行记录为 `awaiting-session` 并可用 `squads_run_settle` 结算。绑定 CLI harness 的队员与 Lead 会真正执行一次 CLI（`lib/harness-run.mjs`），按退出码结算；`squad_formation_debrief` 也会在工作区内真实执行目标命令。

harness 档案来自 `<AGH_HOME>/agent-squads/harnesses.json`，目录只暴露 id、名称、适配器与描述，绝不输出 profile 的环境变量；ssh 传输的档案会被拒绝（`harness-ssh-unavailable`），不会在本机静默执行；`squads_catalog_set` 登记的部署目录（预设、模型与推理档位、工作区）会被 `squads_catalog` 报告，并用于拒绝未知的固定参数；没有目录时工具会明确说明，而不是编造选项。

编队的 `briefing` 阶段只有在存在人工批准记录 `<AGH_HOME>/agent-squads/briefing/<askId>.json` 时才允许推进；`paused` 拒绝占用步骤；`squad_formation_debrief` 拒绝绝对路径、`..` 与符号链接逃逸，且只有全部目标退出 0 才算完成。调用方传入的 `skills` 会真正落到 `<AGH_HOME>/agent-squads/private-skills/<name>/SKILL.md` 并作为 `privateSkills` 返回，非法名称或空内容会被拒绝。预算花费报告为不可测，绝不伪造。浏览器端通过 `agnes.clientDescriptors` 声明，是可用键盘操作的命令面板；它不直接读账本，因为包内 UI 代码没有宿主读取接口。唯一没有等价物的上游行为是把权限固定到已启动的会话：队员继承调用方权限。

## 账本格式

```json
{
  "version": 1,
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
  "operations": []
}
```

## 许可

Apache-2.0。

# Harness Engineering（AGH 社区插件）

把 “Learn Harness Engineering” 的 `harness-creator` 方法论打包为 AGH 社区插件：在会话中注册 `harness-creator` 技能，用五个子系统让编码智能体在同一套骨架下启动、验证和交接。

## 组成

| 表面 | 名称 | 说明 |
|---|---|---|
| skill | `harness-creator` | 五个子系统方法论（指令、状态、验证、范围、生命周期），附 7 篇 references 与 5 个骨架模板 |

技能目录结构：

```text
skills/harness-creator/
  SKILL.md                       # 方法论与工作流
  references/*.md                # 按需加载的七篇模式参考
  templates/agents.md            # AGENTS.md / CLAUDE.md 模板
  templates/feature-list.json    # 功能状态模板（含 schema）
  templates/progress.md
  templates/session-handoff.md
```

技能只读取包内文件并给出骨架内容与验证命令，不写入目标项目、不访问网络；是否落盘、是否覆盖已有文件由使用者决定。

## 使用

安装并激活插件后，在会话中提出「给这个仓库做一套 agent 骨架」或「评估现有 AGENTS.md/feature_list.json 是否够用」，技能会按五子系统给出：

- 需要补齐的产物（`AGENTS.md`/`CLAUDE.md`、`feature_list.json`、`progress.md`、`init.sh`、`session-handoff.md`）
- 每个子系统的得分与最低分项
- 优先的 2-3 项改动

## 来源与许可

源自 `walkinglabs/learn-harness-engineering` 仓库的 `harness-creator` 技能（MIT 许可）。来源快照未做修改，原始脚本改为技能内的模板与命令说明。

# StudyMate 学习技能包（AGH）

上游 `@yunmiao/studymate` 是一套面向学习的技能集合：一个总控技能把「学习工作区」里的共享记忆、
科目、三档进度与误解记录读起来，再按需要路由到课程设计、课件设计、讲解、出题、验收、资料收集、
采图与档案维护等角色技能。

本包是它在 AGH 上的技能面移植：`index.mjs` 在 `apply` 里读 `skills/<name>/SKILL.md`，把 12 份
技能登记到 `ctx.skills`。技能正文与上游一致，中文原文保留。

## 登记的技能

| 技能 | 作用 |
| --- | --- |
| `learning-system` | 总控：开场恢复学习状态，路由到角色技能 |
| `learning-discovery` | 学生不知道学什么时的方向探索协议 |
| `curriculum-designer` | 课程设计：生成/调整课程 DAG 与课型 |
| `lesson-design` | 课件设计规范：着眼点、贯穿线索、复用与骨架 |
| `learning-coach` | 讲解角色：把一个节点写成课件内容 |
| `layered-practice` | 题目规范：四层、四种题型、判分轨 |
| `practice-evaluator` | 题目与实验课验收 |
| `evidence-check` | 实验课验收协议（以可运行证据为准） |
| `resource-scout` | 资料收集：权威教材与官方文档 |
| `image-scout` | 采图：抓图、过滤、命名、写图片库索引 |
| `record-keeping` | 档案维护：学习状态怎么读写 |
| `local-qa` | 局部提问与答疑规范 |

## 已知范围

上游还带一组原生工具（工作区摘要、四个校验器、两个改写工具、导出、链接核验，以及任务域与
实验域工具）和阅读端路由。它们依赖宿主侧的工作区 vault、schema 运行时与任务模型，本包不注册，
技能正文里提到的工具调用在纯技能环境下需要按文件工作流手工完成。

## 许可

MIT，与上游一致。

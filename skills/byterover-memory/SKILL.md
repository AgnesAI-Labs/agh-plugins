---
name: byterover-memory
description: 用 ByteRover 本地知识树跨会话保留结论：先确认知识目录，再查询已有记忆，最后把新结论归档。
---

# ByteRover 记忆归档

ByteRover 把长期记忆放在本机的分层知识目录里，通过 `brv` CLI 访问。本插件暴露三个动作，分别对应 `brv status --format json`、`brv query` 与 `brv curate`。

## 何时使用

- 用户提到「上次的结论」「之前定过的约定」「项目里的既有决策」，而当前上下文没有这部分信息时，先用 `byterover_query` 检索。
- 一轮工作产出了值得跨会话复用的结论（接口约定、踩坑原因、验收口径、关键路径）时，用 `byterover_curate` 归档。
- 归档前不确定写到哪个目录，先调用 `byterover_knowledge_dir`，它只解析路径，不写文件。

## 步骤

1. 需要确认环境是否可用时调用 `byterover_status`。返回 `healthy: false` 时，把 `error` 原文转述给用户，并提示安装 `byterover-cli` 或调整环境变量 `AGH_BYTEROVER_CLI_PATH`。
2. 查询使用自然语言问题，例如「支付回调的重试策略是什么」；不要一次塞入大段日志。
3. 归档内容写成自包含的一段话：背景 + 结论 + 生效范围。过长的内容先摘要。
4. 归档完成后不要立刻再次查询验证，`brv curate` 是异步抽取，索引可能稍后才就绪。

## 约定

- `byterover_curate` 会写本机知识目录，属于破坏性操作；同一目录不要并发写入。
- 查询超时默认 10 秒，归档默认 120 秒；批量归档请拆分多次调用。
- 云同步凭据通过环境变量 `BRV_API_KEY` 注入，不要在归档内容里粘贴密钥。
- `brv` 未安装时工具返回可读错误文本，不要反复重试同一调用。

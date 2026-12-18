---
name: agent-event-speech
description: Agent 口播文案规范：按 thinking/success/error/permission/question 五类挑选短句，并把自定义文案校验成单行、1-140 字符、无代码/URL/路径/密钥的安全文本。
---

# Agent 口播文案规范

面向把 Agent 状态说给用户听的场合：钩子提示、进度气泡、权限询问、失败反馈。目标是「短、稳、不泄露细节」。

## 五个类别怎么用

| 类别 | 什么时候用 | 池内示例 |
| --- | --- | --- |
| `thinking` | 开始处理、还在推理或取数据 | Thinking it through / Let me check / On it |
| `success` | 动作确实成功落盘 | Done / That worked / All set |
| `error` | 动作失败但还能重试 | Something failed / Needs another look / Hit a snag |
| `permission` | 需要用户授权才能继续 | Approval needed |
| `question` | 需要用户补充信息 | Question for you / Quick question / Need your input |

选择文案用 `agent_events_pick_speech`：只传 `category` 就是随机取一条；传 `index` 可复现指定的那条（例如回归测试里固定第 0 条）。池子内容随时可以用 `agent_events_list_speech_pools` 查，不要凭记忆引用。

## 自定义文案必须先校验

自己写句子时，先过 `agent_events_validate_speech`，规则与上游一致：

1. 长度 1-140 字符。
2. 必须单行，不出现回车或换行。
3. 不能像代码：反引号、`function` / `const` / `let` / `var` / `class` / `import` / `export` 关键字，以及花括号、分号。
4. 不能含 URL（`http://`、`https://`、`www.`）。
5. 不能含文件路径（斜杠开头的片段、盘符路径、`~` 或 `../`）。
6. 不能含密钥赋值（`api_key=`、`secret:`、`password=`、`token:` 等）。

校验工具会一次列出全部违规原因，改完再回来跑一遍，不要逐条猜。

## 常见改法

- 失败信息不要说「读取 /Users/x/project/config.json 失败」，说「配置读取失败，稍后重试」。
- 需要用户决策时，问题本身放在正式回复里，口播只保留「Need your input」这类中性短句。
- 不要把错误码、堆栈、链接塞进口播；把它们留在工具的结构化结果或日志里。
- 文案是口语短句，首字母大写、结尾不带句号，保持与池内既有条目一致的语气。

## 故障排查

- `INVALID_CATEGORY`：`category` 拼错，只能是五个固定值之一。
- `SPEECH_EMPTY_OR_TOO_LONG`：太短或超过 140 字符，删减细节而不是硬截断。
- `SPEECH_CODE_LIKE` / `SPEECH_MULTILINE`：把代码片段或换行移出文案。
- `SPEECH_URL` / `SPEECH_PATH` / `SPEECH_SECRET`：去掉链接、路径与密钥字样，改用名词描述「配置文件」「接口地址」。

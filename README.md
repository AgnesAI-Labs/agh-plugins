# Agent 口播文案（@open-pets/agent-events）

把上游 `@open-pets/agent-events` 的「Agent 状态短句池 + 安全校验」转换成 AGH 社区插件。上游是一个 TypeScript 小库，没有宿主入口，这里保留原有文案数据与校验规则，包装成三个工具和一份技能。

## 工具

| 工具 | 作用 |
| --- | --- |
| `agent_events_pick_speech` | 按类别取一条文案并复检；传 `index` 可复现指定条目，不传则随机 |
| `agent_events_validate_speech` | 一次跑完全部安全规则，列出所有违规原因 |
| `agent_events_list_speech_pools` | 列出五个类别与全部文案 |

## 类别

`thinking`、`success`、`error`、`permission`、`question`，各自的文案池与上游一致：

```
thinking   : Thinking it through / Let me check / On it / Working it out
success    : Done / That worked / All set / Nice, finished
error      : Something failed / Needs another look / Hit a snag / Not quite there
permission : Approval needed
question   : Question for you / Quick question / Need your input
```

## 校验规则

`agent_events_validate_speech` 对一条文案同时检查：

- 长度 1-140 字符；
- 单行（不含 `\r` / `\n`）；
- 不含代码特征（反引号、`function`/`const`/`let`/`var`/`class`/`import`/`export`、花括号、分号）；
- 不含 URL；
- 不含文件路径；
- 不含密钥赋值（`api_key` / `secret` / `password` / `token` 后接 `:` 或 `=`）。

全部在本地完成，不联网、不读写文件、不需要任何凭据。

## 安装与试用

```sh
agh plugins pack ./candidate ./agent-events.tgz
agh plugins install ./agent-events.tgz
agh tools --json | grep agent_events
```

## 开发

```sh
node --test test/speech.test.mjs
```

## 许可证

MIT，见 `LICENSE`（与上游一致）。

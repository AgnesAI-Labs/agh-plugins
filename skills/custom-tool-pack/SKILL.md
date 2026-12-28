---
name: custom-tool-pack
description: 编写/调试/打包自定义 ESM/TS 工具包（ext__<pack>__<name>、CLI/API 封装、Hook/台账/变量）；改内置工具或配 MCP 勿用。
---

# 自定义工具包（ADR 0013）

> 完整 `ToolExecContext`、台账字段、7 个 Hook、Git 布局与排错见 `references/api.md`（按需读）。改动后跑 `scripts/validate-pack.mjs <packDir>` 校验。

## 1. 目录与契约
- `~/.pentester/tools/<pack>/`（`packId` `^[a-z0-9][a-z0-9_-]{0,31}$`→`ext_<pack>`；忽略根散文件）。
- 入口 `index.mjs`（或 Node 24 可擦除 `.ts`，禁 `enum`/`namespace`/构造参数属性）；可选 `package.json`（Git 导入强制 `--ignore-scripts`）、`SKILL.md`。
- 工具名 `^[a-z][a-z0-9_]{1,48}$`，注册名 **`ext__<pack>__<name>`**。

```js
export default {
  meta: { name: 'My Pack', description: '...', version: '0.1.0', author: '...', promptHint: '可选≤160字提示', apiVersion: 1 },
  tools: [{
    name: 'scan_target', // -> ext__<pack>__scan_target
    description: '用途/边界/输出',
    parameters: {
      type: 'object', additionalProperties: false, required: ['target'],
      properties: { target: { type: 'string', description: '目标 URL' } },
    },
    timeoutMs: 60_000, // 默认60s/上限600s; render 可选(JSON+32KiB)
    render: (_a, d) => `exit=${d.exitCode} hits=${d.count}`,
    async execute(args, ctx) {
      if (!ctx.taskDirectory) throw new Error('requires active task')
      const dir = await ctx.workDir('scan')
      const r = await ctx.exec('nuclei', ['-u', args.target, '-silent'], { cwd: dir })
      if (r.timedOut) return { ok: false, timedOut: true }
      return { ok: r.exitCode === 0, exitCode: r.exitCode, count: r.stdout.split('\n').filter(Boolean).length }
    },
  }],
  // 可选 hooks(references/api.md): onLoad/onUnload/onAgentStart/onAgentDispose/beforeToolCall/afterToolCall/onToolResult
}
```

## 2. 运行时真相
1. **Worker 回收**：独立 `node:worker_threads`(堆 256MB/新生代 32MB)，空闲 5min 自动 `terminate()`；**内存不持久**，持久数据落 `ctx.workDir(...)`，大输出截断。
2. **`beforeToolCall` 不阻断**：7 Hook 跑 `try/catch`+10s 隔离且在 `deny`/`guard` 后，抛错只记 warn；**拒检参数/目标须在 `execute()` 内 `throw` 或返错**。
3. **`ctx.exec()` 不抛非零错**：`execFile` 禁 shell(隔离 `TMPDIR`+`signal`)，恒 resolve `{ exitCode, stdout, stderr, timedOut }`，须检 `exitCode`/`timedOut`。
4. **台账与变量**：`workDir()`、`task.readAssets/readFindings/readBlackboard()` 须有 `taskDirectory` 且只读；`ctx.vars.get/has/list()` 实时读变量（含敏感值，`list()` 仅元数据）。
5. **严格 Schema**：无参须 `{ type: 'object', properties: {} }`；`required` 仅对象级且键在 `properties` 内(禁 `required: true`)。
6. **最小开销**：不用勿声明 `onToolResult`；`meta.promptHint` ≤160字按受众注入；新包默认不授权，双受众独立勾选。

## 3. 验证
1. `node <skill-dir>/scripts/validate-pack.mjs <packDir>`(仓库加 `--repo`)。
2. **Agent 预设→工具包→重载**「已就绪」→ 预设勾选实测 `ext__<pack>__<tool>`。

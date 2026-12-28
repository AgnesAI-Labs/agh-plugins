# Custom ToolPack API, Hooks, Packaging & Troubleshooting

与 `src/host/custom-tools*.ts` 同口径。

## 1. `meta` 与 `ToolExecContext` (`apiVersion: 1`)
- **`meta`**：`{ name, description?, version?, author?, promptHint?, hookTools?, apiVersion?: 1 }`。
  - `promptHint`：单行≤160字（单预设≤1200字、禁控制符），按受众可见性热注入 `systemPrompt`（`OPERATIONAL CONSTRAINTS` 前）。
  - `hookTools`：可选工具名白名单（≤32项，如 `['bash']`），未命中 O(1) 跳过 `onToolResult` 不唤 Worker。
- **`ToolExecContext`**（传 `execute`/`beforeToolCall`/`afterToolCall`，绝不暴露 Cordis `ctx`）：
  - `apiVersion: 1` · `packId`/`presetId`: `string` · `isSubagent`: `boolean` · `workspaceDir?`/`taskDirectory?`: `string|undefined`
  - `signal: AbortSignal`（取消/超时强杀 `ctx.exec`） · `log: { info, warn, error }`（`[ext:<packId>]`）
  - `workDir(subdir?) -> Promise<string>`：建 `<taskDirectory>/work[/<subdir>]`（拒 `../`，无任务目录抛错）
  - `exec(cmd, args?, opts?) -> Promise<{ exitCode, stdout, stderr, timedOut }>`：`execFile`（禁 shell、隔离 `TMPDIR`、透传 `signal`；`opts: { cwd?, env?, timeoutMs?, maxBuffer? }` 默认 `2 MiB`；恒 resolve，须查 `exitCode`/`timedOut`）
  - `task: ToolTaskReaders`（无 `taskDirectory` 抛错） · `vars: { get, has, list }`（实时只读；`get` 含敏感明文，`list` 仅元数据，不入 `process.env`）
- **Lossless JSON & `render`**：剥离对象 `undefined`/函数/Symbol，数组 `undefined`/`NaN`/`Infinity`→`null`，`BigInt`→字符串，`Date`→ISO，`Error`→`{ name, message }`，循环→`"[Circular]"`。`render?(args, clean)` 按 `32,768` 字符截断；抛错回退 JSON 并记 warn。

## 2. 只读台账（`ctx.task`）
- `readAssets()` → `{ targets, events, truncated, malformed }`；`targets[i]`: `{ target:{name,key,roots}, assets:[{id,target,type,value,parent,source,command?,session?,screenshot?,firstSeen,lastSeen}] }`
- `readFindings()` → `{ findings, skipped, truncated, malformed }`；`findings[i]`: `{ id,title,location,severity,command,poc,expectedOutcome,evidencePath,screenshot,reviewScreenshots,httpExchanges,detail,impact,remediation,intentId,status,reason }`
- `readBlackboard()` → `{ goals, intents, facts, hints, config, counts, skipped, empty, truncated, malformed }`；`goals`: `{id,parentId?,title,criteria,status}`，`intents`: `{id,goalId?,title,detail,kind,priority,status,owner?,blockedBy,derivedFrom,anchors}`，`facts`: `{id,kind,title,summary,status,confidence,intentId?,anchors,tags}`

## 3. 7 个受控 Hook（`hooks`）
独立 Worker、预设隔离、`try/catch` + **10s 超时**（抛错记 warn）：
- `onLoad({ apiVersion:1, packId, presetId, packDir, log, vars })`：挂载/重建触发，可返清理函数；声明则立即启 Worker。
- `onUnload()`：卸载/重载/销毁触发（先 `onLoad` 清理再 `onUnload`）。
- `onAgentStart(info)` / `onAgentDispose(info)`：`{ agentId, presetId, isSubagent }`。
- `beforeToolCall(call, ctx)`：`call={ toolName, qualifiedName, args }`；在 `deny`/`guard` 放行后触发，**不可阻断**（拒检写 `execute()`）。
- `afterToolCall(call, { ok, value?, error?, durationMs }, ctx)`：本包工具结束后触发。
- `onToolResult({ toolName, presetId, agentId?, isSubagent, isError, arguments, value? })`：旁路观察（配 `meta.hookTools`）；可返 `{ note?: string }`（单行≤240字/非阻塞）追加提示文本块，不改原输出、不阻断。

## 4. `.ts`、依赖与 Git 仓库
- **Node 24 `.ts`**：仅可擦除类型；禁 `enum`/`namespace`/构造参数属性及省扩展名导入。热重载重建 Worker 刷新子模块。
- **依赖与 Git**：`package.json` 仅 `dependencies`；Git 导入 `npm install --omit=dev --ignore-scripts --no-audit --no-fund`。单包根 `index.{mjs,ts}`（`packId` 去 `pentester-tool-`/`pentester-tool-`），多包 `tools/<pack>/` 或 `<pack>/`，禁顶层副作用，安装写 `.source.json`。

## 5. 报错速查
- `must not use boolean required` → 改对象级 `required: ['x']`；`required names unknown property` → 对齐 `properties`；`parameters must declare...` → 无参补 `properties: {}`
- `tools[i].name must match` → 小写字母开头下划线名；`meta.promptHint exceeds max length` → 单行 ≤160 字无控制符
- 看不到 `ext__*` → 检查目标预设主/子代理双受众勾选；缓存丢失 → Worker 空闲 5min 回收，持久写 `ctx.workDir(...)`；`beforeToolCall` 抛错不阻断 → 移入 `execute()`

# 工作台开发规范（AGH）

工作台是一个 AGH 插件包：先满足 AGH 插件合同，再向工作台贡献业务界面与工具。

## 包合同

- `package.json` 设 `"type": "module"`、`"exports": "./index.mjs"`；
- `agnes.plugins[0]` 声明命名导出（如 `main`）、`apiRange: "^5.0.0"`，并在 `inject` 中列出实际使用的 surfaces（`tools`、`skills`、`slots` 等）；
- `engines.agh` 写 `">=0.1.0 <0.2.0"`，`agnes.provides` 与实际注册的 surfaces 一致；
- 许可证使用任务源清单声明的 SPDX 标识。

## 能力

- 工具：`ctx.tools.register`，参数用 TypeBox 对象 schema，`meta` 四个布尔字段齐全，返回值固定为 `{ content: [{ type: "text", text }] }`；
- 技能：`ctx.skills.register({ name, description, body })`，`body` 在 `apply` 内用 `readFileSync` 从包内读取；
- 界面：通过 `agnes.clientDescriptors` 与 `ctx.slots.register('<slot>', component)` 贡献面板，浏览器模块用 ESM，不依赖全局对象。

## 自测

先跑 `agh plugins pack`，再在隔离 `AGH_HOME` 中安装、查询包状态与工具清单，确认新增工具可调用；工作台界面在信任并启用后检查渲染与错误态。失败时区分包合同、运行时与宿主能力三类原因。

# OpenCode OpenPets integration

AGH 社区插件，移植自 `npm:@open-pets/opencode@5.0.0`（MIT，OpenPetsHQ/openpets）。
把 OpenPets 接入 OpenCode 编辑器所需的配置逻辑做成可审查的工具：写入 `openpets`
本地 MCP 服务器条目、托管指令块与 `@open-pets/opencode` 插件条目，并提供状态分类
和移除。

## 工具

| 工具 | 写入 | 作用 |
| --- | --- | --- |
| `opencode_status` | 否 | 解析项目或全局 OpenCode 配置，分类 `mcp.openpets`、`instructions[]`、`plugin[]` 为 `installed` / `not_installed` / `needs_update` / `custom` / `conflict`。 |
| `opencode_entry_preview` | 否 | 生成将要写入的 MCP 条目、插件条目、指令文件路径与托管指令块文本。 |
| `opencode_setup_preview` | 否 | 返回完整的 JSONC 结果文本与指令文件文本，附带当前状态；自定义或冲突条目会拒绝。 |
| `opencode_setup_apply` | 是 | 原子写入配置与指令文件，先备份；每次写入 0600，目录 0700。 |
| `opencode_remove` | 是 | 只移除被识别为托管的条目，保留自定义条目。 |

## 作用域

- 项目：需要绝对 `projectDir`。候选配置文件为 `opencode.json`、`opencode.jsonc`、
  `.opencode/opencode.json`、`.opencode/opencode.jsonc`，新建时使用
  `.opencode/opencode.jsonc`；指令文件为 `.opencode/openpets.md`。
- 全局：`$OPENCODE_CONFIG_DIR`，否则 `$XDG_CONFIG_HOME/opencode`，否则
  `~/.config/opencode`。候选文件 `config.json`、`opencode.json`、`opencode.jsonc`；
  指令文件为该目录下的 `openpets.md`。

## 写入内容

```jsonc
{
  "mcp": {
    "openpets": {
      "type": "local",
      "command": ["npx", "-y", "@open-pets/cli@5.0.0", "mcp", "--pet", "mochi"],
      "enabled": true
    }
  },
  "instructions": [".opencode/openpets.md"],
  "plugin": [["@open-pets/opencode@5.0.0", { "pet": "mochi" }]]
}
```

只重写 `mcp`、`instructions`、`plugin` 三个顶层键，其余键、注释与顺序保持不变。
指令文件中只维护一个 `<!-- OPENPETS:START -->` … `<!-- OPENPETS:END -->` 块。

## 安全

- 已有文件先复制为 `<file>.openpets-backup-<stamp>.json`，再原子替换。
- 拒绝符号链接、非普通文件、多个配置文件同时含 OpenPets 条目、以及逃出项目根的路径，
  并在消息里给出具体路径。
- 自定义或冲突条目直接失败，不覆盖用户配置。
- JSONC 需符合语法；无法安全就地修改时返回 `unsupported_config` 而不是整文件重排。

## 边界

OpenCode 的 V2 事件订阅、工具钩子与 `@open-pets/client` IPC 宠物运行时属于 OpenCode
宿主能力，本插件不复刻，也不伪造 `openpets_say`、`openpets_react`、`openpets_status`
等由 OpenPets MCP 服务器提供的工具；这些工具在 OpenCode 使用本配置启动后由其自身注册。

## 许可

MIT，见 `LICENSE`。

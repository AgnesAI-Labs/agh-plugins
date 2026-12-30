# Plugin manager update check

English | [中文](#插件管理器更新检查)

An update-check plugin for a plugin list: it decides which installed plugins have a newer release
published by their registry source, whether this runtime may take that release, and what the change does
to the plugin layer. It keeps the same
decision logic and exposes it to an agent as tools plus a bundled Skill.

## Tools

| Tool | Input | Output |
| --- | --- | --- |
| `plugin_update_check` | installed rows (`id`, `version`, `source`), released rows (`id`, `version`, `requires`), `ignored`, `platformScopes`, `runtime` | one row per offered update: `plugin`, `installed`, `latest`, `requires`, `decision` |
| `plugin_layer_diff` | `before` and `after` snapshots (`rows` with `id` and `enabled`, `bundles`) | one row per changed id: `plugin`, `before`, `after` |
| `plugin_runtime_gate` | `requires` range, `runtime` version | one row: `requires`, `runtime`, `verdict` |
| `plugin_lifecycle_status` | none | installed packages: `plugin`, `version`, `source`, `desired`, `actual` |
| `plugin_registry_check` | `ids`, `runtime` | served version and decision: `update`, `up-to-date`, `blocked-runtime`, `unverifiable-runtime`, `platform-managed`, `registry-unreadable` |
| `plugin_update_apply` | `ids`, optional `targets`, `runtime` | per row: `plugin`, `target`, `outcome`, `landed`, `restart` |
| `plugin_restart` | `confirm: restart` | one row: `mode`, `target`, `outcome` |

`plugin_lifecycle_status`, `plugin_registry_check`, `plugin_update_apply` and `plugin_restart` perform the
work themselves: the snapshot comes from the host package status, the served version from the registry,
installs and updates run through the host CLI one row at a time with per-row refusal reasons, and a
restart is dispatched as a detached process group. Platform-owned scopes are excluded unconditionally.

Decisions returned by `plugin_update_check`:

- `update` - a newer release exists and the declared runtime range is satisfied.
- `ignored` - the user asked to skip exactly this offered version; a later release appears again.
- `platform-managed` - the id belongs to a platform-owned scope, so its version is not a bulk update.
- `blocked-runtime` - the release declares a newer runtime than the running one.
- `unverifiable-runtime` - the range or the running version could not be compared. This is not "too old".

A git source and an unchanged version are not listed, matching the original check: only a registry row
with a strictly newer served version becomes an offer. The `requires` cell shows a bare `>=` floor as the
bare version; any other range is shown exactly as declared.

## Behaviour carried over

- The newest served version wins; a row whose version cannot be parsed is reported as skipped, not guessed.
- The runtime gate is fail-closed. An absent or unparsable declaration blocks the update and is reported
  with its own `unverifiable-runtime` decision instead of telling the user to upgrade a runtime that was
  never compared.
- Ordering follows semantic version precedence, including numeric-before-alphanumeric prerelease parts.
- The plugin layer reports a change only when an id moves between `enabled`, `disabled` and
  `uninstalled`; an id no layer mentions is uninstalled, never enabled.
- `plugin_update_check`, `plugin_layer_diff`, `plugin_runtime_gate` and `plugin_lifecycle_status` are read-only and local. `plugin_registry_check` reads the registry, `plugin_update_apply` installs or updates through the host CLI, and `plugin_restart` only acts on a systemd unit it can read from its own cgroup; otherwise it reports the manual command and changes nothing. Ask for approval before those three.

## Client panel

`client/agnes.client.json` declares the client entry, the `plugins.tab` and `plugins.detail.section`
slots, and five client services: `pluginManager.list`, `pluginManager.check`, `pluginManager.update`,
`pluginManager.restart` and `pluginManager.setEnabled`. Registering them on the host uses `query` for
the two read paths and `effect` for update, restart and enablement, so the host's approval gate applies
to every mutating call instead of hiding a write behind a query.

- `plugins.tab` update panel: loads the host snapshot, checks for updates, updates only eligible rows,
  shows the decision per row, offers Restart now as plan-then-confirm (the confirmed call is accepted as
  a boolean or the word restart), and keeps exact-version ignores in this browser (one id plus version).
  Those ignores are sent with every check and the host marks the matching offer `ignored`, so it leaves
  the bulk queue; a newer release than the ignored one is offered again.
- `plugins.tab` builtin-plugins view: read-only browse of installed packages with All/Enabled/Disabled
  counts, a search box, adaptive paging, and an enable/disable switch that writes through
  `pluginManager.setEnabled`.
- `plugins.detail.section`: for the bundle being viewed, a check action, its offered version and
  decision, a single-package update for that bundle, and the list of ignored versions with Restore.

The host resolves the running runtime version itself when a caller sends none, so a release that
declares an `engines.agh` range is compared instead of being reported as unverifiable.

Panel rendering and the service round trip were not observed on this machine, because the installed
host has no web bundle and no headless browser; the client surface is validated by package installation,
client module syntax and the host-side handlers that the tools exercise.

## Install

```sh
agh plugins add <path-to-packed-package.tgz> --yes
```

A tool change takes effect for the session that loads the package. Restart the host if the package
status stays `starting`.

## License

BSD-3-Clause. See [LICENSE](LICENSE).

---

# 插件管理器更新检查

[English](#plugin-manager-update-check) | 中文

面向插件列表的更新检查插件：判断已安装插件是否有仓库提供的新版本、当前运行时能否接受该版本，以及这次变更会如何改动插件层。原包以客户端面板呈现，本包保留同一套判定逻辑，并通过工具与随包技能提供给智能体使用。

## 工具

| 工具 | 输入 | 输出 |
| --- | --- | --- |
| `plugin_update_check` | 已安装行（`id`、`version`、`source`）、仓库行（`id`、`version`、`requires`）、`ignored`、`platformScopes`、`runtime` | 每条候选更新一行：`plugin`、`installed`、`latest`、`requires`、`decision` |
| `plugin_layer_diff` | `before` 与 `after` 快照（`rows` 含 `id` 与 `enabled`，`bundles`） | 每个状态变化的 id 一行：`plugin`、`before`、`after` |
| `plugin_runtime_gate` | `requires` 区间、`runtime` 版本 | 一行：`requires`、`runtime`、`verdict` |
| `plugin_lifecycle_status` | 无 | 已安装包：`plugin`、`version`、`source`、`desired`、`actual` |
| `plugin_registry_check` | `ids`、可选 `installed`、`runtime` | 提供的版本与判定：`update`、`up-to-date`、`not-installed`、`blocked-runtime`、`unverifiable-runtime`、`platform-managed`、`registry-unreadable` |
| `plugin_update_apply` | `ids`、可选 `targets`、`runtime` | 每行：`plugin`、`target`、`outcome`、`landed`、`restart` |
| `plugin_restart` | `confirm: restart` | 一行：`mode`、`target`、`outcome` |

`plugin_update_check` 的判定值：

- `update`：存在更新的版本，且声明的运行时区间已满足。
- `ignored`：用户要求跳过这一具体版本；更晚的版本会再次出现。
- `platform-managed`：该 id 属于平台自有范围，其版本不参与批量更新。
- `blocked-runtime`：该版本声明的运行时高于当前运行时。
- `unverifiable-runtime`：区间或当前运行时无法比较。这不等于“版本太旧”。

git 来源与版本未变化的行不会出现，与原检查一致：只有仓库来源且提供的版本严格更新时才算候选更新。`requires` 列在声明为纯 `>=` 下限时只显示版本号，其他区间原样显示。

## 继承的行为

- 取仓库提供的最新版本；无法解析版本的行计为跳过，不做猜测。
- 运行时门槛默认拒绝：缺失或无法解析的声明会阻止更新，并给出 `unverifiable-runtime`，而不是让用户去升级一个从未比较过的运行时。
- 版本排序遵循语义化版本优先级，预发布标识中数字先于字母。
- 插件层只在 id 于 `enabled`、`disabled`、`uninstalled` 之间移动时报变更；任何层都未提及的 id 视为未安装，绝不当成已启用。
- `plugin_update_check`、`plugin_layer_diff`、`plugin_runtime_gate`、`plugin_lifecycle_status` 只读且本地执行；`plugin_registry_check` 读取仓库，`plugin_update_apply` 通过宿主命令行安装或更新，`plugin_restart` 在能证明启动方式时才重启宿主，这三者需要批准。

## 技能

`plugin-update-audit` 说明工作流：读取已安装快照、读取仓库提供的版本、调用 `plugin_update_check`、报告可用与被拦截的行，并把更新作为单独且需批准的步骤执行。

## 安装

```sh
agh plugins add <path-to-packed-package.tgz> --yes
```

工具变更对加载该包的会话生效；若包状态仍为 `starting`，请重启宿主。

## 许可

BSD-3-Clause，见 [LICENSE](LICENSE)。

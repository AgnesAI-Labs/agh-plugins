# agh-tauri-ui

AGH Web 客户端的桌面设置侧栏外壳，由桌面设置侧栏移植而来。

## 浏览器半侧

- **设置入口**（`sidebar.settings`）：打开设置外壳。
- **设置外壳**（`shell.overlay`）：全屏导航栏，包含返回按钮、按分区标签或 id 搜索的搜索框、按 order 排序的分区、当前分区高亮，以及内容区。
- **可调栏宽**：拖动分隔条或使用“侧栏宽度”分区中的滑块；宽度限制在 264–420 像素，默认 280 像素，关闭后恢复默认。
- **Escape** 关闭外壳；其他客户端模块可派发 `window.dispatchEvent(new CustomEvent('agh:settings:open', { detail: { section: 'general' } }))` 打开指定分区。
- **桌面端设置项**（`settings.general.item`）：设置 → 通用中的说明行，可重新打开外壳，并说明当前主机不可用的桌面集成。

其他客户端模块通过 `settings.section` 槽注册的分区会与内置的“通用 / 侧栏宽度 / 快捷键”一起显示；可渲染的分区组件会被挂载，否则显示说明文字。

## 宿主半侧

两个只读本地工具：

| 工具 | 输入 | 输出 |
| --- | --- | --- |
| `desktop_path_check` | `{ "path": "/data" }` | 绝对且存在的目录返回 `ok`，空或相对路径返回 `invalid-path`，不存在或非目录返回 `not-a-directory` |
| `desktop_settings_resolve` | `sections`、`query`、`activeId`、`railWidth` | 排序后的分区、可见分区、解析后的激活分区（无可见项时为 `null`）、限制后的栏宽 |

`desktop_path_check` 不会打开文件夹窗口。AGH 主机没有桌面壳的文件夹打开通道、新窗口命令、开机自启动开关和快捷键目录，插件会直接说明该限制，而不是模拟这些动作。

插件附带 `desktop-settings-shell` 技能，说明各控件、两个工具及其限制。

## 安装

```
agh plugins add ./agh-tauri-ui-1.0.0.tgz --yes
```

需要 AGH 0.1.x（`apiRange ^5.0.0`）。

## 许可证

MIT。

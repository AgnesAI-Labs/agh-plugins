# agh-pilot

给 AGH 装上眼睛和手：模型看到的是真实屏幕，驱动的是真实鼠标与键盘。仅支持 Windows。

## 工具

| 工具 | 作用 |
| --- | --- |
| `screen_view` | 抓取屏幕并把 PNG 写到会话工作区，返回文件路径与像素几何，同时给出光标、前台窗口与各显示器范围 |
| `desktop_control` | 移动鼠标、单击/双击/右键、拖拽、滚轮、打字、按键、聚焦与列出窗口、读取控件树 |
| `desktop_sequence` | 一次调用跑完一整串动作，最后只看一眼结果 |

坐标契约：传感器（截图）和执行器（点击）都是 per-monitor DPI 感知，所以 PNG 里的一个像素就是一个物理屏幕像素。结果会写明采集尺寸和文件路径；若你看到的副本被缩小，按结果里的换算说明乘回去再传给 `desktop_control`。`desktop_sequence` 的 `dryRun: true` 只校验批次、不碰桌面，因此在没有任何桌面后端的机器上也能先检查计划与每步风险。

## 运行条件

- Windows，且 `powershell.exe` 可用（Windows PowerShell 5.1 即可）。
- 宿主进程需要有权限注入输入；以管理员身份运行的目标窗口无法被普通权限的进程点击。
- 截图保存在会话工作区的 `.agh-pilot/` 目录，按 `captureRetention` 轮转。
- 在非 Windows 主机上，三个工具都会返回一条可读的错误说明，而不是抛出异常。

## 配置

插件行可选的 `config`：

```yaml
captureRetention: 30    # 保存的截图数量
timeoutMs: 20000        # 单次调用的强制终止时限
settleMs: 750           # 自动截图前的等待
stepSettleMs: 120       # 批处理中每一步之间的等待
maxSequenceSteps: 24    # 单次批处理的步数上限
useWorker: true         # 复用一个常驻 PowerShell 进程
rulers: true            # 在截图上画坐标刻度
alwaysSaveFile: true    # 没有附图时也保留 PNG
takeover: true          # 动作期间显示桌面提示环，按 Esc 可中止
takeoverLingerMs: 8000  # 提示环在最后一次动作后保留多久
```

## 风险与中止

`desktop_sequence` 的 `risk` 由模型声明：`low` 直接执行，`medium`/`high`（或任一步骤声明了风险）必须在 `confirm: true` 时才会触碰桌面。`dryRun: true` 只校验并列出计划。`takeover` 开启时，动作期间桌面会出现提示环，按 Esc 会在两步之间停下。

## 许可

MIT © 2026 momasiku

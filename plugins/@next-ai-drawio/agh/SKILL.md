---
name: drawio-live-canvas
description: 用 drawio MCP 服务画 draw.io 图（架构图、流程图、时序图）：先开画布会话，再读现有图，最后改图，并按需截图核对与导出。
---

# Draw.io 画布工作流

这个技能配合 `drawio` MCP 连接使用。连接启用后，画布工具的名字形如
`mcp__drawio__start_session`、`mcp__drawio__edit_diagram`。先调用
`drawio_canvas_status` 确认连接声明与启用状态，再开始画。

## 顺序

1. **开画布会话**：先调用 `start_session`。返回值里有 `Session ID` 和
   `Browser URL`，形如 `http://localhost:<端口>/shell/?mcp=mcp-<会话>`。
   每段对话各自一个画布链接；同一会话里重复调用会返回同一个已存在的画布，
   或恢复那张已保存的图。
2. **先读后写**：改图前先调用 `get_diagram`。返回内容可能很大，只要读你需要的
   那部分节点和连线的 id。
3. **改图**：用 `edit_diagram` 提交增删改操作。优先按 `get_diagram` 给出的 cell
   id 定位；新增节点用简洁的 mermaid 或 draw.io XML 片段即可，不要让整张图重写。
4. **核对**：需要确认排布时调用 `screenshot_diagram`。这要求预览页已经打开，且
   当前模型接受图片输入；纯文本模型收到的是一句说明而不是图片，此时改用
   `get_diagram` 读结构来自检。
5. **交付**：需要文件时用 `export_diagram` 导出（如 svg、png）；需要回到早先版本
   时用 `restore_version`，每次 AI 改动都会留下一个版本。

## 使用预览地址

- 预览地址只对回环主机有效：`localhost`、`127.0.0.1`、`[::1]`，且查询参数
  `mcp=` 上的会话名必须与 `Session ID` 一致。
- 画布面板读取 `canvas` 投影里的地址，在侧栏里用 iframe 打开；投影不可用时把
  `Browser URL` 原文返回给使用者，请在运行该 MCP 服务的同一台电脑的浏览器里打开。
- 远程开会话时不要把回环地址当成可点击的分享链接：它指向使用者自己的电脑。

## 恢复与故障

- MCP 服务重启后旧链接会失效。再调一次 `start_session`，它会恢复那张已保存的图并
  给出新的 `Browser URL`。
- 返回文本里出现 `Session <id> is already active` 时说明画布还活着，继续用同一个
  会话即可，不要重复开新画布。
- 首次调用会由 npx 下载上游 MCP 服务，需要本机 Node.js 18 以上并暂时能访问 npm 源；
  下载失败时工具会给出可读的错误，修好网络后重试。
- 画布工具全部由该 MCP 服务提供；本插件不复制这些工具，也不改写它们的返回内容。

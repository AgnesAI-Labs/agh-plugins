# wallpaper-engine-seasonal

Wallpaper-engine 的季节 / 24 节气 / 中西节日系统，在 AGH 上的原生半边。

## 什么时候用它

- 想知道「现在（或某个时刻）屋檐上该落什么」：季节、节气、节日、农历日期、场景配色与道具。
- 想改季节总开关、节日范围（全部 / 中式 / 西式 / 关闭）、南北半球、预览覆盖。
- 想取随包的 134 张 WebP 屋檐贴图之一，或把它们导出到工作区。

## 工具

| 工具 | 只读 | 作用 |
| --- | --- | --- |
| `seasonal_snapshot` | 是 | 给定时刻与时区解析场景快照；可临时覆盖配置，不写盘 |
| `seasonal_catalog` | 是 | 列出 4 季、24 节气、12 节日与该范围内可用的预览预设 |
| `seasonal_config_read` | 是 | 读已持久化配置并标出默认值 |
| `seasonal_config_save` | 否 | 白名单校验后合并写入配置 |
| `seasonal_row_state` | 是 | 源路由 `seasonal-row-state` 的行信号 |
| `seasonal_assets_list` | 是 | 贴图清单（组 / 节日 / 字节数） |
| `seasonal_asset_read` | 是 | 单张贴图的 base64 + 字节数 + SHA-256 |
| `seasonal_asset_export` | 否 | 把一张白名单贴图写进工作区 |

## 语义（与源实现一致）

- 节气按太阳黄经每 15° 一格；若某个节气边界落在本地日历日内，该日 `isSolarTermDay` 为真（清明等按日节日靠它判定）。
- 节日判定顺序：元旦（恒有，`festivalScope: off` 时也关闭）→ 春节 / 元宵 / 清明 / 端午 / 七夕 / 中秋 / 重阳（`chinese`）→ 情人节 / 复活节 / 万圣夜 / 圣诞（`western`）。
- `hemisphere` 为 `auto` 时按 IANA 时区判定南北半球；南半球季节四季对调，节气 id 不变。
- `festivalScope` 兼容源别名：`solar-only` 归一为 `off`。
- 预览覆盖形如 `season:<id>`、`solar-term:<id>`、`festival:<id>`；越界或与范围不符时按源实现清空，不报错。
- 贴图路径先查清单后拼路径；`..`、绝对路径、未登记名字一律拒绝。

## 安装

```bash
agh plugins add ./agh-plugin-wallpaper-engine-seasonal-1.5.6.tgz --yes
```

依赖宿主提供的 `tools`、`skills` 面与 `store` 能力；配置存在插件档案存储里，不写额外文件。

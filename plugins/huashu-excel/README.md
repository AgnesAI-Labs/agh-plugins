# huashu-excel

「给我一份 Excel，给你交一份专业报告。」一个真正懂数据分析的 AGH 技能。

装上它之后，agent 面对一张表不会直接 `pd.read_excel()` 就开算，而是走完八步：
体检 → 清洗 → 对齐 → 分析 → 对账 → 交付 → 验图 → 独立质控。

## 装上就能用

```bash
agh plugin add <本仓库或本地目录>
```

装完直接说人话：

```
"帮我分析下这份销售表"          → 走完整八步
"这两个数怎么对不上"            → 体检 + 对账，先找口径差异
"这个数靠谱吗"                  → 对账 + 独立复核
"这个表有多少行是脏的"          → 只跑体检
"帮我把这份表洗干净"            → 体检 + 清洗，附一份可审计的脚本
"这个数你怎么算出来的"          → 对账 + 口径回溯
"给我做份报告"                  → 图表 + 洞察 + html/xlsx/docx 任选
```

## 包里有什么

| 内容 | 说明 |
|---|---|
| `SKILL.md` | 技能正文：八步标准作业流程、七条红线、报告与图表判据 |
| `references/` | 各步骤的展开材料（体检、清洗、陷阱、图表、报告版式、工作流） |
| `scripts/` | 纯标准库的体检 / 清洗 / 陷阱扫描 / 对账 / 交付校验脚本，xlsx 读写仅需 `openpyxl` |

脚本也能脱离 agent 单独用：

```bash
python3 skills/huashu-excel/scripts/profile_table.py 你的表.xlsx      # 算数字之前先看清楚
python3 skills/huashu-excel/scripts/verify_numbers.py 你的表.xlsx     # 退出码 1 = 有对不上的
python3 skills/huashu-excel/scripts/verify_visual.py 报告.html        # 退出码 1 = 图画错了
python3 skills/huashu-excel/scripts/verify_docx.py   报告.docx        # 退出码 1 = 换台机器就走样
python3 skills/huashu-excel/scripts/verify_xlsx.py   报告.xlsx        # 退出码 1 = 行高列宽裁字
```

`profile_table.py` / `clean_table.py` / `scan_traps.py` / `verify_numbers.py`
都只依赖 Python 标准库；只有涉及 `.xlsx` 读写的路径需要 `openpyxl`，且不会自动 `pip install`。

## 插件形态

`index.mjs` 只注册技能，不注册工具、不开子进程、不联网：

- 入口：`apply(ctx)` 读取随包的 `skills/huashu-excel/SKILL.md`，解析 frontmatter 的
  `name` / `description`，把正文交给 `ctx.skills.register({ name, description, body })`。
- 正文开头会附带技能目录的绝对路径，运行时据此找到 `references/` 与 `scripts/`。
- 正文开头还会附一段宿主回合预算约束：宿主只给少量回合时，工作区没有数据文件就直接
  说明并给出需要用户提供的内容，不做多轮环境探测，避免回合耗尽、用户收不到回复。
- 需要 `skills` 表面：`agnes.plugins[0].inject = ["skills"]`。

## 端到端验收建议

本包是纯技能包：不注册工具，也不附带示例数据，安装后的工作区可能是空的。
因此验收时请按两种方式之一提问：

- 工作区里已有数据文件：给出具体文件路径，让它按第 1 步体检那张表；
- 工作区里没有数据文件：只请它确认技能已激活，并说明第 1 步体检会先确认哪三件事。
  不要要求它体检一张不存在于工作区的表，否则它只能先去找文件，把回合耗在探测上。

## License

MIT

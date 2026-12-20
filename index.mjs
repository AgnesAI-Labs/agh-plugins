// AGH 社区插件：归档管理器（agh-archive-manager）。
//
// 源包是上游宿主（Web 客户端）的会话归档管理器：Settings/侧栏面板里归档、恢复、收藏、
// 全文检索、空闲清理、跨工作区移动、永久删除会话，并诊断损坏的会话日志。
// AGH 宿主不提供该 Web 客户端 UI 面（侧栏 slot / Settings 卡片 / webServer 路由），
// 因此本插件保留其可移植的领域能力，全部落为模型可调用的工具：
//   - 列表 / 统计 / 全文检索（只读）
//   - 归档 / 恢复 / 收藏（可逆，写 meta.json 标志）
//   - 永久删除（不可逆，必须 confirm=true）
//   - 诊断损坏日志 / 修复（坏行移出到 session.recovered.jsonl，原始数据不丢）
// 存储根可用 root 参数覆盖，缺省 <AGH_HOME>/archive-manager（或 AGH_ARCHIVE_MANAGER_ROOT）。
// UI 交互（搜索筛选面板、批量撤销按钮）的纪律写进 SKILL.md，由模型在会话内执行。

import fs from "node:fs";
import { Type } from "./lib/typebox.mjs";
import {
  archive, diagnose, filterSessions, formatBytes, fullTextSearch, listAll, move, remove, repair,
  resolveRoot, restore, setFavorite, stats,
} from "./lib/store.mjs";

const ROOT_PARAM = Type.Optional(Type.String({ description: "会话存储根目录；缺省取 AGH_ARCHIVE_MANAGER_ROOT 或 <AGH_HOME>/archive-manager。" }));
const STATE = Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("archived"), Type.Literal("active"), Type.Literal("favorite")], { description: "会话状态过滤，缺省 all。" }));
const IDS = Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "会话 id 列表。" });

const text = (value, isError = false) => (isError ? { content: [{ type: "text", text: value }], isError: true } : { content: [{ type: "text", text: value }] });
const meta = (isReadOnly, isDestructive, isConcurrencySafe, isOpenWorld) => ({ isReadOnly, isDestructive, isConcurrencySafe, isOpenWorld });

function rootOf(args) {
  return resolveRoot(args?.root);
}

function dateOf(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "-";
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

/** 把批量结果压成一行摘要 + 明细行。 */
function summarizeBatch(title, result) {
  const lines = [`${title}：${result.count} 个会话${result.dryRun ? "（预览，未写入）" : ""}`];
  if (result.ids?.length) lines.push(result.ids.map((id) => `- ${id}`).join("\n"));
  if (result.unknown?.length) lines.push(`未找到：${result.unknown.join("、")}`);
  if (result.alreadyArchived?.length) lines.push(`此前已归档：${result.alreadyArchived.join("、")}`);
  return lines.join("\n");
}

const ListParams = Type.Object({
  root: ROOT_PARAM,
  state: STATE,
  favorite: Type.Optional(Type.Boolean({ description: "true=仅收藏，false=排除收藏。" })),
  workspace: Type.Optional(Type.String({ description: "按工作区标识过滤。" })),
  query: Type.Optional(Type.String({ description: "在标题/工作区/目录/正文中做子串匹配。" })),
  limit: Type.Optional(Type.Number({ description: "最多返回条数，缺省 50，上限 200。", minimum: 1, maximum: 200 })),
}, { additionalProperties: false });

const SearchParams = Type.Object({
  root: ROOT_PARAM,
  query: Type.String({ minLength: 1, description: "检索词（大小写不敏感的子串匹配）。" }),
  state: STATE,
  workspace: Type.Optional(Type.String({ description: "按工作区过滤。" })),
  favorite: Type.Optional(Type.Boolean({ description: "true=仅收藏会话。" })),
  limit: Type.Optional(Type.Number({ minimum: 1, maximum: 100, description: "最多会话数，缺省 20。" })),
  previewChars: Type.Optional(Type.Number({ minimum: 40, maximum: 400, description: "命中片段宽度，缺省 160。" })),
}, { additionalProperties: false });

const ArchiveParams = Type.Object({
  root: ROOT_PARAM,
  sessions: Type.Optional(IDS),
  workspace: Type.Optional(Type.String({ description: "只处理该工作区下未归档的会话。" })),
  olderThanDays: Type.Optional(Type.Number({ minimum: 0, description: "只处理更新时间早于该天数的空闲会话。" })),
  includeFavorites: Type.Optional(Type.Boolean({ description: "true 时也归档收藏会话；缺省保护收藏。" })),
  dryRun: Type.Optional(Type.Boolean({ description: "true 只返回将被归档的会话，不写入。" })),
  reason: Type.Optional(Type.String({ description: "归档原因，写入 journal 回执。" })),
}, { additionalProperties: false });

const RestoreParams = Type.Object({
  root: ROOT_PARAM,
  sessions: Type.Optional(IDS),
  all: Type.Optional(Type.Boolean({ description: "true 时恢复全部已归档会话。" })),
  dryRun: Type.Optional(Type.Boolean({ description: "true 只预览。" })),
  reason: Type.Optional(Type.String({ description: "恢复原因，写入 journal 回执。" })),
}, { additionalProperties: false });

const FavoriteParams = Type.Object({
  root: ROOT_PARAM,
  sessions: IDS,
  favorite: Type.Optional(Type.Boolean({ description: "false 表示取消收藏，缺省 true。" })),
  dryRun: Type.Optional(Type.Boolean({ description: "true 只预览。" })),
  reason: Type.Optional(Type.String({ description: "原因，写入 journal 回执。" })),
}, { additionalProperties: false });

const DeleteParams = Type.Object({
  root: ROOT_PARAM,
  sessions: IDS,
  confirm: Type.Boolean({ description: "永久删除必须为 true；否则拒绝执行。" }),
}, { additionalProperties: false });

const DiagnoseParams = Type.Object({
  root: ROOT_PARAM,
}, { additionalProperties: false });

const RepairParams = Type.Object({
  root: ROOT_PARAM,
  sessions: Type.Optional(IDS),
  dropOrphanMeta: Type.Optional(Type.Boolean({ description: "true 时清除指向不存在父会话的 parentSessionId。" })),
  apply: Type.Optional(Type.Boolean({ description: "true 真正写入；缺省只给出修复计划（预览）。" })),
  reason: Type.Optional(Type.String({ description: "原因，写入 journal 回执。" })),
}, { additionalProperties: false });

const StatsParams = Type.Object({
  root: ROOT_PARAM,
}, { additionalProperties: false });

const MoveParams = Type.Object({
  root: ROOT_PARAM,
  sessions: IDS,
  toWorkspace: Type.String({ minLength: 1, description: "目标工作区标识（写入 meta.json 的 workspace 字段）。" }),
  toCwd: Type.Optional(Type.String({ description: "随工作区一并切换的会话目录；缺省保留原 cwd。" })),
  dryRun: Type.Optional(Type.Boolean({ description: "true 只预览将被移动的会话，不写入。" })),
  reason: Type.Optional(Type.String({ description: "移动原因，写入 journal 回执。" })),
}, { additionalProperties: false });

const name = "agh-archive-manager";
const inject = ["tools", "skills"];

function apply(ctx) {
  //#region 只读工具
  ctx.tools.register({
    name: "archive_manager_list",
    description: "列出会话存储中的会话（可筛选归档状态、收藏、工作区、关键词），返回 id/标题/工作区/归档与收藏标志/更新时间/体积。管理归档前先列一次确认目标；只读。",
    parameters: ListParams,
    meta: meta(true, false, true, false),
    execute(args) {
      try {
        const root = rootOf(args);
        const items = filterSessions(listAll(root), args);
        const limit = Math.min(args.limit || 50, 200);
        const rows = items.slice(0, limit);
        const archived = items.filter((i) => i.meta.archived).length;
        const header = `存储根：${root}\n共 ${items.length} 个会话（已归档 ${archived}，收藏 ${items.filter((i) => i.meta.favorite).length}），显示 ${rows.length} 个${items.length > rows.length ? "（用 limit 或筛选收窄）" : ""}：`;
        if (rows.length === 0) return text(`${header}\n（无匹配会话；请确认 root 指向包含 sessions/<id>/session.jsonl 的目录）`);
        const body = rows.map((item) => [
          `- ${item.meta.archived ? "[归档]" : "[活跃]"}${item.meta.favorite ? "[收藏]" : ""} ${item.id}  ${item.meta.title || "(无标题)"}`,
          `  工作区=${item.meta.workspace || "-"}  更新=${dateOf(item.meta.updatedAt)}  体积=${formatBytes(item.log?.bytes || 0)}${item.log?.malformed?.length ? `  坏行=${item.log.malformed.length}` : ""}`,
        ].join("\n")).join("\n");
        return text(`${header}\n${body}`);
      } catch (error) {
        return text(`列出会话失败：${error?.message ?? String(error)}`, true);
      }
    },
  });

  ctx.tools.register({
    name: "archive_manager_search",
    description: "在会话标题与 user/assistant 正文中做大小写不敏感子串检索，返回命中会话与行内片段（工具输出、附件、system 消息不参与）。恢复前先检索确认内容；只读。",
    parameters: SearchParams,
    meta: meta(true, false, true, false),
    execute(args) {
      try {
        const root = rootOf(args);
        const hits = fullTextSearch(root, { ...args, limit: Math.min(args.limit || 20, 100) });
        if (hits.length === 0) return text(`未命中「${args.query}」（存储根：${root}）。可放宽 state/workspace/favorite 过滤或换用 archive_manager_list 浏览。`);
        const body = hits.map((hit, index) => {
          const lines = [`${index + 1}. ${hit.archived ? "[归档]" : "[活跃]"}${hit.favorite ? "[收藏]" : ""} ${hit.id}  ${hit.title}`];
          if (hit.workspace) lines.push(`   工作区=${hit.workspace} 更新=${dateOf(hit.updatedAt)}`);
          for (const match of hit.matched) lines.push(`   L${match.line} ${match.role}: ${match.snippet}`);
          return lines.join("\n");
        }).join("\n");
        return text(`命中 ${hits.length} 个会话（「${args.query}」）：\n${body}`);
      } catch (error) {
        return text(`检索失败：${error?.message ?? String(error)}`, true);
      }
    },
  });

  ctx.tools.register({
    name: "archive_manager_diagnose",
    description: "诊断会话存储：缺失/损坏的 meta.json、缺少或为空 session.jsonl、坏 JSON 行、截断的末行、异常时间戳、父会话已消失的孤立子代理。只读，不做修改；修复用 archive_manager_repair。",
    parameters: DiagnoseParams,
    meta: meta(true, false, true, false),
    execute(args) {
      try {
        const report = diagnose(rootOf(args));
        const head = `存储根：${report.root}\n会话 ${report.sessions} 个（归档 ${report.archived}，收藏 ${report.favorites}），体积 ${formatBytes(report.totalBytes)}，健康 ${report.healthy}，问题 ${report.issues.length}。`;
        if (report.issues.length === 0) return text(`${head}\n未发现损坏的会话记录。`);
        const body = report.issues.map((issue) => {
          const lines = [`- ${issue.id}  ${issue.title}`, `  问题：${issue.damaged.join("；")}`];
          for (const bad of issue.malformed) lines.push(`  L${bad.line}: ${bad.preview}`);
          return lines.join("\n");
        }).join("\n");
        return text(`${head}\n${body}\n修复建议：对上述 id 调用 archive_manager_repair（先预览，再 apply=true）。`);
      } catch (error) {
        return text(`诊断失败：${error?.message ?? String(error)}`, true);
      }
    },
  });

  ctx.tools.register({
    name: "archive_manager_stats",
    description: "查看会话存储概况：会话总数、已归档、收藏、总体积与前 30 个工作区的分布。用于汇报与容量判断；只读。",
    parameters: StatsParams,
    meta: meta(true, false, true, false),
    execute(args) {
      try {
        const value = stats(rootOf(args));
        const lines = [
          `存储根：${value.root}`,
          `会话 ${value.sessions} 个：已归档 ${value.archived}，收藏 ${value.favorites}，体积 ${formatBytes(value.bytes)}。`,
        ];
        if (value.workspaces.length) {
          lines.push("工作区分布：");
          for (const item of value.workspaces) lines.push(`- ${item.workspace}：${item.total} 个（归档 ${item.archived}，收藏 ${item.favorites}）`);
        }
        return text(lines.join("\n"));
      } catch (error) {
        return text(`统计失败：${error?.message ?? String(error)}`, true);
      }
    },
  });
  //#endregion

  //#region 变更工具
  ctx.tools.register({
    name: "archive_manager_archive",
    description: "归档会话（把不活跃会话从默认视图收起，日志与工作区别名不变）：按 id 列表、工作区或空闲天数选择，缺省保护收藏会话；支持 dryRun 预览。可逆，用 archive_manager_restore 恢复。",
    parameters: ArchiveParams,
    meta: meta(false, false, false, false),
    execute(args) {
      try {
        const result = archive(rootOf(args), { ids: args.sessions, workspace: args.workspace, olderThanDays: args.olderThanDays, includeFavorites: args.includeFavorites, dryRun: args.dryRun, reason: args.reason });
        const line = summarizeBatch(args.dryRun ? "归档预览" : "已归档", result);
        const hint = args.dryRun ? "" : "\n可用 archive_manager_restore 撤销（归档只改标志，未移动或删除日志）。";
        if (!args.dryRun && result.count === 0) return text(`没有可归档的会话（可能均已归档、被收藏保护，或筛选过窄）。${result.unknown?.length ? `\n未找到：${result.unknown.join("、")}` : ""}`);
        return text(`${line}${hint}`);
      } catch (error) {
        return text(`归档失败：${error?.message ?? String(error)}`, true);
      }
    },
  });

  ctx.tools.register({
    name: "archive_manager_restore",
    description: "恢复已归档会话（清除归档标志，重新出现在默认视图）：按 id 列表或 all=true 全部恢复；支持 dryRun 预览。可逆。",
    parameters: RestoreParams,
    meta: meta(false, false, false, false),
    execute(args) {
      try {
        if (!args.all && (!Array.isArray(args.sessions) || args.sessions.length === 0)) {
          return text("恢复失败：请给出 sessions 列表或 all=true。", true);
        }
        const result = restore(rootOf(args), { ids: args.sessions, all: args.all, dryRun: args.dryRun, reason: args.reason });
        return text(summarizeBatch(args.dryRun ? "恢复预览" : "已恢复", result));
      } catch (error) {
        return text(`恢复失败：${error?.message ?? String(error)}`, true);
      }
    },
  });

  ctx.tools.register({
    name: "archive_manager_favorite",
    description: "收藏或取消收藏会话（favorite=false 取消）。收藏会话受空闲归档保护，并可用 archive_manager_list 的 state=favorite 过滤。可逆。",
    parameters: FavoriteParams,
    meta: meta(false, false, false, false),
    execute(args) {
      try {
        const result = setFavorite(rootOf(args), { ids: args.sessions, favorite: args.favorite, dryRun: args.dryRun, reason: args.reason });
        return text(summarizeBatch(`${args.favorite === false ? "取消收藏" : "收藏"}${args.dryRun ? "预览" : ""}`, result));
      } catch (error) {
        return text(`收藏操作失败：${error?.message ?? String(error)}`, true);
      }
    },
  });

  ctx.tools.register({
    name: "archive_manager_move",
    description: "把会话移动到另一个工作区（改写 meta.json 的 workspace，可选同时改 cwd；会话 id、日志与归档/收藏标志不变）：按 id 列表移动，支持 dryRun 预览。可逆，反向移动即可还原。",
    parameters: MoveParams,
    meta: meta(false, false, false, false),
    execute(args) {
      try {
        if (!Array.isArray(args.sessions) || args.sessions.length === 0) {
          return text("移动失败：请给出 sessions 列表。", true);
        }
        if (!args.toWorkspace || !args.toWorkspace.trim()) {
          return text("移动失败：请给出 toWorkspace。", true);
        }
        const result = move(rootOf(args), { ids: args.sessions, toWorkspace: args.toWorkspace, toCwd: args.toCwd, dryRun: args.dryRun, reason: args.reason });
        const line = summarizeBatch(args.dryRun ? "移动预览" : `已移动到工作区 ${args.toWorkspace}`, result);
        if (result.count === 0) {
          return text(`${args.dryRun ? "没有可移动的会话。" : "没有移动任何会话。"}${result.unknown?.length ? `\n未找到：${result.unknown.join("、")}` : ""}`);
        }
        const hint = args.dryRun ? "" : "\n会话目录与日志未搬动，只改工作区归属；用同样的 id 反向移动即可撤销。";
        return text(`${line}${hint}`);
      } catch (error) {
        return text(`移动失败：${error?.message ?? String(error)}`, true);
      }
    },
  });

  ctx.tools.register({
    name: "archive_manager_repair",
    description: "修复会话存储：重建缺失/损坏的 meta.json（标题取首条用户消息、时间取日志 mtime）、把坏 JSON 行移出主日志到 session.recovered.jsonl 保留原始数据、可按 dropOrphanMeta 清除失效的父会话引用。缺省只预览修复计划，apply=true 才写入。",
    parameters: RepairParams,
    meta: meta(false, false, false, false),
    execute(args) {
      try {
        const result = repair(rootOf(args), { ids: args.sessions, dryRun: args.apply !== true, dropOrphanMeta: args.dropOrphanMeta, reason: args.reason });
        if (result.count === 0) return text("没有需要修复的会话。");
        if (result.dryRun) {
          const plan = result.plan.map((item) => `- ${item.id}\n  ${item.steps.join("\n  ")}`).join("\n");
          return text(`修复预览（${result.count} 个会话，未写入；确认后传 apply=true）：\n${plan}`);
        }
        return text(`已修复 ${result.count} 个会话：${result.ids.join("、")}\n坏行另存于各会话目录的 session.recovered.jsonl，原始内容未丢弃。`);
      } catch (error) {
        return text(`修复失败：${error?.message ?? String(error)}`, true);
      }
    },
  });

  ctx.tools.register({
    name: "archive_manager_delete",
    description: "永久删除会话：删除 sessions/<id>/ 整个目录（日志与缓存）。不可恢复，必须显式传 confirm=true；确认前先用 archive_manager_list / archive_manager_search 核对目标。",
    parameters: DeleteParams,
    meta: meta(false, true, false, false),
    execute(args) {
      try {
        const result = remove(rootOf(args), { ids: args.sessions, confirm: args.confirm === true });
        if (result.refused) return text(result.refused, true);
        if (result.count === 0) return text(`没有删除任何会话。${result.unknown?.length ? `未找到：${result.unknown.join("、")}` : ""}`);
        const lines = [`已永久删除 ${result.count} 个会话（不可恢复）：`, ...result.ids.map((id) => `- ${id}`)];
        if (result.unknown?.length) lines.push(`未找到：${result.unknown.join("、")}`);
        return text(lines.join("\n"));
      } catch (error) {
        return text(`删除失败：${error?.message ?? String(error)}`, true);
      }
    },
  });
  //#endregion

  //#region 技能
  const body = fs.readFileSync(new URL("./SKILL.md", import.meta.url), "utf8");
  ctx.skills.register({
    name: "archive-manager",
    description: "会话归档管理方法论：盘点 → 检索筛选 → 预览 → 归档/恢复/收藏 → 诊断修复 → 永久删除；收藏保护、空闲清理、批量撤销与破坏性操作确认纪律。",
    body,
  });
  //#endregion
}

export const main = { name, inject, apply };
export default main;

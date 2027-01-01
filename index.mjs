// AGH 社区插件：OpenPets 桌面伙伴客户端。
//
// 上游 @open-pets/client 是 OpenPets 桌面应用的核心 IPC 客户端库：读取桌面端
// 写出的 discovery 文件，校验端点与令牌，然后用换行分隔的 JSON 请求调用
// status / pets.* / lease.* / pet.* 等方法。本插件把这些操作映射为 AGH 原生
// 工具，协议层（discovery 路径、端点白名单、请求/响应字段、超时与大小限制）
// 保持与桌面端完全一致，只替换宿主接入方式。
//
// 桌面端未运行、discovery 文件缺失、端点不可达或响应超时时，工具返回可读的
// 修复步骤（isError: true），绝不抛出未捕获异常。远端模式（显式
// OPENPETS_REMOTE_ENDPOINT / OPENPETS_REMOTE_TOKEN）只支持 status、pet.react
// 和 pet.say，与上游一致。

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createOpenPetsClient, defaultTimeouts } from './lib/client.mjs';
import { OpenPetsClientError, allowedReactions, isRecord } from './lib/protocol.mjs';

const Kind = Symbol.for('TypeBox.Kind');
const Optional = Symbol.for('TypeBox.Optional');

const here = path.dirname(fileURLToPath(import.meta.url));
const SKILL_BODY = readFileSync(path.join(here, 'SKILL.md'), 'utf8');
const SKILL_DESCRIPTION = '连接 OpenPets 桌面宠物应用：查询状态与宠物列表、安装或移除宠物、持有租约、发送表情反应与气泡消息。';

/** 读取桌面端状态：不改变桌面端数据，结果来自本地进程。 */
const READ_META = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: true,
};

/** 发送表情/气泡/媒体：改动桌面端表现但不删除数据。 */
const SHOW_META = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: true,
};

/** 安装或租约：改动桌面端状态，且同一时刻不应并发执行。 */
const MUTATE_META = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: true,
};

/** 移除宠物：删除桌面端已安装的宠物数据。 */
const DESTRUCTIVE_META = {
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  isOpenWorld: true,
};

function opt(schema) {
  return { ...schema, [Optional]: 'Optional' };
}

function str(description) {
  return { [Kind]: 'String', type: 'string', description };
}

function int(description, extra = {}) {
  return { [Kind]: 'Integer', type: 'integer', description, ...extra };
}

function boolean(description) {
  return { [Kind]: 'Boolean', type: 'boolean', description };
}

function objectSchema(properties, required = []) {
  return {
    [Kind]: 'Object',
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length === 0 ? {} : { required }),
  };
}

function text(value) {
  return { content: [{ type: 'text', text: value }] };
}

function failure(value) {
  return { content: [{ type: 'text', text: value }], isError: true };
}

const DISCOVERY_HINT = 'OpenPets 桌面应用需要先在本机运行：启动后它会写出 discovery 文件（macOS: ~/Library/Application Support/OpenPets/runtime/ipc.json；Windows: %APPDATA%\\OpenPets\\runtime\\ipc.json；Linux: $XDG_RUNTIME_DIR/openpets/ipc.json 或 ~/.config/OpenPets/runtime/ipc.json）。如果文件在别处，设置环境变量 OPENPETS_DISCOVERY_FILE 指向该 ipc.json。';

const ERROR_HINTS = {
  unavailable: DISCOVERY_HINT,
  connect_timeout: DISCOVERY_HINT,
  connection_closed: '桌面端在返回结果前关闭了连接。重启 OpenPets 桌面应用后重试。',
  response_timeout: '桌面端未在超时时间内响应。确认桌面应用窗口未卡住，然后重试。',
  invalid_discovery: `discovery 文件内容不合法（协议、版本、端点或令牌不符合 openpets-ipc v1）。重启桌面端让它重写该文件后重试。${DISCOVERY_HINT}`,
  invalid_token: '令牌不匹配：桌面端重启后会更换 token。重试一次；若仍失败请重启 OpenPets 桌面应用。',
  invalid_response: '桌面端返回的响应结构不符合协议。请确认 OpenPets 桌面端版本与本客户端一致。',
  request_too_large: '请求体超过 16KB 上限。请缩短消息、路径或参数后重试。',
  response_too_large: '响应体超过 16KB 上限。请缩小查询范围（例如减少日志条数）后重试。',
  remote_method_not_supported: '该操作只在本地模式可用。请在本机运行 OpenPets 桌面端，并取消 OPENPETS_REMOTE_* 配置。',
  invalid_remote_configuration: '远端配置不完整：OPENPETS_REMOTE_ENDPOINT 与 OPENPETS_REMOTE_TOKEN 必须同时设置。',
  invalid_remote_endpoint: '远端端点格式不正确：必须是 tcp://<私有或本地 IPv4>:<端口>，不能包含凭据、路径、查询或片段。',
  invalid_remote_token: '远端令牌格式不正确：长度 43-256，只允许字母、数字、下划线和连字符。',
  invalid_params: '参数不合法，请按下文提示修正后重试。',
  invalid_pet_id: '宠物 ID 不合法：只允许小写字母、数字、下划线和连字符，长度 1-64，且不能是 builtin。',
  invalid_plugin_id: '插件 ID 不合法：只允许小写字母、数字、点、下划线和连字符。',
  invalid_reaction: `表情不合法。可用取值：${allowedReactions.join('、')}。`,
  invalid_remote_message: '远端消息必须是单行 1-140 字符（最多 560 字节）。',
};

function describe(error, { client } = {}) {
  const code = error instanceof OpenPetsClientError ? error.code : 'unexpected_error';
  const message = error instanceof Error ? error.message : String(error);
  const lines = [`OpenPets 调用失败（${code}）：${message}`];
  const hint = ERROR_HINTS[code];
  if (hint) lines.push('', `处理建议：${hint}`);
  else if (!(error instanceof OpenPetsClientError)) lines.push('', '这是未预期的内部错误；可运行 openpets_diagnostics 查看桌面端诊断信息。');
  if (client?.transport === 'remote') {
    lines.push('', '当前为远端模式（OPENPETS_REMOTE_* 已设置），只有 status、react、say 可用。');
  } else if (client?.discoveryPath) {
    lines.push('', `当前 discovery 路径：${client.discoveryPath}`);
  }
  return lines.join('\n');
}

function createClient() {
  try {
    return { client: createOpenPetsClient(), error: null };
  } catch (error) {
    return { client: null, error };
  }
}

async function withClient(run) {
  const { client, error } = createClient();
  if (!client) return failure(describe(error));
  try {
    return text(await run(client));
  } catch (error) {
    return failure(describe(error, { client }));
  }
}

function ok(label, value) {
  return `${label}\n\n${JSON.stringify(value, null, 2)}`;
}

const intervalNote = `连接超时 ${defaultTimeouts.status}ms，响应超时按方法不同最多 ${defaultTimeouts.install}ms（安装）`;

const TOOLS = [
  {
    name: 'openpets_status',
    label: 'OpenPets 状态',
    description: `检查 OpenPets 桌面应用是否在运行、当前是否有可用的宠物租约。桌面端未运行时不报错，而是返回 appRunning=false 及不可用原因。${intervalNote}。`,
    parameters: objectSchema({
      leaseId: opt(str('可选：要校验的租约 ID。')),
    }),
    meta: READ_META,
    async run(client, args) {
      const result = await client.status(args.leaseId === undefined ? undefined : { leaseId: args.leaseId });
      const running = result?.appRunning === true;
      const head = running
        ? 'OpenPets 桌面端正在运行。'
        : `OpenPets 桌面端不可用${result?.unavailableReason ? `：${result.unavailableReason}` : ''}。`;
      const hint = running ? '' : `\n\n${DISCOVERY_HINT}`;
      return `${head}\n\n${JSON.stringify(result, null, 2)}${hint}`;
    },
  },
  {
    name: 'openpets_list_pets',
    label: 'OpenPets 宠物列表',
    description: '列出 OpenPets 桌面端已安装的宠物（含默认宠物、是否内置、是否损坏、是否主宠物）。',
    parameters: objectSchema({}),
    meta: READ_META,
    async run(client) {
      const result = await client.listPets();
      const rows = result.pets.map((pet) => {
        const flags = [
          pet.builtIn ? '内置' : null,
          pet.primary ? '主宠物' : null,
          pet.visible === false ? '隐藏' : null,
          pet.broken ? '损坏' : null,
        ].filter(Boolean).join('，');
        return `- ${pet.displayName} (${pet.id})${flags ? ` — ${flags}` : ''}`;
      });
      return [
        `已安装 ${result.pets.length} 个宠物，默认宠物 ${result.defaultPetId}。`,
        rows.length ? '' : '（列表为空：在桌面端宠物商店安装一只宠物后再试。）',
        ...rows,
      ].join('\n');
    },
  },
  {
    name: 'openpets_search_catalog',
    label: 'OpenPets 宠物商店搜索',
    description: '在 OpenPets 宠物商店目录中搜索宠物，可按格式筛选与排序。',
    parameters: objectSchema({
      query: opt(str('搜索关键词，例如 "cat" 或宠物名。')),
      format: opt(str('宠物格式：all、motion（动画）或 classic（经典）。')),
      sort: opt(str('排序方式：recommended、downloads、hearts 或 newest。')),
      limit: opt(int('返回条数，1-100。', { minimum: 1, maximum: 100 })),
    }),
    meta: READ_META,
    async run(client, args) {
      const result = await client.searchCatalog({
        ...(typeof args.query === 'string' ? { query: args.query } : {}),
        ...(typeof args.format === 'string' ? { format: args.format } : {}),
        ...(typeof args.sort === 'string' ? { sort: args.sort } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      });
      return ok('宠物商店目录结果', result);
    },
  },
  {
    name: 'openpets_list_companions',
    label: 'OpenPets 伙伴列表',
    description: '列出桌面端当前的伙伴实例（每个伙伴对应一只可见宠物），含主伙伴标记。',
    parameters: objectSchema({}),
    meta: READ_META,
    async run(client) {
      return ok('伙伴列表', await client.listCompanions());
    },
  },
  {
    name: 'openpets_app_guide',
    label: 'OpenPets 应用指南',
    description: '读取桌面端提供的能力指南（有哪些宠物操作、插件与设置可用），用于决定下一步调用哪个工具。',
    parameters: objectSchema({}),
    meta: READ_META,
    async run(client) {
      return ok('应用指南', await client.guide());
    },
  },
  {
    name: 'openpets_diagnostics',
    label: 'OpenPets 诊断',
    description: '读取桌面端诊断信息（版本、运行状态、IPC 连接情况），用于排查连接失败。',
    parameters: objectSchema({}),
    meta: READ_META,
    async run(client) {
      return ok('桌面端诊断', await client.diagnostics());
    },
  },
  {
    name: 'openpets_list_plugins',
    label: 'OpenPets 插件列表',
    description: '列出 OpenPets 桌面端安装的插件及其启用状态、来源与错误信息。',
    parameters: objectSchema({}),
    meta: READ_META,
    async run(client) {
      const result = await client.listPlugins();
      const list = Array.isArray(result?.plugins) ? result.plugins : [];
      const rows = list.map((plugin) => {
        const flags = [plugin.enabled === false ? '已停用' : '已启用', plugin.source].filter(Boolean).join('，');
        const problem = plugin.brokenReason || plugin.lastReloadError;
        return `- ${plugin.id}${plugin.name ? ` (${plugin.name})` : ''} v${plugin.version} — ${flags}${problem ? `；问题：${problem}` : ''}`;
      });
      return [`桌面端插件 ${list.length} 个。`, ...rows].join('\n');
    },
  },
  {
    name: 'openpets_plugin_logs',
    label: 'OpenPets 插件日志',
    description: '读取指定桌面端插件的运行日志，可按序号增量与条数限制。',
    parameters: objectSchema({
      pluginId: str('插件 ID，例如 "weather" 或 "openpets.clock"。'),
      sinceSeq: opt(int('只返回序号大于该值的日志。', { minimum: 0 })),
      limit: opt(int('最多返回条数，1-200。', { minimum: 1, maximum: 200 })),
    }, ['pluginId']),
    meta: READ_META,
    async run(client, args) {
      const result = await client.getPluginLogs(args.pluginId, {
        ...(typeof args.sinceSeq === 'number' ? { sinceSeq: args.sinceSeq } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      });
      const entries = Array.isArray(result?.logs) ? result.logs : [];
      const rows = entries.map((entry) => `[${entry.seq}] ${entry.level}/${entry.source}: ${entry.message}`);
      return [`插件 ${args.pluginId} 的日志 ${entries.length} 条。`, ...rows].join('\n');
    },
  },
  {
    name: 'openpets_say',
    label: 'OpenPets 说话',
    description: '让桌面宠物弹出气泡说出指定文字，可同时切换表情反应。远端模式同样可用（单行 1-140 字符）。',
    parameters: objectSchema({
      message: str('要让宠物说出的文字，单行。'),
      reaction: opt(str(`可选表情，取值：${allowedReactions.join('、')}。`)),
      leaseId: opt(str('可选：租约 ID，用于把操作定向到特定宠物。')),
    }, ['message']),
    meta: SHOW_META,
    async run(client, args) {
      const result = await client.say(args.message, {
        ...(typeof args.reaction === 'string' ? { reaction: args.reaction } : {}),
        ...(typeof args.leaseId === 'string' ? { leaseId: args.leaseId } : {}),
      });
      return ok('宠物已显示气泡消息。', result);
    },
  },
  {
    name: 'openpets_react',
    label: 'OpenPets 表情反应',
    description: `让桌面宠物播放一个表情反应，用于表达任务进度（思考/执行/测试/成功/失败等）。可用取值：${allowedReactions.join('、')}。`,
    parameters: objectSchema({
      reaction: str(`表情取值：${allowedReactions.join('、')}。`),
      leaseId: opt(str('可选：租约 ID，用于把操作定向到特定宠物。')),
    }, ['reaction']),
    meta: SHOW_META,
    async run(client, args) {
      const result = await client.react(args.reaction, {
        ...(typeof args.leaseId === 'string' ? { leaseId: args.leaseId } : {}),
      });
      return ok(`宠物已播放表情：${args.reaction}。`, result);
    },
  },
  {
    name: 'openpets_install_pet',
    label: 'OpenPets 安装宠物',
    description: '从宠物商店安装一只宠物到桌面端，可选择立即显示并设为主宠物。安装可能耗时较久。',
    parameters: objectSchema({
      petId: str('商店中的宠物 ID。'),
      show: opt(boolean('安装后立即显示该宠物。')),
      primary: opt(boolean('安装后设为主宠物。')),
    }, ['petId']),
    meta: MUTATE_META,
    async run(client, args) {
      const result = await client.installPet(args.petId, {
        ...(typeof args.show === 'boolean' ? { show: args.show } : {}),
        ...(typeof args.primary === 'boolean' ? { primary: args.primary } : {}),
      });
      return `已安装宠物 ${result.displayName} (${result.petId})。`;
    },
  },
  {
    name: 'openpets_remove_pet',
    label: 'OpenPets 移除宠物',
    description: '从桌面端移除一只已安装的宠物。这是破坏性操作，会删除该宠物在桌面端的数据。',
    parameters: objectSchema({
      petId: str('要移除的宠物 ID。'),
    }, ['petId']),
    meta: DESTRUCTIVE_META,
    async run(client, args) {
      const result = await client.removePet(args.petId);
      return ok(`已移除宠物 ${args.petId}。`, result);
    },
  },
  {
    name: 'openpets_lease',
    label: 'OpenPets 租约',
    description: '管理多宠物场景下的操作租约：acquire 获取租约（可指定目标宠物），heartbeat 续期，release 释放。除 acquire 外都需要 leaseId。',
    parameters: objectSchema({
      action: str('操作：acquire、heartbeat 或 release。'),
      requestedPetId: opt(str('acquire 时可选：希望定向到的宠物 ID。')),
      leaseId: opt(str('heartbeat 或 release 时必填的租约 ID。')),
    }, ['action']),
    meta: MUTATE_META,
    async run(client, args) {
      const action = args.action;
      if (action === 'acquire') {
        const lease = await client.acquireLease({
          ...(typeof args.requestedPetId === 'string' ? { requestedPetId: args.requestedPetId } : {}),
        });
        return ok(`已获取租约 ${lease.leaseId}（目标宠物 ${lease.actualTargetPetName}）。`, lease);
      }
      if (action === 'heartbeat') {
        if (typeof args.leaseId !== 'string' || !args.leaseId) {
          throw new OpenPetsClientError('invalid_params', 'heartbeat 需要 leaseId。');
        }
        const result = await client.heartbeatLease(args.leaseId);
        return ok(`租约 ${args.leaseId} 已续期。`, result);
      }
      if (action === 'release') {
        if (typeof args.leaseId !== 'string' || !args.leaseId) {
          throw new OpenPetsClientError('invalid_params', 'release 需要 leaseId。');
        }
        const result = await client.releaseLease(args.leaseId);
        return ok(`租约 ${args.leaseId} 已释放。`, result);
      }
      throw new OpenPetsClientError('invalid_params', 'action 必须是 acquire、heartbeat 或 release。');
    },
  },
  {
    name: 'openpets_show_media',
    label: 'OpenPets 展示媒体',
    description: '在桌面宠物旁展示一张本地图片或 GIF（绝对路径），可附带文字、表情、停留时长与点击链接。',
    parameters: objectSchema({
      path: str('本地媒体文件的绝对路径。'),
      message: opt(str('可选：随媒体一起显示的说明文字。')),
      reaction: opt(str(`可选表情，取值：${allowedReactions.join('、')}。`)),
      durationMs: opt(int('可选停留时长（毫秒）。', { minimum: 500, maximum: 60_000 })),
      clickUrl: opt(str('可选：点击媒体时打开的链接。')),
      leaseId: opt(str('可选：租约 ID。')),
    }, ['path']),
    meta: SHOW_META,
    async run(client, args) {
      const result = await client.showMedia(args.path, {
        ...(typeof args.message === 'string' ? { message: args.message } : {}),
        ...(typeof args.reaction === 'string' ? { reaction: args.reaction } : {}),
        ...(typeof args.durationMs === 'number' ? { durationMs: args.durationMs } : {}),
        ...(typeof args.clickUrl === 'string' ? { clickUrl: args.clickUrl } : {}),
        ...(typeof args.leaseId === 'string' ? { leaseId: args.leaseId } : {}),
      });
      return ok('已在桌面宠物旁展示媒体。', result);
    },
  },
];

/** 插件入口：注册 OpenPets 工具与 openpets-companion 技能。 */
export const main = {
  name: '@open-pets/client',
  inject: ['tools', 'skills'],
  apply,
};

export default main;

async function apply(ctx) {
  const disposers = [];
  try {
    for (const tool of TOOLS) {
      disposers.push(ctx.tools.register({
        name: tool.name,
        label: tool.label,
        description: tool.description,
        parameters: tool.parameters,
        meta: { ...tool.meta },
        async execute(args) {
          const input = isRecord(args) ? args : {};
          return withClient((client) => tool.run(client, input));
        },
      }));
    }
    disposers.push(ctx.skills.register({
      name: 'openpets-companion',
      description: SKILL_DESCRIPTION,
      body: SKILL_BODY,
    }));
  } catch (error) {
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch {
        // 清理失败不掩盖原始错误。
      }
    }
    throw error;
  }

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch {
        // 卸载时忽略单个注册器的失败。
      }
    }
  };
}

export { createOpenPetsClient, OpenPetsClientError, allowedReactions };

// AGH 社区插件：Browser View。
//
// 上游包是一个 Web GUI 的右侧栏实时浏览器视图：宿主半侧持有 CDP 连接、标签注册和
// 十六个 agent 工具，浏览器半侧把 screencast 帧推到侧栏。AGH 宿主没有同源的 web
// 路由面，因此这里保留 agent 真正使用的那一面：
//   - tools：browser_* 工具，参数用 TypeBox 形状（带 TypeBox.Kind），返回
//     { content: [{ type: 'text' }, { type: 'image' }] }，失败时附加 isError；
//   - skills：捆绑 browser-view 技能，说明快照 ref 的生命周期、动作可点性与取证口径。
// 默认隔离：插件自己启动一个无头 Chromium（临时 profile），realBrowserEnabled 打开后才
// 附着到你自己开的调试端口；两种模式都只接受 loopback 端点。
// 截图随工具结果作为图片块回到对话，不落盘；只有超长快照文本溢出到私有临时文件。
// exposeDebugTools（默认开，AGH_BROWSER_VIEW_DEBUG_TOOLS=0 关闭）只注册十二个核心浏览工具，
// 不注册 browser_console / browser_network / browser_network_request / browser_evaluate。

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Browser, BrowserViewError, fetchJson, isLoopbackEndpoint, normalizeEndpoint } from './lib/cdp.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

export const name = 'browser-view';
export const inject = ['tools', 'skills'];

const Kind = Symbol.for('TypeBox.Kind');
const Opt = Symbol.for('TypeBox.Optional');

const str = (extra = {}) => ({ [Kind]: 'String', type: 'string', ...extra });
const num = (extra = {}) => ({ [Kind]: 'Number', type: 'number', ...extra });
const int = (extra = {}) => ({ [Kind]: 'Integer', type: 'integer', ...extra });
const bool = (extra = {}) => ({ [Kind]: 'Boolean', type: 'boolean', ...extra });
const optional = (schema) => ({ ...schema, [Opt]: 'Optional' });
const object = (properties) => {
  const required = Object.keys(properties).filter((key) => properties[key]?.[Opt] === undefined);
  return { [Kind]: 'Object', type: 'object', additionalProperties: false, properties, ...(required.length ? { required } : {}) };
};

const TAB = optional(str({ description: '目标标签页 id；省略时用本会话当前标签页' }));
const SUMMARY = optional(str({ description: '一句话说明这次动作' }));

const text = (value) => ({ content: [{ type: 'text', text: String(value ?? '') }] });
const failure = (value) => ({ content: [{ type: 'text', text: String(value ?? '') }], isError: true });
const json = (value) => text(JSON.stringify(value, null, 2));

const RO_META = { isReadOnly: true, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true };
const ACT_META = { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true };
const CLOSE_META = { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: true };

function message(err) {
  if (err instanceof BrowserViewError) return err.message;
  return err?.message ? String(err.message) : String(err);
}

// 页面内执行的快照：一次观察内给节点发 ref，ref 指向具体元素，页面换掉后立即失效。
const SNAPSHOT_SRC = `(function (opts) {
  var MAX = Math.max(1, Math.min(4000, opts.max_nodes || 4000));
  var rev = (window.__aghBvRevision || 0) + 1;
  window.__aghBvRevision = rev;
  var refs = new Map();
  window.__aghBvRefs = refs;
  var q = (opts.query || '').toLowerCase();
  var INTERACTIVE = ['a', 'button', 'input', 'select', 'textarea', 'summary', 'label', 'option', 'details'];
  var nodes = [];
  var matched = 0;
  function walk(el, depth) {
    if (!el || el.nodeType !== 1) return;
    var tag = el.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') return;
    var role = el.getAttribute('role') || '';
    var tabindex = el.getAttribute('tabindex');
    var interactive = INTERACTIVE.indexOf(tag) >= 0 || !!role || tabindex !== null || el.isContentEditable === true;
    var rawText = (el.innerText || '').trim().replace(/\\s+/g, ' ');
    var nodeText = rawText.slice(0, 160);
    var label = el.getAttribute('aria-label') || el.getAttribute('name') || el.getAttribute('placeholder') || el.getAttribute('title') || '';
    var value = 'value' in el ? String(el.value == null ? '' : el.value).slice(0, 120) : '';
    var r = el.getBoundingClientRect();
    var box = { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
    var states = [];
    if (el.disabled) states.push('disabled');
    if (el.checked) states.push('checked');
    if (el.readOnly) states.push('readonly');
    if (el.required) states.push('required');
    if (box.width === 0 || box.height === 0) states.push('zero-size');
    var haystack = (tag + ' ' + (el.id || '') + ' ' + (typeof el.className === 'string' ? el.className : '') + ' ' + role + ' ' + label + ' ' + nodeText).toLowerCase();
    var match = !q || haystack.indexOf(q) >= 0;
    if (match) matched += 1;
    if (match && nodes.length < MAX) {
      var ref = nodes.length + 1;
      refs.set(ref, el);
      var entry = { ref: ref, tag: tag, depth: depth, interactive: interactive, box: box };
      if (el.id) entry.id = el.id;
      var cls = typeof el.className === 'string' ? el.className.split(/\\s+/).filter(Boolean) : [];
      if (cls.length) entry.classes = cls;
      if (role) entry.role = role;
      if (label) entry.name = label;
      if (nodeText) entry.text = nodeText;
      if (value) entry.value = value;
      if (states.length) entry.states = states;
      nodes.push(entry);
    }
    var children = el.children || [];
    for (var i = 0; i < children.length; i += 1) walk(children[i], depth + 1);
  }
  walk(document.body || document.documentElement, 0);
  return {
    revision: rev,
    url: location.href,
    title: document.title,
    nodes: nodes,
    truncated: matched > nodes.length,
    matched: matched
  };
})`;

// 动作前等待目标「可见 / 可用 / 未被遮挡」，超时给出具体原因。
const ACTIONABLE_SRC = `(async function (opts) {
  var deadline = Date.now() + (opts.timeout_ms || 5000);
  var last = 'not-actionable';
  for (;;) {
    var el = null;
    if (opts.selector) {
      el = document.querySelector(opts.selector);
      if (!el) last = 'selector-not-found';
    } else {
      var refs = window.__aghBvRefs;
      if (!refs) return { error: 'no-snapshot' };
      el = refs.get(opts.ref);
      if (!el) last = 'unknown-ref';
    }
    if (el) {
      if (!el.isConnected) last = 'detached';
      else {
        el.scrollIntoView({ block: 'center', inline: 'center' });
        var r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) last = 'not-visible';
        else if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') last = 'disabled';
        else {
          var x = r.x + r.width / 2;
          var y = r.y + r.height / 2;
          if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) last = 'outside-viewport';
          else {
            var hit = document.elementFromPoint(x, y);
            if (!hit) last = 'covered';
            else if (hit === el || el.contains(hit) || hit.contains(el)) {
              return { x: x, y: y, width: r.width, height: r.height };
            } else last = 'covered';
          }
        }
      }
    }
    if (Date.now() >= deadline) return { error: last };
    await new Promise(function (resolve) { setTimeout(resolve, 100); });
  }
})`;

const KEY_CODES = {
  Enter: { vk: 13, text: '\r' },
  Tab: { vk: 9 },
  Escape: { vk: 27 },
  Backspace: { vk: 8 },
  Delete: { vk: 46 },
  ArrowUp: { vk: 38 },
  ArrowDown: { vk: 40 },
  ArrowLeft: { vk: 37 },
  ArrowRight: { vk: 39 },
  Home: { vk: 36 },
  End: { vk: 35 },
  PageUp: { vk: 33 },
  PageDown: { vk: 34 },
  ' ': { vk: 32, code: 'Space', text: ' ' },
};

// CDP 的 code 是 DOM code 字符串（Enter / Space / KeyA），虚拟键码单独放在 windowsVirtualKeyCode。
function keyParts(key) {
  const named = KEY_CODES[key];
  if (named) return { key, code: named.code || key, vk: named.vk, text: named.text, printable: named.text !== undefined };
  if (key.length === 1) {
    const upper = key.toUpperCase();
    const code = /[A-Z]/.test(upper) ? `Key${upper}` : /[0-9]/.test(upper) ? `Digit${upper}` : key;
    return { key, code, vk: upper.charCodeAt(0), text: key, printable: true };
  }
  return { key, code: key, vk: 0, text: undefined, printable: false };
}

const ACTION_REASONS = {
  'no-snapshot': '页面还没有快照：先 browser_snapshot，再用返回的 ref',
  'unknown-ref': 'ref 不在最近一次快照里：重新 browser_snapshot',
  'selector-not-found': 'selector 未匹配到元素',
  detached: '目标元素已从文档里移除，旧 ref 失效，请重新快照',
  'not-visible': '目标元素盒子为 0（被隐藏或折叠），不可操作',
  disabled: '目标元素处于 disabled 状态',
  'outside-viewport': '目标元素不在当前视口内',
  covered: '目标元素的落点被其他元素遮挡',
  'not-actionable': '目标在超时前没有变为可操作',
};

// 超长快照文本溢出到私有临时目录（0700/0600），卸载时整目录删除。
const OVERFLOW_DIR = join(process.env.TMPDIR || '/tmp', `agh-browser-view-${process.pid}`);

function writeOverflow(toolName, value) {
  const dir = join(OVERFLOW_DIR, toolName);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `result-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
  writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
  return file;
}

function pruneOverflow() {
  try { rmSync(OVERFLOW_DIR, { recursive: true, force: true }); } catch { /* 目录已不存在 */ }
}

const INLINE_BUDGET = 120_000;

function signature(node) {
  return [node.tag, node.id || '', node.role || '', node.name || '', node.text || '', node.box?.x, node.box?.y, node.box?.width, node.box?.height].join('|');
}

function deltaOf(prev, current) {
  const prevSigs = new Set(prev.nodes.map(signature));
  const currSigs = new Set(current.nodes.map(signature));
  const prevByRef = new Map(prev.nodes.map((node) => [node.ref, node]));
  const added = current.nodes.filter((node) => !prevSigs.has(signature(node)));
  const removedRefs = prev.nodes.filter((node) => !currSigs.has(signature(node))).map((node) => node.ref);
  const changed = current.nodes.filter((node) => {
    const before = prevByRef.get(node.ref);
    return before !== undefined && signature(before) !== signature(node);
  });
  return { added, changed, removedRefs, unchanged: current.nodes.length - added.length - changed.length };
}

export function apply(ctx, options = {}) {
  const config = {
    realBrowserEnabled: options.realBrowserEnabled === true || process.env.AGH_BROWSER_VIEW_REAL_BROWSER === '1',
    cdpEndpoint: normalizeEndpoint(options.cdpEndpoint || process.env.AGH_BROWSER_VIEW_CDP || 'http://127.0.0.1:9222'),
    idleCloseDays: Number.isFinite(options.idleCloseDays) ? Number(options.idleCloseDays) : 3,
    // 诊断工具开关：省略即注册全部十六个；显式 false 或环境变量 0 只留核心十二个。
    exposeDebugTools: options.exposeDebugTools !== undefined
      ? options.exposeDebugTools !== false
      : process.env.AGH_BROWSER_VIEW_DEBUG_TOOLS !== '0',
    logger: ctx?.logger,
  };
  // 隔离模式（默认）自己起 Chromium；realBrowserEnabled 才附着到用户已开的调试端口。
  const browser = new Browser({
    endpoint: config.cdpEndpoint,
    launch: !config.realBrowserEnabled,
    logger: config.logger,
  });
  const snapshots = new Map();
  const disposers = [];

  const register = (tool) => {
    if (ctx?.tools && typeof ctx.tools.register === 'function') disposers.push(ctx.tools.register(tool));
  };
  // 诊断工具（控制台 / 网络 / 表达式）只在 exposeDebugTools 打开时注册。
  const registerIfDebug = (tool) => { if (config.exposeDebugTools) register(tool); };

  // 只读工具不隐式启动浏览器进程：没有浏览器时它们如实报错，由首个动作工具负责拉起。
  const readSession = (tabId) => browser.sessionFor(tabId, { allowLaunch: false });
  const actionSession = (tabId) => browser.sessionFor(tabId, { allowLaunch: true });

  async function snapshotOf(target, opts = {}) {
    const snap = await target.evaluate(`(${SNAPSHOT_SRC})(${JSON.stringify(opts)})`);
    return { tabId: target.targetId, ...snap };
  }

  async function actionPoint(target, args, what) {
    if (args.x !== undefined && args.y !== undefined) return { x: args.x, y: args.y };
    if (args.ref === undefined && !args.selector) {
      throw new BrowserViewError(`${what}需要 ref、selector 或 x/y 之一来定位目标`);
    }
    const point = await target.evaluate(`(${ACTIONABLE_SRC})(${JSON.stringify({
      ref: args.ref ?? null,
      selector: args.selector ?? null,
      timeout_ms: args.timeout_ms || 5_000,
    })})`);
    if (point?.error) throw new BrowserViewError(ACTION_REASONS[point.error] || `目标不可操作：${point.error}`);
    return point;
  }

  async function observe(target, extra = {}) {
    browser.touch(target.targetId);
    const info = await target.evaluate('({ url: location.href, title: document.title, revision: window.__aghBvRevision || 0 })');
    return { tabId: target.targetId, ...info, ...extra };
  }

  register({
    name: 'browser_status',
    description: '报告浏览器视图的连接状态：模式（隔离 / 附着真实浏览器）、CDP 端点、是否可达、浏览器版本与已挂载标签页数。',
    parameters: object({}),
    meta: RO_META,
    async execute() {
      const out = {
        mode: config.realBrowserEnabled ? 'attach' : 'isolated',
        endpoint: config.realBrowserEnabled ? config.cdpEndpoint : 'spawned per launch (OS-assigned loopback port)',
        reachable: false,
        attachedTabs: browser.sessions.size,
        ownedTabs: [...browser.owned],
        idleCloseDays: config.idleCloseDays,
        debugTools: config.exposeDebugTools,
      };
      try {
        if (config.realBrowserEnabled) {
          if (!isLoopbackEndpoint(config.cdpEndpoint)) {
            throw new BrowserViewError(`refusing non-loopback devtools endpoint ${config.cdpEndpoint}; only 127.0.0.1, localhost or ::1 is accepted`);
          }
          const version = await fetchJson(`${config.cdpEndpoint}/json/version`, { timeoutMs: 1_500 });
          out.browser = version.Browser;
          out.protocolVersion = version['Protocol-Version'];
        } else if (browser.socket && !browser.socket.closed) {
          out.browser = browser.browserInfo?.browser;
          out.spawnedPort = browser.devtoolsPort;
          out.profile = browser.profileDir;
        } else {
          out.connectError = 'the throwaway Chromium has not been started yet';
        }
        out.reachable = config.realBrowserEnabled || Boolean(browser.socket && !browser.socket.closed);
        if (!config.realBrowserEnabled && browser.chromeBin) {
          out.chromeBinary = browser.chromeBin;
          out.sandboxDisabled = browser.sandboxDisabled === true;
        }
      } catch (err) {
        out.connectError = message(err);
        out.hint = config.realBrowserEnabled
          ? 'realBrowserEnabled 已打开：先用 --remote-debugging-port 启动 Chrome，并给它一个非默认 --user-data-dir。'
          : '隔离模式会自动找本机 Chromium（安装位置、PATH、Playwright/Puppeteer/AGH 自带浏览器缓存）；找不到时用 AGH_BROWSER_VIEW_CHROME 或 CHROME_PATH 指定可执行文件。';
      }
      return json(out);
    },
  });

  register({
    name: 'browser_tabs',
    description: '列出 CDP 端点上的页面标签页（id、标题、URL），并标出哪些是本插件打开的（owned）。',
    parameters: object({}),
    meta: RO_META,
    async execute() {
      try {
        // 隔离模式下浏览器是懒启动的：还没有进程时如实返回空列表，不报错也不拉起浏览器。
        if (!config.realBrowserEnabled && !browser.isRunning()) {
          return json({ endpoint: null, activeTabId: null, tabs: [], note: '隔离模式下还没有启动一次性 Chromium；首个动作工具（如 browser_navigate）会启动它。' });
        }
        const targets = await browser.targets({ allowLaunch: false });
        return json({
          endpoint: config.realBrowserEnabled ? config.cdpEndpoint : 'spawned per launch (OS-assigned loopback port)',
          activeTabId: targets[0]?.id ?? null,
          tabs: targets.map((t) => ({ tabId: t.id, title: t.title, url: t.url, owned: browser.owns(t.id) })),
        });
      } catch (err) {
        return failure(`无法列出标签页：${message(err)}`);
      }
    },
  });

  register({
    name: 'browser_navigate',
    description: '在标签页里打开一个 URL（http/https/data/about/file 均可）并等页面进入 interactive/complete；new_tab=true 时另开一页。',
    parameters: object({
      url: str({ description: '要打开的地址' }),
      new_tab: optional(bool({ description: '在新标签页里打开，并把它作为本会话的当前页' })),
      tabId: TAB,
    }),
    meta: ACT_META,
    async execute(args) {
      try {
        const url = String(args.url || '').trim();
        if (!url) return failure('url 不能为空');
        let tabId = args.new_tab ? await browser.newTab(url) : undefined;
        if (!tabId) tabId = args.tabId;
        const target = await actionSession(tabId);
        if (!args.new_tab) await target.send('Page.navigate', { url }, { timeoutMs: 30_000 });
        const loaded = await target.waitForLoad(20_000);
        return json({ ...(await observe(target)), loaded });
      } catch (err) {
        return failure(`导航失败：${message(err)}`);
      }
    },
  });

  register({
    name: 'browser_snapshot',
    description: '抓一份可点击的 DOM 快照：每个节点带 depth-first ref、盒子、角色与状态。给 since_revision 且仍是上一次修订时返回增量。ref 只对本次观察有效。',
    parameters: object({
      query: optional(str({ description: '按标签/文本/角色/类名过滤' })),
      max_nodes: optional(int({ minimum: 1, maximum: 4000, description: '返回节点上限，默认 4000' })),
      since_revision: optional(int({ description: '上一次快照的 revision；仍是当前修订时只返回增量' })),
      tabId: TAB,
    }),
    meta: RO_META,
    async execute(args) {
      try {
        const target = await readSession(args.tabId);
        const snap = await snapshotOf(target, { query: args.query || '', max_nodes: args.max_nodes || 4000 });
        const previous = snapshots.get(target.targetId);
        snapshots.set(target.targetId, { revision: snap.revision, nodes: snap.nodes });
        const payload = { ...snap };
        if (args.since_revision !== undefined) {
          payload.delta = previous && previous.revision === args.since_revision
            ? deltaOf(previous, snap)
            : { stale: true, expected_revision: args.since_revision, current_revision: snap.revision };
        }
        const rendered = JSON.stringify(payload, null, 2);
        if (rendered.length > INLINE_BUDGET) {
          const file = writeOverflow('snapshot', payload);
          const inline = { ...payload, nodes: payload.nodes.slice(0, 200), truncated: true, overflowPath: file };
          return json(inline);
        }
        return text(rendered);
      } catch (err) {
        return failure(`快照失败：${message(err)}`);
      }
    },
  });

  register({
    name: 'browser_find',
    description: '只在快照里找匹配节点（比整页快照省 token），返回 ref、标签、角色、文本和盒子，可直接喂给 browser_click。',
    parameters: object({
      query: str({ description: '要匹配的文本、标签、角色或类名' }),
      limit: optional(int({ minimum: 1, maximum: 200, description: '最多返回多少条，默认 40' })),
      tabId: TAB,
    }),
    meta: RO_META,
    async execute(args) {
      try {
        const target = await readSession(args.tabId);
        const snap = await snapshotOf(target, { query: args.query, max_nodes: args.limit || 40 });
        snapshots.set(target.targetId, { revision: snap.revision, nodes: snap.nodes });
        return json({ tabId: target.targetId, revision: snap.revision, url: snap.url, nodes: snap.nodes, matched: snap.matched, truncated: snap.truncated });
      } catch (err) {
        return failure(`查找失败：${message(err)}`);
      }
    },
  });

  register({
    name: 'browser_click',
    description: '点击 ref / selector / 视口坐标处的元素：先等它可见、可用且未被遮挡（可设 timeout_ms），再派发真实鼠标事件。',
    parameters: object({
      ref: optional(int({ description: '最近一次 browser_snapshot 里的 depth-first ref' })),
      selector: optional(str({ description: '已知元素时的 CSS 选择器' })),
      x: optional(num()),
      y: optional(num()),
      timeout_ms: optional(int({ minimum: 0, maximum: 30000, description: '等待目标可操作的上限，默认 5000' })),
      tabId: TAB,
      summary: SUMMARY,
    }),
    meta: ACT_META,
    async execute(args) {
      try {
        const target = await actionSession(args.tabId);
        const point = await actionPoint(target, args, '点击');
        const base = { x: point.x, y: point.y, button: 'left', clickCount: 1 };
        await target.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
        await target.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
        await target.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
        await new Promise((resolve) => setTimeout(resolve, 120));
        return json(await observe(target, { clickedAt: { x: Math.round(point.x), y: Math.round(point.y) } }));
      } catch (err) {
        return failure(`点击失败：${message(err)}`);
      }
    },
  });

  register({
    name: 'browser_hover',
    description: '把鼠标移到 ref / selector / 坐标处的元素上并停留，同样等待它可见、可用且未被遮挡。',
    parameters: object({
      ref: optional(int()),
      selector: optional(str()),
      x: optional(num()),
      y: optional(num()),
      timeout_ms: optional(int({ minimum: 0, maximum: 30000 })),
      tabId: TAB,
    }),
    meta: ACT_META,
    async execute(args) {
      try {
        const target = await actionSession(args.tabId);
        const point = await actionPoint(target, args, '悬停');
        await target.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
        await new Promise((resolve) => setTimeout(resolve, 150));
        return json(await observe(target, { hoveredAt: { x: Math.round(point.x), y: Math.round(point.y) } }));
      } catch (err) {
        return failure(`悬停失败：${message(err)}`);
      }
    },
  });

  register({
    name: 'browser_type',
    description: '写入文本：给 ref / selector / 坐标时先聚焦该元素再插入；什么都不给就写进当前焦点元素。submit=true 补一个回车。',
    parameters: object({
      text: str({ description: '要写入的文本' }),
      ref: optional(int()),
      selector: optional(str()),
      x: optional(num()),
      y: optional(num()),
      submit: optional(bool({ description: '写完按回车' })),
      timeout_ms: optional(int({ minimum: 0, maximum: 30000 })),
      tabId: TAB,
    }),
    meta: ACT_META,
    async execute(args) {
      try {
        const target = await actionSession(args.tabId);
        const hasTarget = args.ref !== undefined || args.selector || args.x !== undefined || args.y !== undefined;
        if (hasTarget) {
          const point = await actionPoint(target, args, '输入');
          await target.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
          await target.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
        }
        await target.send('Input.insertText', { text: String(args.text ?? '') });
        if (args.submit) {
          const enter = keyParts('Enter');
          await target.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: enter.vk });
          await target.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: enter.vk });
        }
        await new Promise((resolve) => setTimeout(resolve, 120));
        const value = await target.evaluate('(document.activeElement && "value" in document.activeElement) ? String(document.activeElement.value) : ""');
        return json(await observe(target, { typed: String(args.text ?? '').length, activeValue: String(value).slice(0, 200) }));
      } catch (err) {
        return failure(`输入失败：${message(err)}`);
      }
    },
  });

  register({
    name: 'browser_press',
    description: '向页面派发一次按键（Enter、Tab、Escape、方向键、PageDown 或单个字符）。',
    parameters: object({ key: str({ description: '键名，如 Enter / Tab / ArrowDown / a' }), tabId: TAB }),
    meta: ACT_META,
    async execute(args) {
      try {
        const target = await actionSession(args.tabId);
        const parts = keyParts(String(args.key || ''));
        const common = { key: parts.key, code: parts.code, windowsVirtualKeyCode: parts.vk, nativeVirtualKeyCode: parts.vk };
        await target.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...common });
        if (parts.text !== undefined) await target.send('Input.dispatchKeyEvent', { type: 'char', text: parts.text, ...common });
        await target.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common });
        await new Promise((resolve) => setTimeout(resolve, 100));
        return json(await observe(target, { pressed: parts.key }));
      } catch (err) {
        return failure(`按键失败：${message(err)}`);
      }
    },
  });

  register({
    name: 'browser_scroll',
    description: '在 ref / selector / 坐标处滚动鼠标滚轮（默认向下 600px），返回滚动位置。',
    parameters: object({
      ref: optional(int()),
      selector: optional(str()),
      x: optional(num()),
      y: optional(num()),
      delta_y: optional(num({ description: '纵向像素，正数向下' })),
      delta_x: optional(num()),
      timeout_ms: optional(int({ minimum: 0, maximum: 30000 })),
      tabId: TAB,
    }),
    meta: ACT_META,
    async execute(args) {
      try {
        const target = await actionSession(args.tabId);
        let point;
        if (args.x !== undefined && args.y !== undefined) point = { x: args.x, y: args.y };
        else if (args.ref !== undefined || args.selector) point = await actionPoint(target, args, '滚动');
        else point = await target.evaluate('({ x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 2) })');
        await target.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: point.x,
          y: point.y,
          deltaX: args.delta_x ?? 0,
          deltaY: args.delta_y ?? 600,
        });
        await new Promise((resolve) => setTimeout(resolve, 150));
        const pos = await target.evaluate('({ scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) })');
        return json(await observe(target, pos));
      } catch (err) {
        return failure(`滚动失败：${message(err)}`);
      }
    },
  });

  register({
    name: 'browser_wait',
    description: '等到所有给定条件同时成立（文本、选择器、URL、选择器状态），超时返回 isError 并说明等了什么。',
    parameters: object({
      text: optional(str({ description: '页面可见文本包含该串' })),
      selector: optional(str({ description: 'CSS 选择器' })),
      url: optional(str({ description: '当前 URL 包含该串' })),
      state: optional(str({ enum: ['attached', 'visible', 'hidden', 'detached'], description: '与 selector 搭配的等待状态' })),
      timeout_ms: optional(int({ minimum: 100, maximum: 30000 })),
      poll_ms: optional(int({ minimum: 50, maximum: 2000, description: '轮询间隔，默认 200' })),
      tabId: TAB,
    }),
    meta: RO_META,
    async execute(args) {
      try {
        const target = await readSession(args.tabId);
        if (!args.text && !args.selector && !args.url) return failure('browser_wait 至少需要 text、selector 或 url 之一');
        const deadline = Date.now() + Math.min(30_000, args.timeout_ms || 5_000);
        const checks = [];
        if (args.text) checks.push(`((document.body && document.body.innerText) || '').includes(${JSON.stringify(args.text)})`);
        if (args.url) checks.push(`location.href.includes(${JSON.stringify(args.url)})`);
        if (args.selector) {
          const sel = JSON.stringify(args.selector);
          const state = args.state || 'visible';
          if (state === 'attached') checks.push(`!!document.querySelector(${sel})`);
          else if (state === 'detached') checks.push(`!document.querySelector(${sel})`);
          else if (state === 'hidden') checks.push(`(function(){ var el = document.querySelector(${sel}); if (!el) return false; var r = el.getBoundingClientRect(); return r.width === 0 || r.height === 0; })()`);
          else checks.push(`(function(){ var el = document.querySelector(${sel}); if (!el) return false; var r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })()`);
        }
        const expr = checks.join(' && ');
        const poll = args.poll_ms || 200;
        while (Date.now() < deadline) {
          const hit = await target.evaluate(expr);
          if (hit) return json(await observe(target, { matched: true }));
          await new Promise((resolve) => setTimeout(resolve, poll));
        }
        return failure(`等待超时（${args.timeout_ms || 5000}ms，全部条件需同时成立）：${JSON.stringify({ text: args.text, selector: args.selector, url: args.url, state: args.state })}`);
      } catch (err) {
        return failure(`等待失败：${message(err)}`);
      }
    },
  });

  registerIfDebug({
    name: 'browser_evaluate',
    description: '在页面里执行一个有界表达式并返回 JSON 结果；超过 max_chars 截断并标记 truncated，完整结果写入私有溢出文件。',
    parameters: object({
      expression: str({ description: '要执行的表达式，可用 await' }),
      max_chars: optional(int({ minimum: 100, maximum: 200000 })),
      tabId: TAB,
    }),
    meta: ACT_META,
    async execute(args) {
      try {
        const target = await actionSession(args.tabId);
        const value = await target.evaluate(String(args.expression || ''));
        let rendered;
        if (value === undefined) rendered = 'undefined';
        else if (typeof value === 'string') rendered = value;
        else {
          try { rendered = JSON.stringify(value); } catch { rendered = String(value); }
          if (rendered === undefined) rendered = String(value);
        }
        const limit = args.max_chars || 20_000;
        const truncated = rendered.length > limit;
        const out = { tabId: target.targetId, truncated, result: truncated ? rendered.slice(0, limit) : rendered };
        if (truncated) out.overflowPath = writeOverflow('evaluate', { result: rendered });
        return json(out);
      } catch (err) {
        return failure(`表达式执行失败：${message(err)}`);
      }
    },
  });

  register({
    name: 'browser_screenshot',
    description: '截取当前视口（或 clip 区域）为 PNG/JPEG，图片本身随工具结果回到对话；clip 必须落在视口内，越界明确报错。',
    parameters: object({
      format: optional(str({ enum: ['png', 'jpeg'], description: '默认 png' })),
      quality: optional(int({ minimum: 1, maximum: 100 })),
      clip: optional(object({ x: num(), y: num(), width: num(), height: num() })),
      scale: optional(num({ minimum: 0.1, maximum: 4 })),
      tabId: TAB,
    }),
    meta: RO_META,
    async execute(args) {
      try {
        const target = await readSession(args.tabId);
        const format = args.format === 'jpeg' ? 'jpeg' : 'png';
        const viewport = await target.evaluate('({ width: window.innerWidth, height: window.innerHeight })');
        if (args.clip) {
          const { x, y, width, height } = args.clip;
          if (x < 0 || y < 0 || x + width > viewport.width || y + height > viewport.height) {
            return failure(`clip 越界：${JSON.stringify(args.clip)} 不在视口 ${JSON.stringify(viewport)} 内；越界区域从未渲染，不做截图`);
          }
        }
        const params = { format };
        if (format === 'jpeg') params.quality = args.quality || 90;
        if (args.clip) params.clip = { ...args.clip, scale: args.scale || 2 };
        const shot = await target.send('Page.captureScreenshot', params, { timeoutMs: 30_000 });
        const data = String(shot.data || '');
        if (!data) return failure('截图返回了空图像');
        const bytes = Buffer.from(data, 'base64').length;
        const header = { tabId: target.targetId, format, bytes, mediaType: `image/${format}`, clip: args.clip ?? null, scale: args.clip ? (args.scale || 2) : 1 };
        if (format === 'jpeg' && bytes > 3_500_000) {
          return failure(`截图 ${bytes} 字节，超过单次工具结果预算；用 clip 缩小区域或换 png`);
        }
        return {
          content: [
            { type: 'text', text: JSON.stringify(header, null, 2) },
            { type: 'image', data, mimeType: `image/${format}` },
          ],
        };
      } catch (err) {
        return failure(`截图失败：${message(err)}`);
      }
    },
  });

  registerIfDebug({
    name: 'browser_console',
    description: '读页面控制台环形缓冲（最近 200 条）：级别、文本、来源位置与时间戳。',
    parameters: object({ limit: optional(int({ minimum: 1, maximum: 200 })), tabId: TAB }),
    meta: RO_META,
    async execute(args) {
      try {
        await browser.connect({ allowLaunch: false });
        const target = await browser.sessionFor(args.tabId, { allowLaunch: false });
        const entries = target.console.slice(-(args.limit || 50));
        return json({ tabId: target.targetId, total: target.console.length, entries });
      } catch (err) {
        return failure(`读取控制台失败：${message(err)}`);
      }
    },
  });

  registerIfDebug({
    name: 'browser_network',
    description: '读网络环形缓冲（最近 200 条）：请求 id、方法、URL、状态码、类型；再用 browser_network_request 取详情。',
    parameters: object({ limit: optional(int({ minimum: 1, maximum: 200 })), tabId: TAB }),
    meta: RO_META,
    async execute(args) {
      try {
        await browser.connect({ allowLaunch: false });
        const target = await browser.sessionFor(args.tabId, { allowLaunch: false });
        const limit = args.limit || 50;
        const entries = target.network.slice(-limit).map((entry) => ({ ...entry }));
        return json({ tabId: target.targetId, total: target.network.length, entries });
      } catch (err) {
        return failure(`读取网络记录失败：${message(err)}`);
      }
    },
  });

  registerIfDebug({
    name: 'browser_network_request',
    description: '按 browser_network 里的序号或 requestId 取一条请求的响应头、请求头和有限长度的响应体。',
    parameters: object({
      index: optional(int({ description: 'browser_network 里每条记录的绝对 index（环形序号）；不要按倒数位置换算' })),
      requestId: optional(str()),
      max_chars: optional(int({ minimum: 100, maximum: 100000 })),
      tabId: TAB,
    }),
    meta: RO_META,
    async execute(args) {
      try {
        await browser.connect({ allowLaunch: false });
        const target = await browser.sessionFor(args.tabId, { allowLaunch: false });
        const recent = target.network.slice(-50);
        const entry = args.requestId
          ? target.networkById.get(args.requestId)
          : target.network.find((item) => item.index === (args.index ?? recent[recent.length - 1]?.index));
        if (!entry) return failure('没有找到该请求：先 browser_network 看每条记录的 index，再用 index 或 requestId 取详情');
        const out = { ...entry };
        if (entry.requestId) {
          try {
            const body = await target.send('Network.getResponseBody', { requestId: entry.requestId }, { timeoutMs: 5_000 });
            const raw = body.base64Encoded ? Buffer.from(body.body || '', 'base64').toString('utf8') : String(body.body || '');
            const max = args.max_chars || 4_000;
            out.body = raw.slice(0, max);
            out.bodyTruncated = raw.length > max;
          } catch (err) {
            out.bodyError = message(err);
          }
        }
        return json(out);
      } catch (err) {
        return failure(`读取请求详情失败：${message(err)}`);
      }
    },
  });

  register({
    name: 'browser_close',
    description: '关闭本插件打开、并给出 tabId 的那一页；不给 tabId 时关掉本插件的全部自有标签页，返回 closed 列表。不会关闭你自己打开的页面。',
    parameters: object({ tabId: optional(str({ description: '要关闭的标签页 id' })) }),
    meta: CLOSE_META,
    async execute(args) {
      try {
        // 没有浏览器就没有自有标签页：清理成功返回空列表，不启动浏览器。
        if (!browser.isRunning()) return text('没有本插件打开、需要关闭的标签页。');
        const result = await browser.closeTab(args.tabId);
        if (result.closed.length === 0) return text('没有本插件打开、需要关闭的标签页。');
        return json(result);
      } catch (err) {
        return failure(`关闭失败：${message(err)}`);
      }
    },
  });

  if (config.idleCloseDays > 0) {
    const sweepMs = Number(process.env.AGH_BROWSER_VIEW_IDLE_SWEEP_MS) > 0 ? Number(process.env.AGH_BROWSER_VIEW_IDLE_SWEEP_MS) : 600_000;
    const sweep = setInterval(() => {
      // 只回收插件自己打开、且超过 idleCloseDays 没有工具碰过的页；附着模式一律不动。
      if (config.realBrowserEnabled) return;
      const idle = browser.idleTargets(config.idleCloseDays);
      for (const tabId of idle) {
        void browser.closeTab(tabId).catch(() => undefined);
      }
    }, sweepMs);
    sweep.unref?.();
    disposers.push(() => clearInterval(sweep));
  }

  if (ctx?.skills && typeof ctx.skills.register === 'function') {
    try {
      const body = readFileSync(join(HERE, 'SKILL.md'), 'utf8');
      disposers.push(ctx.skills.register({
        name: 'browser-view',
        description: '用 browser_* 工具在真实 Chromium 里验证页面：快照取 ref、点击输入、等待、读控制台与网络、截图留证据。',
        body,
      }));
    } catch {
      /* 技能文件缺失不影响工具面 */
    }
  }

  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of disposers.splice(0).reverse()) {
        try { dispose(); } catch { /* 卸载失败不影响宿主 */ }
      }
      pruneOverflow();
      void browser.dispose();
    }, 'browser-view: tools');
  }
}

// 与上游一致：四个诊断工具与十二个核心工具分开列出，便于宿主按开关核对。
export const BROWSER_DEBUG_TOOL_NAMES = [
  'browser_evaluate',
  'browser_console',
  'browser_network',
  'browser_network_request',
];

export const BROWSER_CORE_TOOL_NAMES = [
  'browser_navigate',
  'browser_click',
  'browser_hover',
  'browser_type',
  'browser_press',
  'browser_scroll',
  'browser_snapshot',
  'browser_find',
  'browser_wait',
  'browser_screenshot',
  'browser_tabs',
  'browser_close',
];

export const BROWSER_TOOL_NAMES = [
  'browser_status',
  ...BROWSER_CORE_TOOL_NAMES,
  ...BROWSER_DEBUG_TOOL_NAMES,
];

export const main = { name, inject, apply };
export default main;



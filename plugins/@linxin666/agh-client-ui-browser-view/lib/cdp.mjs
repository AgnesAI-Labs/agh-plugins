// CDP 传输层：一个浏览器级 WebSocket、按 target 复用的扁平会话、事件环形缓冲。
// 只用 Node 24 自带的全局 WebSocket 与 fetch，不依赖第三方包。

import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';

const DEFAULT_TIMEOUT_MS = 8_000;

export class BrowserViewError extends Error {}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new BrowserViewError(`${label} timeout after ${ms}ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function fetchJson(url, { timeoutMs = 2_500, redirect = 'error' } = {}) {
  const res = await withTimeout(fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect }), timeoutMs + 250, url);
  if (!res.ok) throw new BrowserViewError(`${url} -> HTTP ${res.status}`);
  return await res.json();
}

export function normalizeEndpoint(value) {
  const raw = String(value || '').trim();
  if (!raw) return 'http://127.0.0.1:9222';
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  return withScheme.replace(/\/+$/, '');
}

export function isLoopbackEndpoint(endpoint) {
  try {
    const { hostname } = new URL(endpoint);
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
  } catch {
    return false;
  }
}

class CdpSocket {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
  }

  static async open(url, { timeoutMs = 8_000 } = {}) {
    if (typeof WebSocket !== 'function') {
      throw new BrowserViewError('this Node runtime has no global WebSocket; Node 22+ is required');
    }
    const socket = new CdpSocket(url);
    const ws = new WebSocket(url);
    socket.ws = ws;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new BrowserViewError(`devtools socket ${url} did not open within ${timeoutMs}ms`)), timeoutMs);
      timer.unref?.();
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', (event) => {
        clearTimeout(timer);
        reject(new BrowserViewError(`devtools socket ${url} failed: ${event?.message || 'connection error'}`));
      }, { once: true });
    });
    ws.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      } catch {
        return;
      }
      if (message.id !== undefined) {
        const entry = socket.pending.get(message.id);
        if (!entry) return;
        socket.pending.delete(message.id);
        if (message.error) {
          entry.reject(new BrowserViewError(`${entry.method}: ${message.error.message || 'protocol error'}`));
        } else {
          entry.resolve(message.result ?? {});
        }
        return;
      }
      for (const listener of socket.listeners) {
        try { listener(message); } catch { /* 监听器失败不影响协议 */ }
      }
    });
    ws.addEventListener('close', () => {
      socket.closed = true;
      for (const [, entry] of socket.pending) entry.reject(new BrowserViewError(`${entry.method}: devtools socket closed`));
      socket.pending.clear();
    });
    return socket;
  }

  send(method, params = {}, sessionId = undefined, { timeoutMs = 20_000 } = {}) {
    if (this.closed || !this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new BrowserViewError(`${method}: devtools socket is not open`));
    }
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BrowserViewError(`${method}: timeout after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        method,
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new BrowserViewError(`${method}: ${err?.message || 'send failed'}`));
      }
    });
  }

  on(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close() {
    this.closed = true;
    try { this.ws?.close(); } catch { /* 已关闭 */ }
  }
}

const CONSOLE_RING = 200;
const NETWORK_RING = 200;

class PageSession {
  constructor(browser, targetId, sessionId) {
    this.browser = browser;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.console = [];
    this.network = [];
    this.networkById = new Map();
    this.revision = 0;
    this.lastTouch = Date.now();
    this.networkSeq = 0;
  }

  send(method, params = {}, opts) {
    return this.browser.socket.send(method, params, this.sessionId, opts);
  }

  pushConsole(entry) {
    this.console.push(entry);
    if (this.console.length > CONSOLE_RING) this.console.splice(0, this.console.length - CONSOLE_RING);
  }

  pushNetwork(entry) {
    this.networkSeq += 1;
    entry.index = this.networkSeq;
    this.network.push(entry);
    if (this.network.length > NETWORK_RING) {
      const dropped = this.network.splice(0, this.network.length - NETWORK_RING);
      for (const item of dropped) this.networkById.delete(item.requestId);
    }
    this.networkById.set(entry.requestId, entry);
  }

  onEvent(message) {
    const { method, params } = message;
    if (method === 'Runtime.consoleAPICalled') {
      const text = (params.args || []).map((arg) => {
        if (arg.value !== undefined) return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value);
        if (arg.description) return String(arg.description);
        return arg.type;
      }).join(' ');
      this.pushConsole({ type: params.type || 'log', text, ts: Date.now() });
    } else if (method === 'Runtime.exceptionThrown') {
      const detail = params.exceptionDetails || {};
      this.pushConsole({
        type: 'exception',
        text: detail.exception?.description || detail.text || 'uncaught exception',
        url: detail.url,
        line: detail.lineNumber,
        ts: Date.now(),
      });
    } else if (method === 'Log.entryAdded') {
      const entry = params.entry || {};
      this.pushConsole({ type: entry.level || 'log', text: entry.text || '', url: entry.url, line: entry.lineNumber, ts: Date.now() });
    } else if (method === 'Network.requestWillBeSent') {
      this.pushNetwork({
        requestId: params.requestId,
        url: params.request?.url,
        method: params.request?.method,
        type: params.type,
        status: null,
        ts: Date.now(),
      });
    } else if (method === 'Network.responseReceived') {
      const existing = this.networkById.get(params.requestId);
      if (existing) {
        existing.status = params.response?.status ?? null;
        existing.mimeType = params.response?.mimeType;
        existing.resourceType = params.type || existing.type;
      }
    } else if (method === 'Network.loadingFailed') {
      const existing = this.networkById.get(params.requestId);
      if (existing) existing.failed = params.errorText || 'loading failed';
    }
  }

  async evaluate(expression, { timeoutMs = 20_000 } = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    }, { timeoutMs });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails;
      throw new BrowserViewError(detail.exception?.description || detail.text || 'page evaluation failed');
    }
    return result.result?.value;
  }

  async waitForLoad(timeoutMs = 15_000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      try {
        const state = await this.evaluate('document.readyState');
        if (state === 'interactive' || state === 'complete') return true;
      } catch { /* 导航中取不到执行上下文，重试 */ }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return false;
  }

  dispose() {
    try { this.browser.socket.send('Target.detachFromTarget', { sessionId: this.sessionId }).catch(() => {}); } catch { /* 忽略 */ }
  }
}

function assertLoopbackSocket(wsUrl) {
  let parsed;
  try {
    parsed = new URL(wsUrl);
  } catch {
    throw new BrowserViewError(`devtools endpoint returned an unparseable webSocketDebuggerUrl: ${wsUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new BrowserViewError('refusing a devtools endpoint that embeds credentials');
  }
  if (!isLoopbackEndpoint(parsed.origin)) {
    throw new BrowserViewError(`refusing a non-loopback devtools socket ${parsed.origin}`);
  }
  if (parsed.pathname !== '/' && !parsed.pathname.startsWith('/devtools/')) {
    throw new BrowserViewError(`refusing a devtools socket with an unexpected path ${parsed.pathname}`);
  }
}

export class Browser {
  constructor({ endpoint, launch = false, chromePath = null, logger = null } = {}) {
    this.endpoint = normalizeEndpoint(endpoint);
    this.launch = launch === true;
    this.chromePath = chromePath || process.env.CHROME_PATH || null;
    this.logger = logger;
    this.socket = null;
    this.sessions = new Map();
    this.owned = new Set();
    this.currentTargetId = null;
    this.child = null;
    this.profileDir = null;
    this.devtoolsPort = null;
    this.wsUrl = null;
    this.exitHandler = null;
    this.unreachableUntil = 0;
    this.lastError = null;
    this.disposed = false;
  }

  log(level, message) {
    try { this.logger?.[level]?.(`[browser-view] ${message}`); } catch { /* 日志失败忽略 */ }
  }

  async connect({ allowLaunch = true } = {}) {
    if (this.socket && !this.socket.closed) return this.socket;
    if (this.launch) {
      if (!allowLaunch) {
        throw new BrowserViewError('isolated mode: no throwaway Chromium is running yet; the first action tool launches one (read-only tools never start a browser)');
      }
      await this.startChrome();
      return this.socket;
    }
    if (!isLoopbackEndpoint(this.endpoint)) {
      throw new BrowserViewError(`refusing non-loopback devtools endpoint ${this.endpoint}; only 127.0.0.1, localhost or ::1 is accepted`);
    }
    const started = Date.now();
    let version;
    try {
      version = await fetchJson(`${this.endpoint}/json/version`, { timeoutMs: 2_500 });
    } catch (err) {
      this.lastError = err?.message || String(err);
      throw new BrowserViewError(`no devtools endpoint at ${this.endpoint}: ${this.lastError}. Start Chrome with --remote-debugging-port, or leave realBrowserEnabled off to use the isolated browser.`);
    }
    const wsUrl = version.webSocketDebuggerUrl;
    if (!wsUrl) throw new BrowserViewError(`devtools endpoint ${this.endpoint} returned no webSocketDebuggerUrl`);
    assertLoopbackSocket(wsUrl);
    this.wsUrl = wsUrl;
    this.socket = await CdpSocket.open(wsUrl);
    this.browserInfo = { browser: version.Browser, protocolVersion: version['Protocol-Version'], endpoint: this.endpoint, connectMs: Date.now() - started };
    this.socket.on((message) => {
      if (!message.sessionId) return;
      this.sessions.get(message.sessionId)?.onEvent(message);
    });
    return this.socket;
  }

  async startChrome() {
    if (this.child && this.socket && !this.socket.closed) return this.socket;
    const bin = this.chromePath || findChrome();
    if (!bin) throw new BrowserViewError('isolated mode is on but no Chrome/Chromium binary was found; install Chrome or set CHROME_PATH, or set realBrowserEnabled to attach to your own browser');
    const profile = `${process.env.TMPDIR || '/tmp'}/agh-browser-view-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--window-size=1280,800',
      'about:blank',
    ];
    const started = Date.now();
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    this.profileDir = profile;
    let banner = '';
    const found = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new BrowserViewError(`${bin} did not report a DevTools endpoint within 12s`)), 12_000);
      timer.unref?.();
      const onData = (chunk) => {
        banner += chunk.toString('utf8');
        const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(banner);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      };
      child.stderr?.on('data', onData);
      child.stdout?.on('data', onData);
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new BrowserViewError(`${bin} exited with code ${code} before exposing DevTools`));
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(new BrowserViewError(`${bin} failed to start: ${err.message}`));
      });
    });
    const wsUrl = await found;
    assertLoopbackSocket(wsUrl);
    this.wsUrl = wsUrl;
    this.devtoolsPort = Number(new URL(wsUrl).port || 0);
    this.socket = await CdpSocket.open(wsUrl);
    this.socket.on((message) => {
      if (!message.sessionId) return;
      this.sessions.get(message.sessionId)?.onEvent(message);
    });
    this.browserInfo = { browser: 'spawned Chromium', endpoint: `spawned on 127.0.0.1:${this.devtoolsPort}`, connectMs: Date.now() - started };
    this.exitHandler = () => this.killChild();
    process.once('exit', this.exitHandler);
    this.log('info', `launched ${bin} on 127.0.0.1:${this.devtoolsPort} with a throwaway profile`);
    return this.socket;
  }

  killChild() {
    if (this.child) {
      try { this.child.kill('SIGTERM'); } catch { /* 已退出 */ }
      this.child = null;
    }
    if (this.profileDir) {
      try { rmSync(this.profileDir, { recursive: true, force: true }); } catch { /* 已被删除 */ }
      this.profileDir = null;
    }
  }

  async targets({ allowLaunch = true } = {}) {
    await this.connect({ allowLaunch });
    if (this.launch) {
      const { targetInfos } = await this.socket.send('Target.getTargets');
      return (targetInfos || [])
        .filter((item) => item.type === 'page')
        .map((item) => ({ id: item.targetId, title: item.title, url: item.url }));
    }
    const list = await fetchJson(`${this.endpoint}/json/list`, { timeoutMs: 3_000 });
    return (Array.isArray(list) ? list : []).filter((item) => item.type === 'page');
  }

  async sessionFor(targetId, { allowLaunch = true } = {}) {
    await this.connect({ allowLaunch });
    if (targetId) {
      this.currentTargetId = targetId;
      for (const session of this.sessions.values()) {
        if (session.targetId === targetId) return session;
      }
    } else if (this.currentTargetId) {
      for (const session of this.sessions.values()) {
        if (session.targetId === this.currentTargetId) return session;
      }
      this.currentTargetId = null;
    }
    for (const session of this.sessions.values()) {
      if (!targetId) {
        this.currentTargetId = session.targetId;
        return session;
      }
    }
    let id = targetId;
    if (!id) {
      const pages = await this.targets({ allowLaunch });
      if (pages.length === 0) {
        const created = await this.socket.send('Target.createTarget', { url: 'about:blank' });
        id = created.targetId;
        this.owned.add(id);
      } else {
        id = pages[0].id;
        // 隔离模式里整个浏览器都是这个插件的，所以它打开的页也归它。
        if (this.launch) this.owned.add(id);
      }
    }
    const attached = await this.socket.send('Target.attachToTarget', { targetId: id, flatten: true });
    const session = new PageSession(this, id, attached.sessionId);
    this.sessions.set(session.sessionId, session);
    this.currentTargetId = id;
    await Promise.allSettled([
      session.send('Runtime.enable'),
      session.send('Page.enable'),
      session.send('Network.enable'),
      session.send('Log.enable'),
    ]);
    return session;
  }

  async newTab(url = 'about:blank') {
    await this.connect({ allowLaunch: true });
    const created = await this.socket.send('Target.createTarget', { url });
    this.owned.add(created.targetId);
    this.currentTargetId = created.targetId;
    return created.targetId;
  }

  owns(targetId) {
    return this.owned.has(targetId);
  }

  isRunning() {
    return Boolean(this.socket && !this.socket.closed);
  }

  touch(targetId) {
    for (const session of this.sessions.values()) {
      if (session.targetId === targetId) session.lastTouch = Date.now();
    }
  }

  // 插件自己打开、且超过 idleDays 天没有工具碰过的标签页。
  idleTargets(idleDays, now = Date.now()) {
    if (!(idleDays > 0)) return [];
    const windowMs = idleDays * 24 * 60 * 60 * 1000;
    const out = [];
    for (const session of this.sessions.values()) {
      if (!this.owned.has(session.targetId)) continue;
      if (now - session.lastTouch >= windowMs) out.push(session.targetId);
    }
    return out;
  }

  async closeTab(targetId) {
    await this.connect({ allowLaunch: false });
    if (targetId) {
      if (!this.owned.has(targetId)) {
        throw new BrowserViewError(`tab ${targetId} was not opened by this plugin; refusing to close a page the agent did not create`);
      }
      for (const [sessionId, session] of [...this.sessions]) {
        if (session.targetId !== targetId) continue;
        this.sessions.delete(sessionId);
        session.dispose();
      }
      await this.socket.send('Target.closeTarget', { targetId });
      this.owned.delete(targetId);
      if (this.currentTargetId === targetId) this.currentTargetId = null;
      return { closed: [targetId] };
    }
    const closed = [];
    for (const id of [...this.owned]) {
      try {
        for (const [sessionId, session] of [...this.sessions]) {
          if (session.targetId !== id) continue;
          this.sessions.delete(sessionId);
          session.dispose();
        }
        await this.socket.send('Target.closeTarget', { targetId: id });
        closed.push(id);
        if (this.currentTargetId === id) this.currentTargetId = null;
      } catch { /* 已消失的标签页按已关闭处理 */ }
      this.owned.delete(id);
    }
    return { closed };
  }

  async dispose() {
    this.disposed = true;
    for (const [id, session] of [...this.sessions]) {
      this.sessions.delete(id);
      session.dispose();
    }
    this.socket?.close();
    this.socket = null;
    this.killChild();
    if (this.exitHandler) {
      process.removeListener('exit', this.exitHandler);
      this.exitHandler = null;
    }
  }
}

function findChrome() {
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ];
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch { /* 继续找 */ }
  }
  return null;
}

function spawnChrome(bin, args) {
  const child = spawn(bin, args, { detached: true, stdio: 'ignore' });
  child.unref();
  return child;
}

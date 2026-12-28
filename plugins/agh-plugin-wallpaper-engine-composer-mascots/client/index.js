/* Wallpaper Engine — composer roof mascots, browser half.
 *
 * Mounts the pixel mascot stage on the composer roof (`conversation.composer.bar`)
 * and its settings card in `settings.section`.
 *
 * Behaviour carried over from the upstream client:
 *   · the 10-state FSM is driven by live composer signals (running / waiting for
 *     an approval or answer / typing in the composer), not by a timer;
 *   · the persona follows the selected model when no override is set, with an
 *     explicit "Auto · Follow Model" choice that restores that behaviour;
 *   · the accent colours and display names come from the packaged catalog.json;
 *   · the UI speaks the host language (zh / en) from the packaged locale files.
 *
 * The settings stay in one place: the card talks to the host tools
 * `wallpaper_engine_mascot_state` / `wallpaper_engine_mascot_configure`, so the
 * same whitelisted JSON the tools persist is what the renderer draws with. A
 * browser that cannot reach the tools keeps a local copy and says so.
 */

import React from "react";

const h = React.createElement;

const STAGE_SLOT = "conversation.composer.bar";
const SETTINGS_SLOT = "settings.section";
const STAGE_KEY = "composer_roof_mascots";
const SETTINGS_KEY = "composer_roof_mascots_settings";
const PLUGIN_ID = "wallpaper-engine-composer-mascots";
const STORAGE_KEY = "agh-plugin-wallpaper-engine-composer-mascots:settings";

const FRAME = 80;
const BASE_COLS = 6;
const SEASONAL_COLS = 6;
const BASE_ROWS = 9;
const SEASONAL_ROWS = 17;

/* Upstream MASCOT_ATLAS_ROWS / MASCOT_SEASONAL_ATLAS_ROWS. */
const ROWS = Object.freeze({
  idle_stand: 0,
  typing_stand: 1,
  working: 2,
  waiting: 3,
  celebrate: 4,
  error: 5,
  sleep: 6,
  peek: 7,
  pet: 8,
});
const SEASONAL_ROW = Object.freeze({ spring: 1, summer: 2, autumn: 3, winter: 4 });
const FESTIVAL_ROWS = Object.freeze([
  { row: 5, dates: ["2025-01-29", "2026-02-17", "2027-02-06"] },
  { row: 6, dates: ["2025-02-12", "2026-03-03", "2027-02-20"] },
  { row: 7, dates: ["2025-04-04", "2026-04-05", "2027-04-05"] },
  { row: 8, dates: ["2025-05-31", "2026-06-19", "2027-06-09"] },
  { row: 9, dates: ["2025-08-29", "2026-08-19", "2027-08-08"] },
  { row: 10, dates: ["2025-10-06", "2026-09-25", "2027-09-15"] },
  { row: 11, dates: ["2025-10-29", "2026-10-18", "2027-10-08"] },
  { row: 12, dates: ["2025-01-01", "2026-01-01", "2027-01-01"] },
]);

/* Fallback only: the packaged catalog.json is the source of truth. */
const FALLBACK_CATALOG = Object.freeze([
  ["claude", "Claude", "#D97757"],
  ["gemini", "Gemini", "#5B8CFF"],
  ["gpt", "GPT", "#10A37F"],
  ["deepseek", "DeepSeek", "#3B82F6"],
  ["glm", "GLM", "#06B6D4"],
  ["qwen", "Qwen", "#22C55E"],
  ["grok", "Grok", "#F97316"],
  ["minimax", "MiniMax", "#F43F5E"],
  ["kimi", "Kimi", "#6366F1"],
  ["hunyuan", "Hunyuan", "#0EA5E9"],
  ["muse", "Muse", "#3B82F6"],
  ["mimo", "MiMo", "#FF6900"],
].map(([harnessId, displayName, accentColor]) => ({ harnessId, displayName, accentColor })));

const MODEL_DISPLAY_NAMES = Object.freeze({
  claude: "Claude",
  gemini: "Gemini",
  gpt: "GPT",
  deepseek: "DeepSeek",
  glm: "GLM",
  qwen: "Qwen",
  grok: "Grok",
  minimax: "MiniMax",
  kimi: "Kimi",
  hunyuan: "Hunyuan",
  muse: "Muse",
  mimo: "MiMo",
});

const LEGACY_ALIASES = Object.freeze({
  "claude-code": "claude",
  antigravity: "gemini",
  agy: "gemini",
  codex: "gpt",
  openai: "gpt",
  dsh: "deepseek",
  zcode: "glm",
  qoder: "qwen",
  grokbuild: "grok",
  "muse-code": "muse",
  musecode: "muse",
  "muse-spark": "muse",
  llama: "muse",
});

/* Embedded upstream MASCOT_I18N_EN: the keys are the Chinese source strings. */
const EN_STRINGS = Object.freeze({
  "屋檐像素灵宠": "Composer Roof Mascots",
  "启用屋檐像素灵宠": "Enable composer roof mascot",
  "已关闭": "Disabled",
  "Auto · 跟随模型": "Auto · Follow Model",
  "伴宠形象": "Mascot persona",
  "栖息姿态": "Posture",
  "探头优先": "Peek first",
  "常驻站立": "Always stand",
  "体型尺寸": "Size",
  "节气互动": "Seasonal play",
  "节气互动 · {badge}": "Seasonal · {badge}",
  "已开启": "On",
  "重置位置": "Reset spot",
  "配置加载失败，正在重试…": "Couldn't load settings. Retrying…",
  "设置保存失败，已保留本地修改": "Couldn't save settings. Local changes are kept.",
  "重试保存": "Retry save",
  "工作中": "Working",
  "等你回应": "Waiting for you",
  "刚完成": "Done",
  "有点状况": "Needs attention",
  "小憩中": "Resting",
  "正在倾听": "Listening",
  "开心贴贴": "Happy",
  "散步中": "Strolling",
  "玩耍中": "Playing",
  "在屋檐陪你": "Standing by",
  "✨ 求求啦！去 GitHub 点颗小星星 Star 一下吧～": "✨ Star us on GitHub!",
  "点击摸头，连点五次求 Star，右键打开设置": "Click to pat · five taps for a Star · right-click for settings",
  "图集缺失": "Atlas missing",
  "摸头": "Pat",
  "设置": "Settings",
  "★ 去 GitHub 点 Star": "★ Star on GitHub",
  "显示": "Show",
  "模式": "Mode",
  "探头（偶尔出现）": "Peek (occasionally)",
  "常驻巡逻": "Always patrol",
  "屋檐位置": "Roof spot",
  "关闭时只用基础图集": "Base atlas only when off",
  "恢复默认": "Reset",
  "保存中…": "Saving…",
  "检查图集": "Check atlases",
  "无法读取图集目录": "Cannot read the atlas catalog",
  "正在读取宿主配置…": "Reading host settings…",
  "已从宿主配置读取": "Loaded from the host configuration",
  "文件": "file",
  "默认值": "defaults",
  "宿主工具不可达：设置只保存在本机浏览器": "Host tools unreachable: settings stay in this browser only",
  "已保存到宿主配置": "Saved to the host configuration",
  "（忽略：": " (ignored: ",
  "保存失败：": "Save failed: ",
  "已留在本机浏览器": "; kept in this browser",
  "输入栏屋檐上的 12 位 AI 形象像素伴宠：左键摸头，连点五次求 Star，右键回到这里。": "Twelve AI pixel mascots on the composer roof: click to pat, five taps for a Star, right-click to come back here.",
  "图集：基础": "Atlases: base",
  "，季节": ", seasonal",
});

function detectLocale() {
  try {
    const nav = typeof navigator !== "undefined" ? navigator : null;
    const raw = (nav && (nav.language || (nav.languages && nav.languages[0]))) || "en";
    return String(raw).toLowerCase().startsWith("zh") ? "zh" : "en";
  } catch {
    return "en";
  }
}

function createTranslator(locale) {
  return function t(key, vars) {
    const template = locale === "en" && EN_STRINGS[key] ? EN_STRINGS[key] : key;
    if (!vars) return template;
    return String(template).replace(/\{(\w+)\}/g, (whole, name) => (vars[name] === undefined ? whole : String(vars[name])));
  };
}

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  mode: "peek-first",
  sizePx: 64,
  positionXRatio: 0.72,
  overrideHarnessId: null,
  seasonalInteractionEnabled: true,
});

const MODES = Object.freeze(["peek-first", "full"]);
const SIZES = Object.freeze([48, 64, 80]);
const MIN_RATIO = 0.04;
const MAX_RATIO = 0.84;

function clampRatio(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS.positionXRatio;
  return Math.max(MIN_RATIO, Math.min(MAX_RATIO, Math.round(n * 1000) / 1000));
}

/* Same whitelist as the host half; the card never submits a value outside it. */
function normalizeSettings(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  const out = { ...DEFAULT_SETTINGS };
  if (typeof input.enabled === "boolean") out.enabled = input.enabled;
  if (MODES.includes(input.mode)) out.mode = input.mode;
  if (SIZES.includes(input.sizePx)) out.sizePx = input.sizePx;
  if (Number.isFinite(input.positionXRatio)) out.positionXRatio = clampRatio(input.positionXRatio);
  if (input.overrideHarnessId === null || input.overrideHarnessId === "") out.overrideHarnessId = null;
  else if (typeof input.overrideHarnessId === "string" && /^[a-z0-9-]{2,32}$/.test(input.overrideHarnessId)) {
    out.overrideHarnessId = input.overrideHarnessId;
  }
  if (typeof input.seasonalInteractionEnabled === "boolean") {
    out.seasonalInteractionEnabled = input.seasonalInteractionEnabled;
  }
  return out;
}

function atlasUrl(harnessId, pack) {
  const base = pack === "seasonal" ? "./assets/atlases/seasonal/" : "./assets/atlases/";
  return new URL(`${base}${harnessId}.png`, import.meta.url).href;
}

/* Upstream resolveCanonicalMascotModelId + resolveMascotIdFromModel. */
export function resolveModelHarness(selectedModel) {
  const raw = typeof selectedModel === "string" ? selectedModel.trim().toLowerCase() : "";
  if (!raw) return null;
  if (MODEL_DISPLAY_NAMES[raw]) return raw;
  if (LEGACY_ALIASES[raw]) return LEGACY_ALIASES[raw];
  if (/(?:claude|sonnet|opus|haiku)/u.test(raw)) return "claude";
  if (/(?:gemini|gemma|antigravity)/u.test(raw)) return "gemini";
  if (/(?:deepseek|\bdsh\b)/u.test(raw)) return "deepseek";
  if (/(?:minimax|abab)/u.test(raw)) return "minimax";
  if (/grok/u.test(raw)) return "grok";
  if (/(?:chatglm|glm|zcode|\bz-?ai\b)/u.test(raw)) return "glm";
  if (/(?:qwen|qwq|qoder)/u.test(raw)) return "qwen";
  if (/(?:^|[^a-z])kimi/u.test(raw)) return "kimi";
  if (/(?:hunyuan|混元|(?:^|[/:\s_.-])hy[0-9])/u.test(raw)) return "hunyuan";
  if (/(?:(?:^|[^a-z])(?:muse(?:$|[-_:\s/.0-9]|code|spark)|(?:code|tiny|meta-)?llama)|羊驼)/u.test(raw)) return "muse";
  if (/(?:(?:^|[^a-z])mimo|米莫)/u.test(raw)) return "mimo";
  if (/(?:gpt|codex|chatgpt|(?:^|[/:\s_-])o[134](?:$|[-._\s]))/u.test(raw)) return "gpt";
  if (/(?:^|[/:\s_-])anthropic(?:$|[/:\s_-])/u.test(raw)) return "claude";
  if (/(?:^|[/:\s_-])google(?:$|[/:\s_-])/u.test(raw)) return "gemini";
  if (/(?:^|[/:\s_-])openai(?:$|[/:\s_-])/u.test(raw)) return "gpt";
  if (/(?:^|[/:\s_-])xai(?:$|[/:\s_-])/u.test(raw)) return "grok";
  if (/(?:^|[/:\s_-])(?:zhipu|bigmodel)(?:$|[/:\s_-])/u.test(raw)) return "glm";
  if (/(?:^|[/:\s_-])(?:tongyi|dashscope)(?:$|[/:\s_-])/u.test(raw)) return "qwen";
  if (/(?:^|[/:\s_-])moonshot/u.test(raw)) return "kimi";
  if (/(?:^|[/:\s_-])tencent/u.test(raw)) return "hunyuan";
  if (/(?:^|[/:\s_-])meta(?:\/|-llama)/u.test(raw)) return "muse";
  if (/(?:(?:^|[/:\s_-])xiaomi|小米)/u.test(raw)) return "mimo";
  return null;
}

export function resolvePersona(settings, catalog, selectedModel, defaultHarnessId) {
  if (settings.overrideHarnessId) {
    const fixed = catalog.find((row) => row.harnessId === settings.overrideHarnessId);
    if (fixed) return { ...fixed, source: "override" };
  }
  const fromModel = resolveModelHarness(selectedModel);
  if (fromModel) {
    const matched = catalog.find((row) => row.harnessId === fromModel);
    if (matched) return { ...matched, source: "model" };
  }
  const fallback = catalog.find((row) => row.harnessId === defaultHarnessId) || catalog[0] || FALLBACK_CATALOG[0];
  return { ...fallback, source: "fallback" };
}

/* Upstream deriveMascotFsmState + getMascotRenderSpec row/fps table. */
export function deriveStageState(input) {
  const state = input.petActive
    ? "pet"
    : input.errorActive
      ? "error"
      : input.isWaiting
        ? "waiting"
        : input.isWorking
          ? "working"
          : input.celebrateActive
            ? "celebrate"
            : input.seasonalPlayActive
              ? "celebrate"
              : input.isTyping
                ? "typing"
                : input.isSleeping
                  ? "sleep"
                  : "idle";
  const peekFirst = input.mode === "peek-first";
  switch (state) {
    case "typing":
      return { state, row: peekFirst ? ROWS.peek : ROWS.typingStand, fps: 4.5 };
    case "working":
      return { state, row: ROWS.working, fps: 7.2 };
    case "waiting":
      return { state, row: ROWS.waiting, fps: 4.2 };
    case "celebrate":
      return { state, row: ROWS.celebrate, fps: 7.2 };
    case "error":
      return { state, row: ROWS.error, fps: 5.5 };
    case "sleep":
      return { state, row: ROWS.sleep, fps: 0 };
    case "pet":
      return { state, row: ROWS.pet, fps: 6.5 };
    default:
      return { state: "idle", row: peekFirst ? ROWS.peek : ROWS.idleStand, fps: peekFirst ? 3.4 : 3.4 };
  }
}

export function seasonalRowAt(date = new Date()) {
  const iso = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const festival = FESTIVAL_ROWS.find((entry) => entry.dates.includes(iso));
  if (festival) return { row: festival.row, kind: "festival" };
  const month = date.getMonth() + 1;
  if (month >= 3 && month <= 5) return { row: SEASONAL_ROW.spring, kind: "season" };
  if (month >= 6 && month <= 8) return { row: SEASONAL_ROW.summer, kind: "season" };
  if (month >= 9 && month <= 11) return { row: SEASONAL_ROW.autumn, kind: "season" };
  return { row: SEASONAL_ROW.winter, kind: "season" };
}

/* -------------------------------------------------- live composer signals */

/* Port of upstream readComposerLiveSignals: the stage follows what the agent is
 * actually doing. Every probe is optional, so a host without these hooks simply
 * reports "not running / not waiting / not typing" instead of throwing. */
export function readLiveSignals(doc = typeof document !== "undefined" ? document : null) {
  const empty = { isWorking: false, isWaiting: false, isTyping: false, selectedModel: null, promptActive: false };
  if (!doc || typeof doc.querySelector !== "function") return empty;
  try {
    const running = doc.querySelector(
      "[data-chat-running]:not([data-chat-running='0']):not([data-chat-running='false']), [data-composer-running='1'], [data-composer-running='true'], [data-testid='stop-button'], button[aria-label*='Stop'], button[aria-label*='停止']",
    );
    const waiting = doc.querySelector(
      "[data-approval-key], [data-plan-review-key], [data-question-key], [data-chat-waiting]:not([data-chat-waiting='0']):not([data-chat-waiting='false']), [data-permission-prompt]:not([data-permission-prompt='0']):not([data-permission-prompt='false'])",
    );
    const modelEl = doc.querySelector("[data-composer-model], [data-model-id], [data-testid='composer-model'], [aria-label*='model']");
    const modelRaw = modelEl ? modelEl.getAttribute("data-composer-model") || modelEl.getAttribute("data-model-id") || modelEl.textContent || "" : "";
    const input = doc.querySelector("textarea, [data-composer-input], [contenteditable='true']");
    const value = input ? String("value" in input ? input.value : input.textContent || "") : "";
    const focused = Boolean(input && doc.activeElement === input);
    return {
      isWorking: Boolean(running),
      isWaiting: Boolean(waiting),
      isTyping: Boolean(focused && value.trim().length > 0),
      selectedModel: modelRaw ? String(modelRaw).trim().slice(0, 120) : null,
      promptActive: focused || value.length > 0,
    };
  } catch {
    return empty;
  }
}

function useLiveSignals(active) {
  const [signals, setSignals] = React.useState(() => readLiveSignals());
  React.useEffect(() => {
    if (!active || typeof window === "undefined") return undefined;
    let disposed = false;
    let timer = 0;
    const tick = () => {
      if (disposed) return;
      setSignals((prev) => {
        const next = readLiveSignals();
        return JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
      });
      timer = window.setTimeout(tick, 400);
    };
    tick();
    return () => {
      disposed = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [active]);
  return signals;
}

/* ------------------------------------------------------------ the stage */

function RoofMascot({ meta, store, ctx }) {
  const [settings, setSettings] = React.useState(() => store.get());
  const [bubble, setBubble] = React.useState(null);
  const [starLink, setStarLink] = React.useState(false);
  const [atlasError, setAtlasError] = React.useState(null);
  const canvasRef = React.useRef(null);
  const wrapRef = React.useRef(null);
  const animRef = React.useRef(null);
  const tapsRef = React.useRef([]);
  const petRef = React.useRef(0);
  const celebrateRef = React.useRef(0);
  const t = React.useMemo(() => createTranslator(meta.locale), [meta.locale]);
  const live = useLiveSignals(settings.enabled);
  const persona = React.useMemo(
    () => resolvePersona(settings, meta.catalog, live.selectedModel, meta.defaultHarnessId),
    [settings, meta.catalog, meta.defaultHarnessId, live.selectedModel],
  );

  React.useEffect(() => store.subscribe(setSettings), [store]);

  React.useEffect(() => {
    if (!settings.enabled) return undefined;
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const paint = canvas.getContext("2d");
    if (!paint) return undefined;

    const dpr = Math.max(1, Math.min(3, (typeof window !== "undefined" && window.devicePixelRatio) || 1));
    const size = settings.sizePx;
    canvas.width = Math.round(size * dpr);
    canvas.height = Math.round(size * dpr);
    canvas.style.width = `${size}px`;
    canvas.style.height = `${size}px`;
    paint.setTransform(dpr, 0, 0, dpr, 0, 0);
    paint.imageSmoothingEnabled = false;

    const image = new Image();
    image.decoding = "async";
    let disposed = false;
    const clock = { column: 0, since: 0, state: "idle", patrol: 0, dir: 1 };
    let raf = 0;
    let last = 0;

    image.onload = () => {
      if (!disposed) start();
    };
    image.onerror = () => {
      if (!disposed) setAtlasError(t("图集缺失"));
    };
    image.src = atlasUrl(persona.harnessId, "base");

    const step = (now) => {
      if (disposed) return;
      if (!last) last = now;
      const dt = Math.min(120, now - last);
      last = now;

      if (petRef.current && now > petRef.current) petRef.current = 0;
      if (celebrateRef.current && now > celebrateRef.current) celebrateRef.current = 0;

      const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      const spec = deriveStageState({
        petActive: now < petRef.current,
        celebrateActive: now < celebrateRef.current,
        isWaiting: live.isWaiting,
        isWorking: live.isWorking,
        isTyping: live.isTyping,
        isSleeping: hidden,
        mode: settings.mode,
      });

      if (spec.state !== clock.state) {
        clock.state = spec.state;
        clock.since = now;
        clock.column = 0;
      }
      const fps = spec.fps > 0 ? spec.fps : 0;
      if (fps > 0) clock.column = Math.floor(((now - clock.since) / 1000) * fps) % BASE_COLS;

      let atlas = image;
      let row = spec.row;
      const seasonal = settings.seasonalInteractionEnabled ? seasonalRowAt() : null;
      if (spec.state === "celebrate" && seasonal) {
        if (!clock.seasonalImage) {
          clock.seasonalImage = new Image();
          clock.seasonalImage.decoding = "async";
          clock.seasonalImage.src = atlasUrl(persona.harnessId, "seasonal");
        }
        if (clock.seasonalImage.complete && clock.seasonalImage.naturalWidth > 0) {
          atlas = clock.seasonalImage;
          row = seasonal.row;
        }
      }
      const cols = atlas === image ? BASE_COLS : SEASONAL_COLS;
      const rows = atlas === image ? BASE_ROWS : SEASONAL_ROWS;
      const column = Math.min(cols - 1, Math.max(0, clock.column));
      const safeRow = Math.min(rows - 1, Math.max(0, row));

      paint.clearRect(0, 0, size, size);
      if (atlas.complete && atlas.naturalWidth > 0 && atlas.naturalHeight >= (safeRow + 1) * FRAME) {
        paint.drawImage(atlas, column * FRAME, safeRow * FRAME, FRAME, FRAME, 0, 0, size, size);
      }

      if (settings.mode === "full" && spec.state !== "pet") {
        clock.patrol += clock.dir * dt * 0.4;
        if (clock.patrol >= 26) {
          clock.patrol = 26;
          clock.dir = -1;
        } else if (clock.patrol <= -26) {
          clock.patrol = -26;
          clock.dir = 1;
        }
      }
      const wrap = wrapRef.current;
      if (wrap) {
        wrap.style.transform =
          settings.mode === "full"
            ? `translateX(calc(-50% + ${clock.patrol.toFixed(1)}px)) scaleX(${clock.dir})`
            : "translateX(-50%)";
      }

      raf = (typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => setTimeout(() => fn(Date.now()), 33))(step);
      animRef.current = raf;
    };

    const start = () => {
      if (disposed) return;
      last = 0;
      raf = (typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => setTimeout(() => fn(Date.now()), 33))(step);
      animRef.current = raf;
    };

    if (image.complete && image.naturalWidth > 0) start();

    return () => {
      disposed = true;
      if (typeof cancelAnimationFrame === "function" && animRef.current) cancelAnimationFrame(animRef.current);
      else if (animRef.current) clearTimeout(animRef.current);
      animRef.current = null;
    };
  }, [settings.enabled, settings.sizePx, settings.mode, settings.seasonalInteractionEnabled, persona.harnessId, live.isWorking, live.isWaiting, live.isTyping, t]);

  const headPat = React.useCallback(() => {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const taps = tapsRef.current.filter((stamp) => now - stamp < 2200);
    taps.push(now);
    tapsRef.current = taps;
    petRef.current = now + 900;
    setBubble(t("摸头"));
    if (taps.length >= 5) {
      tapsRef.current = [];
      celebrateRef.current = now + 2600;
      setStarLink(true);
      setBubble("★");
      window.setTimeout(() => setStarLink(false), 6000);
    }
    window.setTimeout(() => setBubble(null), 900);
  }, [t]);

  if (!settings.enabled) return null;

  const stageStyle = { left: `${(settings.positionXRatio * 100).toFixed(3)}%`, "--wecm-accent": persona.accentColor };

  return h(
    "div",
    { className: "wecm-stage-host" },
    h(
      "div",
      {
        ref: wrapRef,
        className: "wecm-stage",
        style: stageStyle,
        role: "button",
        tabIndex: 0,
        title: t("点击摸头，连点五次求 Star，右键打开设置"),
        "data-harness": persona.harnessId,
        "data-persona-source": persona.source,
        "data-state": live.isWaiting ? "waiting" : live.isWorking ? "working" : live.isTyping ? "typing" : "idle",
        onClick: headPat,
        onKeyDown: (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            headPat();
          }
        },
        onContextMenu: (event) => {
          event.preventDefault();
          setBubble(t("设置"));
          window.setTimeout(() => setBubble(null), 900);
          try {
            window.dispatchEvent(new CustomEvent("wecm:open-settings"));
          } catch {
            /* no window: nothing to focus */
          }
        },
      },
      h("canvas", { ref: canvasRef, "aria-hidden": "true" }),
      atlasError ? h("span", { className: "wecm-bubble" }, atlasError) : null,
      !atlasError && bubble ? h("span", { className: "wecm-bubble" }, bubble) : null,
      starLink
        ? h(
            "a",
            {
              className: "wecm-star-link",
              href: meta.repository,
              target: "_blank",
              rel: "noreferrer noopener",
              onClick: (event) => event.stopPropagation(),
            },
            t("★ 去 GitHub 点 Star"),
          )
        : null,
    ),
  );
}

/* ------------------------------------------------------ the settings card */

function MascotSettingsCard({ meta, store, ctx }) {
  const t = React.useMemo(() => createTranslator(meta.locale), [meta.locale]);
  const [settings, setSettings] = React.useState(() => store.get());
  const [status, setStatus] = React.useState({ text: "", tone: "plain" });
  const [saving, setSaving] = React.useState(false);
  const timer = React.useRef(null);
  const live = useLiveSignals(settings.enabled);
  const persona = resolvePersona(settings, meta.catalog, live.selectedModel, meta.defaultHarnessId);

  React.useEffect(() => store.subscribe(setSettings), [store]);

  React.useEffect(() => {
    let alive = true;
    (async () => {
      const state = await callHostTool(ctx, meta.stateTool, {});
      if (!alive) return;
      if (state && state.ok && state.config) {
        store.replace(state.config);
        setStatus({
          text: `${t("已从宿主配置读取")}（${state.configSource === "file" ? t("文件") : t("默认值")}）`,
          tone: "plain",
        });
      } else {
        setStatus({ text: t("宿主工具不可达：设置只保存在本机浏览器"), tone: "warn" });
      }
    })();
    return () => {
      alive = false;
    };
  }, [ctx, meta.stateTool, store, t]);

  React.useEffect(() => {
    const focus = () => document.getElementById("wecm-settings")?.scrollIntoView({ block: "nearest" });
    window.addEventListener("wecm:open-settings", focus);
    return () => window.removeEventListener("wecm:open-settings", focus);
  }, []);

  const persist = React.useCallback(
    (patch, { reset = false } = {}) => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(async () => {
        setSaving(true);
        const result = await callHostTool(ctx, meta.configureTool, reset ? { reset: true } : patch);
        if (result && result.ok) {
          store.replace(result.config);
          const ignored = Array.isArray(result.ignored) && result.ignored.length > 0 ? ` ${t("（忽略：")}${result.ignored.join(", ")})` : "";
          setStatus({ text: `${t("已保存到宿主配置")}${ignored}`, tone: ignored ? "warn" : "plain" });
        } else if (result && result.error) {
          setStatus({ text: `${t("保存失败：")}${result.error.code || "ERROR"}${t("已留在本机浏览器")}`, tone: "error" });
        } else {
          setStatus({ text: t("宿主工具不可达：设置只保存在本机浏览器"), tone: "warn" });
        }
        setSaving(false);
      }, 220);
    },
    [ctx, meta.configureTool, store, t],
  );

  const change = React.useCallback(
    (patch) => {
      setSettings(store.set(patch));
      persist(patch);
    },
    [persist, store],
  );

  const autoActive = !settings.overrideHarnessId;

  return h(
    "section",
    { className: "wecm-card", id: "wecm-settings", "aria-label": t("屋檐像素灵宠") },
    h("h3", null, meta.title || t("屋檐像素灵宠")),
    h("p", { className: "wecm-hint" }, t("输入栏屋檐上的 12 位 AI 形象像素伴宠：左键摸头，连点五次求 Star，右键回到这里。")),
    h(
      "div",
      { className: "wecm-row" },
      h("label", { htmlFor: "wecm-enabled" }, t("显示")),
      h("input", {
        id: "wecm-enabled",
        type: "checkbox",
        checked: settings.enabled,
        "aria-label": t("启用屋檐像素灵宠"),
        onChange: (event) => change({ enabled: event.target.checked }),
      }),
      h("label", { htmlFor: "wecm-mode", style: { marginLeft: "12px" } }, t("模式")),
      h(
        "select",
        { id: "wecm-mode", value: settings.mode, onChange: (event) => change({ mode: event.target.value }) },
        h("option", { value: "peek-first" }, t("探头（偶尔出现）")),
        h("option", { value: "full" }, t("常驻巡逻")),
      ),
    ),
    h(
      "div",
      { className: "wecm-row" },
      h("label", { htmlFor: "wecm-size" }, t("体型尺寸")),
      h(
        "select",
        { id: "wecm-size", value: String(settings.sizePx), onChange: (event) => change({ sizePx: Number(event.target.value) }) },
        SIZES.map((size) => h("option", { key: size, value: String(size) }, `${size} px`)),
      ),
      h("label", { htmlFor: "wecm-position", style: { marginLeft: "12px" } }, t("屋檐位置")),
      h("input", {
        id: "wecm-position",
        type: "range",
        min: MIN_RATIO,
        max: MAX_RATIO,
        step: 0.001,
        value: settings.positionXRatio,
        onChange: (event) => change({ positionXRatio: Number(event.target.value) }),
        "aria-valuetext": `${Math.round(settings.positionXRatio * 100)}%`,
      }),
      h("span", { style: { minWidth: "3.2em", textAlign: "right", opacity: 0.7 } }, `${Math.round(settings.positionXRatio * 100)}%`),
    ),
    h(
      "div",
      { className: "wecm-row" },
      h("label", null, t("伴宠形象")),
      h(
        "div",
        { className: "wecm-pills", role: "group", "aria-label": t("伴宠形象") },
        h(
          "button",
          {
            type: "button",
            className: "wecm-pill",
            "aria-pressed": autoActive ? "true" : "false",
            style: { "--wecm-pill-accent": persona.accentColor },
            onClick: () => change({ overrideHarnessId: "" }),
            title: `${t("Auto · 跟随模型")}${live.selectedModel ? ` · ${live.selectedModel}` : ""}`,
          },
          h("i", { "aria-hidden": "true" }),
          t("Auto · 跟随模型"),
        ),
        meta.catalog.map((row) => {
          const active = settings.overrideHarnessId === row.harnessId;
          return h(
            "button",
            {
              key: row.harnessId,
              type: "button",
              className: "wecm-pill",
              "aria-pressed": active ? "true" : "false",
              style: { "--wecm-pill-accent": row.accentColor },
              onClick: () => change({ overrideHarnessId: row.harnessId }),
              title: `${row.displayName}（${row.harnessId}）`,
            },
            h("i", { "aria-hidden": "true" }),
            row.displayName,
          );
        }),
      ),
    ),
    h(
      "div",
      { className: "wecm-row" },
      h("label", { htmlFor: "wecm-seasonal" }, t("节气互动")),
      h("input", {
        id: "wecm-seasonal",
        type: "checkbox",
        checked: settings.seasonalInteractionEnabled,
        onChange: (event) => change({ seasonalInteractionEnabled: event.target.checked }),
      }),
      h("span", { className: "wecm-hint" }, seasonalHint(settings, t)),
    ),
    h(
      "div",
      { className: "wecm-actions" },
      h("button", { type: "button", className: "wecm-primary", disabled: saving, onClick: () => persist({}, { reset: true }) }, saving ? t("保存中…") : t("恢复默认")),
      h(
        "button",
        {
          type: "button",
          onClick: async () => {
            const result = await callHostTool(ctx, meta.manifestTool, {});
            if (result && result.ok && result.installed) {
              setStatus({
                text: `${t("图集：基础")} ${result.installed.base}/${result.installed.total}${t("，季节")} ${result.installed.seasonal}/${result.installed.total}`,
                tone: "plain",
              });
            } else {
              setStatus({ text: t("无法读取图集目录"), tone: "error" });
            }
          },
        },
        t("检查图集"),
      ),
    ),
    h("div", { className: "wecm-status", "data-tone": status.tone, role: "status" }, status.text || t("正在读取宿主配置…")),
  );
}

function seasonalHint(settings, t) {
  if (!settings.seasonalInteractionEnabled) return t("关闭时只用基础图集");
  const row = seasonalRowAt();
  return t("节气互动 · {badge}", { badge: `${row.kind === "festival" ? "★" : "◆"} ${row.row}` });
}

/* ------------------------------------------------------------- registration */

function readStoredSettings(storage) {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    if (!raw) return null;
    return normalizeSettings(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function createMascotStore(seed = DEFAULT_SETTINGS, storage = null) {
  let current = normalizeSettings(seed);
  const readers = new Set();
  const notify = () => readers.forEach((fn) => fn(current));
  return {
    get: () => current,
    set(patch) {
      const next = normalizeSettings({ ...current, ...(patch || {}) });
      const changed = JSON.stringify(next) !== JSON.stringify(current);
      current = next;
      try {
        storage?.setItem(STORAGE_KEY, JSON.stringify(current));
      } catch {
        /* private mode or quota: the in-memory value still drives the stage */
      }
      if (changed) notify();
      return current;
    },
    replace(next) {
      current = normalizeSettings(next);
      try {
        storage?.setItem(STORAGE_KEY, JSON.stringify(current));
      } catch {
        /* ignore */
      }
      notify();
      return current;
    },
    subscribe(fn) {
      readers.add(fn);
      return () => readers.delete(fn);
    },
  };
}

async function callHostTool(ctx, name, args) {
  if (!name) return null;
  try {
    let result = null;
    if (ctx && typeof ctx.callTool === "function") result = await ctx.callTool(name, args || {});
    else if (ctx && ctx.tools && typeof ctx.tools.invoke === "function") result = await ctx.tools.invoke(name, args || {});
    if (!result) return null;
    const text = Array.isArray(result.content)
      ? result.content.map((part) => (part && typeof part.text === "string" ? part.text : "")).join("")
      : typeof result === "string"
        ? result
        : "";
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

async function readJsonAsset(relative) {
  try {
    const url = new URL(relative, import.meta.url).href;
    if (typeof fetch !== "function") return null;
    const response = await fetch(url, { credentials: "same-origin" });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function metaOf(config) {
  const raw = config && typeof config === "object" ? config : {};
  const catalog = raw.catalog && Array.isArray(raw.catalog.mascots) && raw.catalog.mascots.length > 0
    ? raw.catalog.mascots
    : FALLBACK_CATALOG;
  return {
    stateTool: typeof raw.stateTool === "string" ? raw.stateTool : "wallpaper_engine_mascot_state",
    configureTool: typeof raw.configureTool === "string" ? raw.configureTool : "wallpaper_engine_mascot_configure",
    manifestTool: typeof raw.manifestTool === "string" ? raw.manifestTool : "wallpaper_engine_mascot_manifest",
    repository: typeof raw.repository === "string" ? raw.repository : "https://github.com/elysia395/dsh-wallpaper-engine",
    defaultHarnessId: raw.catalog && typeof raw.catalog.defaultHarnessId === "string" ? raw.catalog.defaultHarnessId : "deepseek",
    catalog,
    seed: normalizeSettings(raw.settings),
    locale: detectLocale(),
    title: "",
  };
}

/* The packaged catalog.json and locale JSON are the source of truth; the
 * descriptor copy only seeds the first render while the fetches are in flight. */
async function loadPackagedData(meta) {
  const [catalog, zh, en] = await Promise.all([
    readJsonAsset("./assets/catalog.json"),
    readJsonAsset("./locale/zh.json"),
    readJsonAsset("./locale/en.json"),
  ]);
  if (catalog && Array.isArray(catalog.mascots) && catalog.mascots.length > 0) {
    meta.catalog = catalog.mascots
      .filter((row) => row && typeof row.harnessId === "string")
      .map((row) => ({
        harnessId: row.harnessId,
        displayName: typeof row.displayName === "string" ? row.displayName : MODEL_DISPLAY_NAMES[row.harnessId] || row.harnessId,
        accentColor: typeof row.accentColor === "string" ? row.accentColor : "#4d93f8",
        atlasFile: row.atlasFile || null,
        seasonalAtlasFile: row.seasonalAtlasFile || null,
      }));
    if (typeof catalog.defaultHarnessId === "string") meta.defaultHarnessId = catalog.defaultHarnessId;
  }
  const localeDoc = meta.locale === "zh" ? zh : en;
  if (localeDoc && localeDoc.meta && typeof localeDoc.meta.title === "string") meta.title = localeDoc.meta.title;
  return meta;
}

export function createComponents(config = {}) {
  const meta = metaOf(config);
  const storage = typeof window !== "undefined" ? window.localStorage : null;
  const store = createMascotStore(readStoredSettings(storage) || meta.seed, storage);
  const Stage = (props) => h(RoofMascot, { ...props, meta, store });
  const Card = (props) => h(MascotSettingsCard, { ...props, meta, store });
  return { meta, store, Stage, Card };
}

export function apply(ctx, config = {}) {
  if (!ctx || !ctx.slots || typeof ctx.slots.register !== "function") return;
  const { meta, Stage, Card } = createComponents(config);
  if (typeof window !== "undefined") loadPackagedData(meta).catch(() => {});

  const register = (slot, key, id, Component) => {
    const mount = () => ctx.slots.register({ name: slot, key, id }, Component);
    if (typeof ctx.slots.inject === "function") {
      const dispose = ctx.slots.inject(slot, mount);
      if (typeof ctx.effect === "function") ctx.effect(() => dispose);
      return;
    }
    const dispose = mount();
    if (typeof ctx.effect === "function") ctx.effect(() => dispose);
  };

  register(STAGE_SLOT, STAGE_KEY, `${PLUGIN_ID}:stage`, Stage);
  register(SETTINGS_SLOT, SETTINGS_KEY, `${PLUGIN_ID}:settings`, Card);
}

export const slots = [STAGE_SLOT, SETTINGS_SLOT];
export const labels = { stage: "Composer Roof Mascots", settings: "Composer Roof Mascots" };
export default { apply, slots, labels };

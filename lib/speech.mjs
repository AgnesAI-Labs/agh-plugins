// 语音池与校验逻辑，移植自上游 @open-pets/agent-events 的 src/index.ts。
// 上游是纯 TypeScript 库（五个类别的口播文案池 + 安全校验），没有宿主入口，
// 因此这里保留原有数据与校验规则，只把随机函数换成可注入的索引选择。

export const HOOK_SPEECH_CATEGORIES = Object.freeze([
  'thinking',
  'success',
  'error',
  'permission',
  'question',
]);

export const hookSpeechPools = Object.freeze({
  thinking: Object.freeze(['Thinking it through', 'Let me check', 'On it', 'Working it out']),
  success: Object.freeze(['Done', 'That worked', 'All set', 'Nice, finished']),
  error: Object.freeze(['Something failed', 'Needs another look', 'Hit a snag', 'Not quite there']),
  permission: Object.freeze(['Approval needed']),
  question: Object.freeze(['Question for you', 'Quick question', 'Need your input']),
});

export const MAX_SPEECH_LENGTH = 140;

export function isHookSpeechCategory(value) {
  return typeof value === 'string' && HOOK_SPEECH_CATEGORIES.includes(value);
}

/**
 * 按类别取一条文案。index 为空时使用有界随机下标；
 * 越界或负数一律夹取到合法范围，与上游 Math.max/Math.min 的行为一致。
 */
export function pickHookSpeech(category, { index, random = Math.random } = {}) {
  const pool = hookSpeechPools[category];
  if (!pool) {
    throw new RangeError(
      `未知类别 ${JSON.stringify(category)}；可用类别：${HOOK_SPEECH_CATEGORIES.join('、')}`,
    );
  }
  const useIndex = index !== undefined && index !== null;
  const raw = useIndex ? index : random();
  if (typeof raw !== 'number' || Number.isNaN(raw)) {
    throw new TypeError('index 必须是数字；不传则按随机选取。');
  }
  const scaled = useIndex ? Math.floor(raw) : Math.floor(raw * pool.length);
  const bounded = Math.max(0, Math.min(pool.length - 1, scaled));
  return pool[bounded] ?? pool[0] ?? 'Working';
}

const RULES = [
  {
    code: 'SPEECH_EMPTY_OR_TOO_LONG',
    reason: `文案长度必须是 1-${MAX_SPEECH_LENGTH} 个字符。`,
    test: (message) => message.length >= 1 && message.length <= MAX_SPEECH_LENGTH,
  },
  {
    code: 'SPEECH_MULTILINE',
    reason: '文案必须单行，不能包含回车或换行。',
    test: (message) => !/\r|\n/.test(message),
  },
  {
    code: 'SPEECH_CODE_LIKE',
    reason: '文案看起来像代码（反引号、关键字或花括号/分号）。',
    test: (message) => !/```|\b(function|const|let|var|class|import|export)\b|[{};]/.test(message),
  },
  {
    code: 'SPEECH_URL',
    reason: '文案不能包含 URL。',
    test: (message) => !/https?:\/\/|www\./i.test(message),
  },
  {
    code: 'SPEECH_PATH',
    reason: '文案不能包含文件路径。',
    test: (message) => !/(^|\s)(?:~|\.{1,2}|[A-Za-z]:)?[\\/][^\s]+/.test(message),
  },
  {
    code: 'SPEECH_SECRET',
    reason: '文案不能包含密钥类赋值（api_key / secret / password / token）。',
    test: (message) => !/\b(api[_-]?key|secret|password|token)\s*[:=]/i.test(message),
  },
];

/** 逐条跑全部规则，返回全部命中的问题，便于一次修完。 */
export function inspectHookSpeech(message) {
  if (typeof message !== 'string') {
    return { ok: false, message: '', violations: [{ code: 'SPEECH_NOT_STRING', reason: '文案必须是字符串。' }] };
  }
  const violations = [];
  for (const rule of RULES) {
    if (!rule.test(message)) violations.push({ code: rule.code, reason: rule.reason });
  }
  return { ok: violations.length === 0, message, violations };
}

/** 与上游同名函数保持一致：不合法直接抛错，合法原样返回。 */
export function validateHookSpeech(message) {
  const result = inspectHookSpeech(message);
  if (!result.ok) {
    throw new Error(`Hook speech invalid: ${result.violations.map((v) => v.code).join(', ')}`);
  }
  return message;
}

export function poolSummary() {
  return HOOK_SPEECH_CATEGORIES.map((category) => ({
    category,
    count: hookSpeechPools[category].length,
    messages: [...hookSpeechPools[category]],
  }));
}

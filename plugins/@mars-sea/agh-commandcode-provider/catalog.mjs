// Catalog extracted from the source snapshot (src/model-snapshot.ts): one row
// per id in KNOWN_PLANS, the output-token ceiling from MODEL_OUTPUT_TOKEN_LIMITS
// where stated, and image input from KNOWN_IMAGE_MODELS.
export const CATALOG = [
  {
    "id": "MiniMaxAI/MiniMax-M2.5",
    "tier": "go",
    "maxTokens": 131072
  },
  {
    "id": "MiniMaxAI/MiniMax-M2.7",
    "tier": "go",
    "maxTokens": 131072
  },
  {
    "id": "MiniMaxAI/MiniMax-M3",
    "tier": "go",
    "maxTokens": 524288,
    "image": true
  },
  {
    "id": "Qwen/Qwen3.6-Max-Preview",
    "tier": "go"
  },
  {
    "id": "Qwen/Qwen3.6-Plus",
    "tier": "go",
    "maxTokens": 65536,
    "image": true
  },
  {
    "id": "Qwen/Qwen3.7-Flash",
    "tier": "go",
    "maxTokens": 131072,
    "image": true
  },
  {
    "id": "Qwen/Qwen3.7-Max",
    "tier": "go",
    "maxTokens": 131072
  },
  {
    "id": "Qwen/Qwen3.7-Plus",
    "tier": "go",
    "maxTokens": 131072,
    "image": true
  },
  {
    "id": "Qwen/Qwen3.8-27B",
    "tier": "go",
    "image": true
  },
  {
    "id": "Qwen/Qwen3.8-Flash",
    "tier": "go",
    "maxTokens": 131072,
    "image": true
  },
  {
    "id": "Qwen/Qwen3.8-Max",
    "tier": "go",
    "maxTokens": 131072,
    "image": true
  },
  {
    "id": "Qwen/Qwen4-Max",
    "tier": "go",
    "maxTokens": 262144,
    "image": true
  },
  {
    "id": "Qwen/Qwen3.8-Max-0902",
    "tier": "go",
    "maxTokens": 131072,
    "image": true
  },
  {
    "id": "Qwen/Qwen3.8-Max-Prime",
    "tier": "goat",
    "maxTokens": 131072,
    "image": true
  },
  {
    "id": "Qwen/Qwen3.8-Omni-Flash",
    "tier": "go",
    "maxTokens": 131072,
    "image": true
  },
  {
    "id": "deepseek/deepseek-v4-flash-fast",
    "tier": "go",
    "maxTokens": 384000
  },
  {
    "id": "deepseek/deepseek-v4.1-flash",
    "tier": "go",
    "image": true
  },
  {
    "id": "deepseek/deepseek-v4.1-flash-fast",
    "tier": "go",
    "image": true
  },
  {
    "id": "deepseek/deepseek-v4-flash",
    "tier": "go",
    "maxTokens": 393216
  },
  {
    "id": "deepseek/deepseek-v4-flash-vision-exp",
    "tier": "go",
    "maxTokens": 393216,
    "image": true
  },
  {
    "id": "deepseek/deepseek-v4-pro",
    "tier": "go",
    "maxTokens": 393216
  },
  {
    "id": "gpt-5.6-luna",
    "tier": "go",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "gpt-6-luna",
    "tier": "go",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "meituan/LongCat-2.0",
    "tier": "go",
    "maxTokens": 131072
  },
  {
    "id": "inclusionai/ling-3.1-flash",
    "tier": "go"
  },
  {
    "id": "inclusionai/ling-3.1-flash-1019",
    "tier": "go",
    "maxTokens": 262144
  },
  {
    "id": "thinkingmachines/inkling-2-mini",
    "tier": "go",
    "maxTokens": 65536,
    "image": true
  },
  {
    "id": "thinkingmachines/inkling-2-small",
    "tier": "go",
    "maxTokens": 262144,
    "image": true
  },
  {
    "id": "meta/muse-spark-open",
    "tier": "go",
    "image": true
  },
  {
    "id": "meta/muse-ember",
    "tier": "go",
    "image": true
  },
  {
    "id": "meta/muse-ember-1.1",
    "tier": "go",
    "maxTokens": 524288,
    "image": true
  },
  {
    "id": "mistral/mistral-large-4",
    "tier": "go",
    "image": true
  },
  {
    "id": "mistral/mistral-5-flash",
    "tier": "go",
    "image": true
  },
  {
    "id": "mistral/mistral-5-nano",
    "tier": "go",
    "image": true
  },
  {
    "id": "minimax/minimax-m3.1-flash",
    "tier": "go",
    "maxTokens": 524288,
    "image": true
  },
  {
    "id": "minimax/minimax-m4",
    "tier": "go",
    "maxTokens": 262144,
    "image": true
  },
  {
    "id": "moonshotai/Kimi-K2.5",
    "tier": "go",
    "image": true
  },
  {
    "id": "moonshotai/Kimi-K2.6",
    "tier": "go",
    "maxTokens": 262144,
    "image": true
  },
  {
    "id": "moonshotai/Kimi-K2.7-Code",
    "tier": "go",
    "maxTokens": 262144,
    "image": true
  },
  {
    "id": "moonshotai/Kimi-K2.7-Code-Highspeed",
    "tier": "go",
    "maxTokens": 262144,
    "image": true
  },
  {
    "id": "moonshotai/Kimi-K3",
    "tier": "go",
    "maxTokens": 1048576,
    "image": true
  },
  {
    "id": "moonshotai/Kimi-K3.1-Pro",
    "tier": "go",
    "maxTokens": 1048576,
    "image": true
  },
  {
    "id": "nvidia/nemotron-3-ultra-550b-a55b",
    "tier": "go",
    "maxTokens": 65536
  },
  {
    "id": "nvidia/nemotron-3.5-super-vl",
    "tier": "go",
    "image": true
  },
  {
    "id": "ornith/ornith-1.5-122b",
    "tier": "go",
    "maxTokens": 32768,
    "image": true
  },
  {
    "id": "reflection/beam-contributor:free",
    "tier": "go"
  },
  {
    "id": "stepfun/Step-3.5-Flash",
    "tier": "go",
    "maxTokens": 256000
  },
  {
    "id": "stepfun/Step-3.7-Flash",
    "tier": "go",
    "maxTokens": 256000,
    "image": true
  },
  {
    "id": "stepfun/Step-5",
    "tier": "goat",
    "maxTokens": 65536,
    "image": true
  },
  {
    "id": "stealth/glyph-cluster:free",
    "tier": "go",
    "maxTokens": 256000
  },
  {
    "id": "tencent/hy3-paid",
    "tier": "go",
    "maxTokens": 128000
  },
  {
    "id": "tencent/hy4",
    "tier": "go",
    "image": true
  },
  {
    "id": "tencent/hy4-preview",
    "tier": "go"
  },
  {
    "id": "tencent/hy4-flash",
    "tier": "go",
    "image": true
  },
  {
    "id": "tencent/hy4.1-flash",
    "tier": "go",
    "image": true
  },
  {
    "id": "recursive/flint-v1.1:free",
    "tier": "go",
    "maxTokens": 235929
  },
  {
    "id": "subquadratic/subq-savant-1.4",
    "tier": "go",
    "image": true
  },
  {
    "id": "subquadratic/subq-savant-1.5",
    "tier": "go",
    "image": true
  },
  {
    "id": "thinkingmachines/inkling",
    "tier": "go",
    "image": true
  },
  {
    "id": "thinkingmachines/inkling-small",
    "tier": "go",
    "maxTokens": 65536,
    "image": true
  },
  {
    "id": "xai/grok-4.5",
    "tier": "go",
    "maxTokens": 500000,
    "image": true
  },
  {
    "id": "xiaomi/mimo-v2.6-flash",
    "tier": "go",
    "maxTokens": 131072,
    "image": true
  },
  {
    "id": "xiaomi/mimo-v2.6-pro",
    "tier": "go",
    "maxTokens": 131072,
    "image": true
  },
  {
    "id": "z-ai/glm-5.3-flash",
    "tier": "go",
    "maxTokens": 131072,
    "image": true
  },
  {
    "id": "z-ai/glm-5.3-flashx",
    "tier": "go",
    "maxTokens": 131072,
    "image": true
  },
  {
    "id": "zai-org/GLM-5",
    "tier": "go",
    "maxTokens": 131072
  },
  {
    "id": "zai-org/GLM-5.1",
    "tier": "go",
    "maxTokens": 131072
  },
  {
    "id": "zai-org/GLM-5.2",
    "tier": "go",
    "maxTokens": 131072
  },
  {
    "id": "zai-org/GLM-5.2-Fast",
    "tier": "go"
  },
  {
    "id": "zai-org/GLM-5.3",
    "tier": "go",
    "maxTokens": 131072
  },
  {
    "id": "amazon/ergo-1.0",
    "tier": "go",
    "maxTokens": 131072
  },
  {
    "id": "deepseek/deepseek-v4.1-flash-ultrafast",
    "tier": "goat",
    "image": true
  },
  {
    "id": "google/gemini-helium",
    "tier": "goat",
    "maxTokens": 65536,
    "image": true
  },
  {
    "id": "claude-haiku-5-5",
    "tier": "goat",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "claude-sonnet-5-5",
    "tier": "goat",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "claude-sonnet-5-6",
    "tier": "goat",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "google/gemini-3.7-flash",
    "tier": "goat",
    "maxTokens": 65536,
    "image": true
  },
  {
    "id": "google/gemini-3.8-flash",
    "tier": "goat",
    "maxTokens": 65536,
    "image": true
  },
  {
    "id": "gpt-5.6-sol",
    "tier": "goat",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "meta/muse-spark-1.2",
    "tier": "goat",
    "maxTokens": 131072,
    "image": true
  },
  {
    "id": "meta/muse-spark-1.3",
    "tier": "goat",
    "maxTokens": 131072,
    "image": true
  },
  {
    "id": "xai/grok-4.6",
    "tier": "goat",
    "maxTokens": 500000,
    "image": true
  },
  {
    "id": "xai/grok-4.7",
    "tier": "goat",
    "maxTokens": 500000,
    "image": true
  },
  {
    "id": "xiaomi/mimo-v2.6-pro-ultraspeed",
    "tier": "goat",
    "maxTokens": 131072,
    "image": true
  },
  {
    "id": "zai-org/GLM-5.4",
    "tier": "goat",
    "maxTokens": 131072,
    "image": true
  },
  {
    "id": "claude-haiku-4-5-20251001",
    "tier": "pro",
    "maxTokens": 64000,
    "image": true
  },
  {
    "id": "claude-sonnet-4-6",
    "tier": "pro",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "claude-sonnet-5",
    "tier": "pro",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "google/gemini-4-argon",
    "tier": "pro",
    "maxTokens": 65536,
    "image": true
  },
  {
    "id": "google/gemini-4-carbon",
    "tier": "pro",
    "maxTokens": 65536,
    "image": true
  },
  {
    "id": "google/gemini-4-neon",
    "tier": "pro",
    "maxTokens": 65536,
    "image": true
  },
  {
    "id": "google/gemini-3.1-flash-lite",
    "tier": "pro",
    "maxTokens": 65536,
    "image": true
  },
  {
    "id": "google/gemini-3.5-flash",
    "tier": "pro",
    "maxTokens": 65536,
    "image": true
  },
  {
    "id": "google/gemini-3.5-flash-lite",
    "tier": "pro",
    "maxTokens": 65536,
    "image": true
  },
  {
    "id": "google/gemini-3.6-flash",
    "tier": "pro",
    "maxTokens": 65536,
    "image": true
  },
  {
    "id": "gpt-5.3-codex",
    "tier": "pro",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "gpt-5.4",
    "tier": "pro",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "gpt-5.4-mini",
    "tier": "pro",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "gpt-5.5",
    "tier": "pro",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "gpt-5.6-terra",
    "tier": "pro",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "gpt-6-sol",
    "tier": "pro",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "gpt-6.1-terra",
    "tier": "pro",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "gpt-6.2-sol",
    "tier": "pro",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "meta/muse-spark-1.1",
    "tier": "pro",
    "maxTokens": 131072,
    "image": true
  },
  {
    "id": "claude-fable-5-2",
    "tier": "provider",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "claude-fable-5-1",
    "tier": "provider",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "claude-fable-5",
    "tier": "provider",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "claude-opus-4-7",
    "tier": "provider",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "claude-opus-4-8",
    "tier": "provider",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "claude-opus-5-5",
    "tier": "provider",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "claude-opus-5",
    "tier": "provider",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "claude-opus-5-6",
    "tier": "provider",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "gpt-6-astra",
    "tier": "provider",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "gpt-6.2-astra",
    "tier": "provider",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "gpt-6.3-astra",
    "tier": "provider",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "sakana/fugu-ultra",
    "tier": "provider",
    "maxTokens": 1000000,
    "image": true
  },
  {
    "id": "gpt-6.1-sol",
    "tier": "max",
    "maxTokens": 128000,
    "image": true
  },
  {
    "id": "meta/muse-wonder-1.0",
    "tier": "max",
    "maxTokens": 131072,
    "image": true
  },
  {
    "id": "stealth/crux-alpha:free",
    "tier": "go",
    "image": true
  }
]

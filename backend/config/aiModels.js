/**
 * Centralized AI provider & interleaved fallback configuration.
 * Update model IDs here or via environment variables without touching core routing logic.
 *
 * Interleaved Fallback Chain Order:
 *  1. Primary    : Gemini Pro / Flagship (fast primary, generous context & quota)
 *  2. Fallback 1 : Claude Sonnet         (cross-provider failover)
 *  3. Fallback 2 : Gemini Flash          (fast, lightweight Gemini backup)
 *  4. Fallback 3 : Claude Haiku          (fastest Claude emergency backup)
 */

const DEFAULT_AI_TIMEOUT_MS = 15000;

function resolveTimeoutMs() {
  const raw = parseInt(process.env.AI_MODEL_TIMEOUT_MS || '', 10);
  if (!isNaN(raw) && raw > 0) {
    return Math.min(raw, DEFAULT_AI_TIMEOUT_MS);
  }
  return DEFAULT_AI_TIMEOUT_MS;
}

const AI_MODELS = {
  geminiPro: (process.env.AI_MODEL_PRIMARY || process.env.GEMINI_PRO_MODEL || 'gemini-4-neon').trim(),
  claudeSonnet: (process.env.AI_MODEL_FALLBACK_1 || process.env.CLAUDE_SONNET_MODEL || 'claude-sonnet-5-6').trim(),
  geminiFlash: (process.env.AI_MODEL_FALLBACK_2 || process.env.GEMINI_FLASH_MODEL || 'gemini-3.8-flash').trim(),
  claudeHaiku: (process.env.AI_MODEL_FALLBACK_3 || process.env.CLAUDE_HAIKU_MODEL || 'claude-haiku-5-5').trim(),
};

const MODEL_CHAIN = [
  { role: 'primary', provider: 'gemini', model: AI_MODELS.geminiPro },
  { role: 'fallback_1', provider: 'claude', model: AI_MODELS.claudeSonnet },
  { role: 'fallback_2', provider: 'gemini', model: AI_MODELS.geminiFlash },
  { role: 'fallback_3', provider: 'claude', model: AI_MODELS.claudeHaiku },
];

const GEMINI_MODELS = MODEL_CHAIN.filter((m) => m.provider === 'gemini').map((m) => m.model);
const CLAUDE_MODELS = MODEL_CHAIN.filter((m) => m.provider === 'claude').map((m) => m.model);

function getModelChain() {
  const chain = [
    {
      role: 'primary',
      provider: 'gemini',
      model: (process.env.AI_MODEL_PRIMARY || process.env.GEMINI_PRO_MODEL || AI_MODELS.geminiPro).trim(),
    },
    {
      role: 'fallback_1',
      provider: 'claude',
      model: (process.env.AI_MODEL_FALLBACK_1 || process.env.CLAUDE_SONNET_MODEL || AI_MODELS.claudeSonnet).trim(),
    },
    {
      role: 'fallback_2',
      provider: 'gemini',
      model: (process.env.AI_MODEL_FALLBACK_2 || process.env.GEMINI_FLASH_MODEL || AI_MODELS.geminiFlash).trim(),
    },
    {
      role: 'fallback_3',
      provider: 'claude',
      model: (process.env.AI_MODEL_FALLBACK_3 || process.env.CLAUDE_HAIKU_MODEL || AI_MODELS.claudeHaiku).trim(),
    },
  ];
  return chain;
}

module.exports = {
  AI_MODELS,
  MODEL_CHAIN,
  GEMINI_MODELS,
  CLAUDE_MODELS,
  MODEL_TIMEOUT_MS: resolveTimeoutMs(),
  getModelChain,
  resolveTimeoutMs,
};

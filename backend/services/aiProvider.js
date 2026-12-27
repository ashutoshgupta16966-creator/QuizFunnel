/**
 * aiProvider.js
 * Unified, resilient AI service implementing an interleaved cross-provider fallback chain:
 *   Primary    : Gemini Pro / Flagship (e.g. gemini-4-neon)
 *   Fallback 1 : Claude Sonnet         (e.g. claude-sonnet-5-6)
 *   Fallback 2 : Gemini Flash          (e.g. gemini-3.8-flash)
 *   Fallback 3 : Claude Haiku          (e.g. claude-haiku-5-5)
 *
 * Enforces:
 * - Strict maximum 15-second (15,000 ms) timeout per model attempt
 * - Immediate failover on HTTP 429, 500/502/503/504, network failures, or timeouts
 * - Strict interleaved order with zero back-to-back retries on the same provider
 * - Normalized response shape regardless of responding provider
 */

const {
  AI_MODELS,
  MODEL_CHAIN,
  GEMINI_MODELS,
  CLAUDE_MODELS,
  MODEL_TIMEOUT_MS,
  getModelChain,
  resolveTimeoutMs,
} = require('../config/aiModels');
const { extractTextFromPdfBuffer, parseQuestionsFromRawText } = require('./pdfExtractionService');

let GoogleGenAI;
try {
  const genaiPkg = require('@google/genai');
  GoogleGenAI = genaiPkg.GoogleGenAI;
} catch (e) {
  console.warn('[AI Provider]: @google/genai package not found:', e.message);
}

const FAILOVER_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

function hasValidGeminiKey() {
  return Boolean(
    process.env.GEMINI_API_KEY &&
    process.env.GEMINI_API_KEY !== 'your_google_gemini_api_key_here'
  );
}

function hasValidClaudeKey() {
  return Boolean(
    process.env.ANTHROPIC_API_KEY &&
    process.env.ANTHROPIC_API_KEY !== 'your_anthropic_api_key_here'
  );
}

function isAuthError(statusCode, errMsg = '') {
  if (statusCode === 401 || statusCode === 403) return true;
  return Boolean(/unauthorized|invalid api key|credit balance|authentication/i.test(errMsg));
}

function extractStatusCode(err, explicitStatus = null) {
  if (typeof explicitStatus === 'number' && explicitStatus > 0) return explicitStatus;
  if (typeof err?.status === 'number') return err.status;
  if (typeof err?.statusCode === 'number') return err.statusCode;
  if (typeof err?.response?.status === 'number') return err.response.status;
  const msg = String(err?.message || '');
  const match = msg.match(/\b(400|401|403|404|408|429|500|502|503|504)\b/);
  if (match) return Number(match[1]);
  return null;
}

function extractErrorCodeLabel(err, statusCode = null, timedOut = false) {
  if (timedOut) return 'TIMEOUT';
  if (statusCode) return `HTTP_${statusCode}`;
  if (err?.code) return String(err.code);
  if (/fetch|network|econn|enotfound|etimedout|socket/i.test(String(err?.message || ''))) {
    return 'NETWORK_ERROR';
  }
  return 'ERROR';
}

function cleanJsonCodeblock(rawText) {
  let cleaned = (rawText || '').trim();
  const codeBlockMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (codeBlockMatch) {
    return codeBlockMatch[1].trim();
  }
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    return cleaned.slice(firstBrace, lastBrace + 1).trim();
  }
  return cleaned;
}

/**
 * Strips leading option prefixes like "A. ", "(B) ", "C) ", "Option D: " from option text
 */
function cleanOptionPrefix(text) {
  if (!text || typeof text !== 'string') return '';
  return text.trim().replace(/^(\(?[a-dA-D1-4]\)?\s*[:.)-]\s*|^option\s*[a-dA-D1-4]\s*[:.)-]\s*)/i, '').trim() || text.trim();
}

/**
 * Tests if an option is a placeholder like "Option A"
 */
function isGenericPlaceholderOption(text) {
  if (!text || typeof text !== 'string') return true;
  const trimmed = text.trim();
  if (!trimmed) return true;
  return /^(option|choice)\s*[a-d1-4]?$/i.test(trimmed) || /^[a-d][.)]?$/i.test(trimmed);
}

/**
 * Normalizes flexible `prompt` and/or `messages` inputs into { systemPrompt, userPrompt, claudeMessages }.
 */
function normalizePromptInputs({ prompt = '', systemPrompt = '', messages = null }) {
  let resolvedSystem = typeof systemPrompt === 'string' ? systemPrompt.trim() : '';
  const normalizedMessages = [];

  if (Array.isArray(messages) && messages.length > 0) {
    for (const msg of messages) {
      if (!msg) continue;
      const role = String(msg.role || 'user').toLowerCase();
      const rawContent = msg.content;

      if (role === 'system') {
        const sysText = typeof rawContent === 'string' ? rawContent.trim() : '';
        if (sysText) {
          resolvedSystem = resolvedSystem ? `${resolvedSystem}\n\n${sysText}` : sysText;
        }
        continue;
      }

      const mappedRole = role === 'assistant' || role === 'model' ? 'assistant' : 'user';
      if (typeof rawContent === 'string' || Array.isArray(rawContent)) {
        normalizedMessages.push({ role: mappedRole, content: rawContent });
      }
    }
  }

  let geminiPrompt = typeof prompt === 'string' ? prompt : '';
  if (!geminiPrompt && normalizedMessages.length > 0) {
    geminiPrompt = normalizedMessages
      .map((m) => {
        const txt = Array.isArray(m.content)
          ? m.content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
          : String(m.content || '');
        return normalizedMessages.length > 1 ? `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${txt}` : txt;
      })
      .filter(Boolean)
      .join('\n\n');
  }

  const claudeMessages = normalizedMessages.length > 0
    ? normalizedMessages
    : [{ role: 'user', content: geminiPrompt }];

  return {
    systemPrompt: resolvedSystem,
    geminiPrompt,
    claudeMessages,
  };
}

/**
 * Builds Gemini `contents` payload for single-turn, multi-turn messages, or multimodal parts.
 */
function buildGeminiContents({ geminiPrompt, messages = null, inlineParts = [] }) {
  if (inlineParts.length > 0) {
    return [...inlineParts, geminiPrompt];
  }
  if (Array.isArray(messages) && messages.some((m) => m && m.role !== 'system')) {
    const turns = messages
      .filter((m) => m && String(m.role || '').toLowerCase() !== 'system')
      .map((m) => {
        const role = String(m.role || '').toLowerCase();
        const geminiRole = role === 'assistant' || role === 'model' ? 'model' : 'user';
        const txt = Array.isArray(m.content)
          ? m.content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
          : String(m.content || '');
        return { role: geminiRole, parts: [{ text: txt }] };
      })
      .filter((t) => t.parts[0].text);
    if (turns.length > 0) {
      return turns;
    }
  }
  return geminiPrompt;
}

/**
 * Executes a single Claude request with a strict timeout (default 15s).
 * Never retries back-to-back on the same provider.
 */
async function callClaude({
  model,
  systemPrompt = '',
  prompt = '',
  messages = null,
  maxTokens = 2048,
  contentBlocks = null,
  timeoutMs = null,
}) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey || apiKey === 'your_anthropic_api_key_here') {
    return {
      success: false,
      skipped: true,
      statusCode: null,
      errorCode: 'NO_API_KEY',
      elapsed: 0,
      error: 'ANTHROPIC_API_KEY not configured',
    };
  }

  const effectiveTimeout = Math.min(timeoutMs || resolveTimeoutMs(), resolveTimeoutMs());
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, effectiveTimeout);

  const normalized = normalizePromptInputs({ prompt, systemPrompt, messages });
  const requestMessages = contentBlocks
    ? [{ role: 'user', content: contentBlocks }]
    : normalized.claudeMessages;

  const t0 = Date.now();
  try {
    const body = {
      model,
      max_tokens: maxTokens,
      messages: requestMessages,
    };
    if (normalized.systemPrompt) {
      body.system = normalized.systemPrompt;
    }

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'pdfs-2024-09-25',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const elapsed = Date.now() - t0;

    if (!response.ok) {
      const statusCode = response.status;
      const errText = await response.text().catch(() => '');
      let errMsg = `HTTP ${statusCode}`;
      try {
        const parsed = JSON.parse(errText);
        if (parsed.error?.message) errMsg = parsed.error.message;
      } catch { /* noop */ }
      return {
        success: false,
        statusCode,
        errorCode: `HTTP_${statusCode}`,
        failoverImmediate: FAILOVER_HTTP_STATUSES.has(statusCode),
        elapsed,
        error: errMsg,
      };
    }

    const json = await response.json();
    const text = Array.isArray(json.content)
      ? json.content.filter((b) => b?.type === 'text' && b?.text).map((b) => b.text).join('')
      : (json.content?.[0]?.text || '');

    if (!text || !text.trim()) {
      return {
        success: false,
        statusCode: response.status || 200,
        errorCode: 'EMPTY_RESPONSE',
        elapsed,
        error: 'Empty response returned from Claude',
      };
    }

    return {
      success: true,
      text,
      statusCode: response.status || 200,
      elapsed,
    };
  } catch (err) {
    const elapsed = Date.now() - t0;
    const isTimeout = err.name === 'AbortError' || err.code === 20;
    const statusCode = extractStatusCode(err);
    const errorCode = extractErrorCodeLabel(err, statusCode, isTimeout);
    return {
      success: false,
      timedOut: isTimeout,
      statusCode,
      errorCode,
      elapsed,
      error: isTimeout ? `Timed out after ${effectiveTimeout}ms` : (err.message || 'Network failure'),
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Executes a single Gemini request using @google/genai with a strict timeout (default 15s).
 * Never retries back-to-back on the same provider.
 */
async function callGemini({
  model,
  prompt = '',
  messages = null,
  systemPrompt = '',
  inlineParts = [],
  jsonMode = false,
  timeoutMs = null,
}) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'your_google_gemini_api_key_here') {
    return {
      success: false,
      skipped: true,
      statusCode: null,
      errorCode: 'NO_API_KEY',
      elapsed: 0,
      error: 'GEMINI_API_KEY not configured',
    };
  }

  if (!GoogleGenAI) {
    return {
      success: false,
      statusCode: null,
      errorCode: 'SDK_MISSING',
      elapsed: 0,
      error: '@google/genai SDK not available',
    };
  }

  const effectiveTimeout = Math.min(timeoutMs || resolveTimeoutMs(), resolveTimeoutMs());
  const controller = new AbortController();
  let timeoutId;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      const timeoutErr = new Error(`Timed out after ${effectiveTimeout}ms`);
      timeoutErr.name = 'AbortError';
      reject(timeoutErr);
    }, effectiveTimeout);
  });

  const normalized = normalizePromptInputs({ prompt, systemPrompt, messages });
  const contents = buildGeminiContents({
    geminiPrompt: normalized.geminiPrompt,
    messages,
    inlineParts,
  });

  const t0 = Date.now();
  try {
    const ai = new GoogleGenAI({ apiKey });
    const config = { abortSignal: controller.signal };
    if (jsonMode) config.responseMimeType = 'application/json';
    if (normalized.systemPrompt) config.systemInstruction = normalized.systemPrompt;

    const requestPromise = ai.models.generateContent({
      model,
      contents,
      config,
    });
    requestPromise.catch(() => {}); // avoid unhandled rejection if timeout wins race

    const response = await Promise.race([requestPromise, timeoutPromise]);
    const elapsed = Date.now() - t0;
    const rawText = response?.text || response?.candidates?.[0]?.content?.parts?.[0]?.text || '';

    if (rawText && rawText.trim()) {
      return {
        success: true,
        text: rawText,
        statusCode: 200,
        elapsed,
      };
    }

    return {
      success: false,
      statusCode: 200,
      errorCode: 'EMPTY_RESPONSE',
      elapsed,
      error: 'Empty response returned from Gemini',
    };
  } catch (err) {
    const elapsed = Date.now() - t0;
    const isTimeout = err.name === 'AbortError' || err.code === 20;
    const statusCode = extractStatusCode(err);
    const errorCode = extractErrorCodeLabel(err, statusCode, isTimeout);
    return {
      success: false,
      timedOut: isTimeout,
      statusCode,
      errorCode,
      failoverImmediate: FAILOVER_HTTP_STATUSES.has(statusCode),
      elapsed,
      error: isTimeout ? `Timed out after ${effectiveTimeout}ms` : (err.message || 'Network failure'),
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Clean, reusable interleaved fallback helper.
 * Walks MODEL_CHAIN strictly in order (Gemini Pro -> Claude Sonnet -> Gemini Flash -> Claude Haiku),
 * executing at most one attempt per model with strict <=15s timeout and normalized output.
 *
 * @param {Object} params
 * @param {Function} params.invokeModel - async ({ provider, model, role, timeoutMs }) => callResult
 * @param {Function|null} [params.validate] - optional validator (rawText) => boolean
 * @param {boolean} [params.geminiAvailable] - whether Gemini can be called
 * @param {boolean} [params.claudeAvailable] - whether Claude can be called
 * @param {string} [params.mode] - log context ('text' | 'multimodal')
 * @returns {Promise<{ text: string, content: string, modelUsed: string, provider: string, role: string, elapsed: number, latencyMs: number, attempts: Array }>}
 */
async function runInterleavedFallback({
  invokeModel,
  validate = null,
  geminiAvailable = hasValidGeminiKey(),
  claudeAvailable = hasValidClaudeKey(),
  mode = 'text',
}) {
  const chain = getModelChain();
  const timeoutMs = resolveTimeoutMs();
  const disabledProviders = new Set();
  const attempts = [];

  if (!geminiAvailable) {
    disabledProviders.add('gemini');
    console.warn(`[AI Provider] (${mode}): GEMINI_API_KEY not configured — skipping Gemini models.`);
  }
  if (!claudeAvailable) {
    disabledProviders.add('claude');
    console.warn(`[AI Provider] (${mode}): ANTHROPIC_API_KEY not configured — skipping Claude models.`);
  }

  for (const step of chain) {
    const { role, provider, model } = step;
    if (disabledProviders.has(provider)) {
      attempts.push({ role, provider, model, status: 'SKIPPED', errorCode: 'PROVIDER_SKIPPED', latencyMs: 0 });
      continue;
    }

    const tStart = Date.now();
    const res = await invokeModel({ role, provider, model, timeoutMs });
    const latencyMs = typeof res?.elapsed === 'number' ? res.elapsed : (Date.now() - tStart);

    if (res?.success && res?.text) {
      if (!validate || validate(res.text)) {
        console.log(
          `[AI Provider] SUCCESS (${mode}) | role=${role} | provider=${provider} | model="${model}" | latency=${latencyMs}ms`
        );
        attempts.push({ role, provider, model, status: 'SUCCESS', statusCode: res.statusCode || 200, latencyMs });
        return {
          text: res.text,
          content: res.text,
          modelUsed: model,
          provider,
          role,
          elapsed: latencyMs,
          latencyMs,
          attempts,
        };
      }

      console.warn(
        `[AI Provider] FAIL (${mode}) | role=${role} | provider=${provider} | model="${model}" | code=INVALID_OUTPUT | latency=${latencyMs}ms | reason="Validation rejected response"`
      );
      attempts.push({ role, provider, model, status: 'FAILED', errorCode: 'INVALID_OUTPUT', latencyMs });
      continue;
    }

    const errCode = res?.errorCode || extractErrorCodeLabel(null, res?.statusCode, Boolean(res?.timedOut));
    console.warn(
      `[AI Provider] FAIL (${mode}) | role=${role} | provider=${provider} | model="${model}" | code=${errCode} | latency=${latencyMs}ms | reason="${res?.error || 'Unknown error'}"`
    );
    attempts.push({
      role,
      provider,
      model,
      status: res?.timedOut ? 'TIMEOUT' : 'FAILED',
      statusCode: res?.statusCode || null,
      errorCode: errCode,
      latencyMs,
      error: res?.error,
    });

    if (isAuthError(res?.statusCode, res?.error)) {
      console.warn(
        `[AI Provider] (${mode}): ${provider} auth/credit error (${errCode}). Skipping remaining ${provider} entries in chain.`
      );
      disabledProviders.add(provider);
    }
  }

  const summary = attempts
    .map((a) => `${a.provider}:${a.model}=${a.errorCode || a.status}(${a.latencyMs}ms)`)
    .join(', ');
  const err = new Error(`All AI models in the interleaved fallback chain failed (${summary}).`);
  err.attempts = attempts;
  throw err;
}

/**
 * High-level normalized fallback helper supporting `prompt` or `messages`, plus optional systemPrompt/jsonMode.
 */
async function generateWithFallback({
  prompt = '',
  messages = null,
  systemPrompt = '',
  jsonMode = false,
  maxTokens = 2048,
  validate = null,
}) {
  return runInterleavedFallback({
    mode: 'text',
    validate,
    invokeModel: ({ provider, model, timeoutMs }) => {
      if (provider === 'gemini') {
        return callGemini({ model, prompt, messages, systemPrompt, jsonMode, timeoutMs });
      }
      return callClaude({ model, prompt, messages, systemPrompt, maxTokens, timeoutMs });
    },
  });
}

/**
 * Text Generation Fallback Runner (backward-compatible wrapper around generateWithFallback).
 */
async function generateTextWithFallback({ prompt = '', messages = null, systemPrompt = '', jsonMode = false, maxTokens = 2048, validate = null }) {
  return generateWithFallback({ prompt, messages, systemPrompt, jsonMode, maxTokens, validate });
}

/**
 * Multimodal Document Extraction Fallback Runner using the interleaved chain:
 * Primary: Gemini Pro -> Fallback 1: Claude Sonnet -> Fallback 2: Gemini Flash -> Fallback 3: Claude Haiku.
 */
async function generateMultimodalWithFallback({ files, inlineParts = [], promptText, systemPrompt = '', validate = null }) {
  const hasGeminiKey = hasValidGeminiKey();
  const hasClaudeKey = hasValidClaudeKey();

  // Eagerly extract raw text from any uploaded PDF documents for text-mode/offline safety nets
  let extractedPdfText = '';
  if (Array.isArray(files)) {
    for (const f of files) {
      const mime = (f.mimetype || '').toLowerCase();
      const name = (f.originalname || '').toLowerCase();
      if (mime === 'application/pdf' || name.endsWith('.pdf')) {
        try {
          const txt = await extractTextFromPdfBuffer(f.buffer);
          if (txt && txt.trim()) {
            extractedPdfText += (extractedPdfText ? '\n\n' : '') + txt.trim();
          }
        } catch (pdfTxtErr) {
          console.warn('[AI Provider]: Failed extracting PDF text:', pdfTxtErr.message);
        }
      }
    }
  }

  // Prepare Claude content blocks once if Claude key is configured and files exist
  let claudeContentBlocks = null;
  if (hasClaudeKey && Array.isArray(files) && files.length > 0) {
    try {
      claudeContentBlocks = [];
      for (const f of files) {
        let b64 = '';
        if (f.buffer && Buffer.isBuffer(f.buffer)) {
          b64 = f.buffer.toString('base64');
        } else if (typeof f.buffer === 'string') {
          b64 = f.buffer;
        } else if (f.data) {
          b64 = Buffer.isBuffer(f.data) ? f.data.toString('base64') : String(f.data);
        }
        if (b64.includes('base64,')) {
          b64 = b64.split('base64,')[1];
        }

        const rawMime = (f.mimetype || '').toLowerCase().trim();
        const mime = rawMime === 'image/jpg' ? 'image/jpeg' : (rawMime || 'image/jpeg');

        if (mime === 'application/pdf') {
          claudeContentBlocks.push({
            type: 'document',
            source: {
              type: 'base64',
              media_type: 'application/pdf',
              data: b64,
            },
          });
        } else {
          claudeContentBlocks.push({
            type: 'image',
            source: {
              type: 'base64',
              media_type: mime,
              data: b64,
            },
          });
        }
      }
      claudeContentBlocks.push({ type: 'text', text: promptText });
    } catch (claudePrepErr) {
      console.warn('[AI Provider]: Failed preparing Claude multimodal blocks:', claudePrepErr.message);
      claudeContentBlocks = null;
    }
  }

  try {
    return await runInterleavedFallback({
      mode: 'multimodal',
      validate,
      geminiAvailable: hasGeminiKey,
      claudeAvailable: Boolean(hasClaudeKey && claudeContentBlocks),
      invokeModel: ({ provider, model, timeoutMs }) => {
        if (provider === 'gemini') {
          return callGemini({
            model,
            prompt: promptText,
            systemPrompt,
            inlineParts,
            jsonMode: true,
            timeoutMs,
          });
        }
        return callClaude({
          model,
          prompt: promptText,
          systemPrompt,
          contentBlocks: claudeContentBlocks,
          maxTokens: 4096,
          timeoutMs,
        });
      },
    });
  } catch (multimodalErr) {
    console.warn(`[AI Provider]: Interleaved multimodal chain exhausted: ${multimodalErr.message}`);
  }

  // Fallback for PDFs with selectable text: direct text extraction via interleaved text chain
  if (extractedPdfText && extractedPdfText.trim().length > 20) {
    console.log(`[AI Provider]: Attempting PDF text-mode extraction (${extractedPdfText.length} chars) across interleaved fallback chain...`);
    const textExtractionPrompt = `${promptText}\n\n=== VERBATIM DOCUMENT TEXT TRANSCRIPTION ===\n${extractedPdfText}`;

    if (hasClaudeKey || hasGeminiKey) {
      try {
        const textAiRes = await generateWithFallback({
          prompt: textExtractionPrompt,
          systemPrompt,
          jsonMode: true,
          maxTokens: 4096,
          validate,
        });
        if (textAiRes && textAiRes.text) {
          console.log(`[AI Provider]: Extracted questions via text-mode "${textAiRes.modelUsed}" (${textAiRes.provider}).`);
          return {
            ...textAiRes,
            modelUsed: `${textAiRes.modelUsed} (text-mode)`,
          };
        }
      } catch (textAiErr) {
        console.warn('[AI Provider]: PDF text-mode fallback failed:', textAiErr.message);
      }
    }

    // Final offline parser fallback when all external APIs are unavailable
    console.log('[AI Provider]: Running local offline question parser on extracted PDF text...');
    const localResult = parseQuestionsFromRawText(extractedPdfText);
    if (Array.isArray(localResult.questions) && localResult.questions.length > 0) {
      console.log(`[AI Provider]: Offline parser extracted ${localResult.questions.length} questions from PDF.`);
      const serialized = JSON.stringify(localResult);
      return {
        text: serialized,
        content: serialized,
        modelUsed: 'local-offline-parser',
        provider: 'local',
        role: 'offline',
        elapsed: 0,
        latencyMs: 0,
        attempts: [],
      };
    }
  }

  const claudeStatus = hasClaudeKey ? 'configured' : 'missing';
  const geminiStatus = hasGeminiKey ? 'configured' : 'missing';
  throw new Error(
    `Document extraction failed across all Gemini and Claude fallback models. ` +
    `(Gemini API key: ${geminiStatus}, Claude API key: ${claudeStatus}). ` +
    `Please ensure a valid GEMINI_API_KEY or ANTHROPIC_API_KEY is active in your environment, ` +
    `or upload a document with clear, readable text.`
  );
}

/**
 * Unified MCQ Option Generator using the interleaved fallback chain.
 */
async function generateMcqOptionsUnified({ questionText, knownAnswer = '' }) {
  const cleanQ = (questionText || '').trim();
  const cleanKnown = (knownAnswer || '').trim();

  const knownDirective = cleanKnown
    ? `\n\nPRIORITY MANDATE — SOURCE MATERIAL KNOWN ANSWER:
The correct answer for this question from the source document is ALREADY VERIFIED as: "${cleanKnown}"
You MUST include this exact answer ("${cleanKnown}") as one of the 4 options.
The "correctIndex" MUST point to this answer.
DO NOT substitute, modify, or guess a different correct answer. Only generate 3 realistic, plausible distractors.`
    : '';

  const prompt = `You are a highly accurate academic quiz question expert and assessment designer.

TASK: For the following question, generate exactly 4 multiple-choice options where ONE is verifiably correct and THREE are convincing but incorrect distractors.

QUESTION:
"${cleanQ}"${knownDirective}

STEP 1 — ${cleanKnown ? 'USE PROVIDED ANSWER' : 'SOLVE FIRST'}: ${
    cleanKnown
      ? `The designated correct answer is "${cleanKnown}". Place it as one of the four options.`
      : 'Before generating options, carefully solve or reason through the question yourself to determine the factually/logically correct answer. Double-check your answer. Only then place it as one of the four options.'
  }

STEP 2 — GENERATE DISTRACTORS: Create 3 distractor options that:
  - Are the same TYPE and FORMAT as the correct answer (numbers look like numbers, terms look like terms, formulas look like formulas)
  - Are plausible enough that a student who has NOT studied carefully might pick them
  - Are NOT obviously wrong at a glance — they must require actual knowledge/calculation to rule out
  - Do NOT use generic non-answers like "None of the above", "All of the above", "Cannot be determined" UNLESS the original question is explicitly a True/False or Boolean type
  - Do NOT reuse the correct answer or use near-duplicates

STEP 3 — SHUFFLE: Randomly place the correct answer at index 0, 1, 2, or 3 (not always at index 0).

CRITICAL RULES:
- The "correctIndex" MUST point to the FACTUALLY CORRECT answer (${cleanKnown ? `"${cleanKnown}"` : 'verified'}). Verify this before responding.
- For NUMERICAL / MATHEMATICAL questions: All 4 options MUST be realistic numerical values (e.g. 12, 15, 18, 24 — not "True/False/None").
- For CONCEPTUAL questions: All 4 options MUST be domain-relevant technical terms or short phrases.
- For CODE / FORMULA questions: All 4 options MUST be syntactically valid variations.
- NEVER output generic placeholder strings like "Option A", "Option 1", "Choice B", etc.
- Each option MUST be concise (under 20 words).

Respond ONLY with a valid raw JSON object — no markdown, no backticks, no explanation:
{"options":["...", "...", "...", "..."], "correctIndex": 2}

Where correctIndex is 0-based (0=first option, 1=second, 2=third, 3=fourth).`;

  const validate = (raw) => {
    try {
      const cleaned = cleanJsonCodeblock(raw);
      const parsed = JSON.parse(cleaned);
      return (
        Array.isArray(parsed.options) &&
        parsed.options.length === 4 &&
        typeof parsed.correctIndex === 'number' &&
        parsed.correctIndex >= 0 &&
        parsed.correctIndex <= 3 &&
        !parsed.options.every(isGenericPlaceholderOption)
      );
    } catch {
      return false;
    }
  };

  const { text, modelUsed, provider, elapsed } = await generateWithFallback({
    prompt,
    jsonMode: true,
    validate,
  });

  const parsed = JSON.parse(cleanJsonCodeblock(text));
  let cleanedOpts = parsed.options.map((o) => cleanOptionPrefix(String(o || '')).trim());
  let cIdx = parsed.correctIndex;

  if (cleanKnown) {
    const cleanK = cleanOptionPrefix(cleanKnown).trim();
    const existingMatchIdx = cleanedOpts.findIndex(
      (o) => o.toLowerCase() === cleanK.toLowerCase()
    );
    if (existingMatchIdx >= 0) {
      cIdx = existingMatchIdx;
    } else {
      cleanedOpts[cIdx] = cleanK;
    }
  }

  return {
    options: cleanedOpts,
    correctAnswerIndex: cIdx,
    directAnswer: cleanedOpts[cIdx] || '',
    modelUsed,
    provider,
    elapsed,
  };
}

module.exports = {
  callClaude,
  callGemini,
  runInterleavedFallback,
  generateWithFallback,
  generateTextWithFallback,
  generateMultimodalWithFallback,
  generateMcqOptionsUnified,
  normalizePromptInputs,
  cleanJsonCodeblock,
  cleanOptionPrefix,
  isGenericPlaceholderOption,
  AI_MODELS,
  CLAUDE_MODELS,
  GEMINI_MODELS,
  MODEL_CHAIN,
  MODEL_TIMEOUT_MS,
  getModelChain,
};

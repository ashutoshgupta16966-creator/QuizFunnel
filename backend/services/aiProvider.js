/**
 * aiProvider.js
 * Unified AI service with ordered fallback routing and strict 25-second timeout per model.
 *
 * Model routing chain (exact order):
 * 1. gemini-3.8-flash (Primary - fast & low cost)
 * 2. gemini-3.6-flash (Fallback 1)
 * 3. claude-fable-5   (Fallback 2)
 * 4. claude-sonnet-5  (Fallback 3 - final backup)
 */

const { extractTextFromPdfBuffer, parseQuestionsFromRawText } = require('./pdfExtractionService');

let GoogleGenAI;
try {
  const genaiPkg = require('@google/genai');
  GoogleGenAI = genaiPkg.GoogleGenAI;
} catch (e) {
  console.warn('[AI Provider]: @google/genai package not found:', e.message);
}

const GEMINI_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.6-flash',
];

const CLAUDE_MODELS = [
  'claude-fable-5',
  'claude-sonnet-5',
];

const MODEL_CHAIN = [
  { provider: 'gemini', model: 'gemini-3.8-flash' },
  { provider: 'gemini', model: 'gemini-3.6-flash' },
  { provider: 'claude', model: 'claude-fable-5' },
  { provider: 'claude', model: 'claude-sonnet-5' },
];

const MODEL_TIMEOUT_MS = 25000; // 25 seconds per model call
const CLAUDE_TIMEOUT_MS = MODEL_TIMEOUT_MS;
const CLAUDE_MULTIMODAL_TIMEOUT_MS = MODEL_TIMEOUT_MS;

function isRetryableAuthError(errMsg) {
  return Boolean(errMsg && /unauthorized|invalid api key|credit balance|authentication/i.test(errMsg));
}

function hasValidGeminiKey() {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'your_google_gemini_api_key_here');
}

function hasValidClaudeKey() {
  return Boolean(process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY !== 'your_anthropic_api_key_here');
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
 * Executes a single Claude request with a strict AbortController timeout.
 */
async function callClaude({ model, systemPrompt, prompt, maxTokens = 2048, contentBlocks = null, timeoutMs = null }) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey || apiKey === 'your_anthropic_api_key_here') {
    return { success: false, skipped: true, reason: 'ANTHROPIC_API_KEY not configured' };
  }

  const effectiveTimeout = timeoutMs || (contentBlocks ? CLAUDE_MULTIMODAL_TIMEOUT_MS : CLAUDE_TIMEOUT_MS);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, effectiveTimeout);

  const t0 = Date.now();
  try {
    const messages = [
      {
        role: 'user',
        content: contentBlocks || prompt,
      },
    ];

    const body = {
      model,
      max_tokens: maxTokens,
      messages,
    };
    if (systemPrompt) {
      body.system = systemPrompt;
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

    clearTimeout(timeoutId);
    const elapsed = Date.now() - t0;

    if (!response.ok) {
      const errText = await response.text();
      let errMsg = `HTTP ${response.status}`;
      try {
        const parsed = JSON.parse(errText);
        if (parsed.error?.message) errMsg = parsed.error.message;
      } catch { /* noop */ }
      console.warn(`[AI Provider]: Claude model "${model}" failed after ${elapsed}ms: ${errMsg}`);
      return { success: false, error: errMsg, elapsed };
    }

    const json = await response.json();
    const text = json.content?.[0]?.text || '';
    console.log(`[AI Provider]: Claude model "${model}" succeeded in ${elapsed}ms.`);
    return { success: true, text, elapsed };
  } catch (err) {
    clearTimeout(timeoutId);
    const elapsed = Date.now() - t0;
    const isTimeout = err.name === 'AbortError' || err.code === 20;
    if (isTimeout) {
      console.warn(`[AI Provider]: Claude model "${model}" TIMED OUT after strict ${elapsed}ms limit. Falling back...`);
      return { success: false, timedOut: true, elapsed, error: `Timed out after ${effectiveTimeout}ms` };
    }
    console.warn(`[AI Provider]: Claude model "${model}" error after ${elapsed}ms: ${err.message}`);
    return { success: false, elapsed, error: err.message };
  }
}

/**
 * Executes a Gemini request using the official Google GenAI SDK with a strict 25s timeout.
 */
async function callGemini({ model, prompt, systemPrompt, inlineParts = [], jsonMode = false, timeoutMs = MODEL_TIMEOUT_MS }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'your_google_gemini_api_key_here') {
    console.warn(`[AI Provider]: Skipping Gemini model "${model}" — GEMINI_API_KEY not configured or is placeholder.`);
    return { success: false, skipped: true, reason: 'GEMINI_API_KEY not configured' };
  }

  if (!GoogleGenAI) {
    return { success: false, error: '@google/genai SDK not available' };
  }

  const effectiveTimeout = timeoutMs || MODEL_TIMEOUT_MS;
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

  const t0 = Date.now();
  try {
    const ai = new GoogleGenAI({ apiKey });
    const contents = inlineParts.length > 0 ? [...inlineParts, prompt] : prompt;
    const config = {};
    if (jsonMode) config.responseMimeType = 'application/json';
    if (systemPrompt) config.systemInstruction = systemPrompt;
    config.abortSignal = controller.signal;

    const invoke = async (reqConfig) => ai.models.generateContent({
      model,
      contents,
      ...(Object.keys(reqConfig).length > 0 ? { config: reqConfig } : {}),
    });

    const raceWithTimeout = (promise) => {
      promise.catch(() => {}); // prevent unhandled rejection if timeout wins
      return Promise.race([promise, timeoutPromise]);
    };

    let response;
    try {
      response = await raceWithTimeout(invoke(config));
    } catch (cfgErr) {
      const msg = String(cfgErr?.message || '');
      const isTimeoutOrHttp =
        cfgErr?.name === 'AbortError' ||
        /timed out|abort|429|rate limit|quota|5\d\d|unauthorized|api key/i.test(msg);
      if (isTimeoutOrHttp || !jsonMode) {
        throw cfgErr;
      }
      // Retry once without responseMimeType only if model rejects JSON config
      const fallbackConfig = {};
      if (systemPrompt) fallbackConfig.systemInstruction = systemPrompt;
      fallbackConfig.abortSignal = controller.signal;
      response = await raceWithTimeout(invoke(fallbackConfig));
    }

    const rawText = response.text || (response.candidates && response.candidates[0]?.content?.parts[0]?.text) || '';
    const elapsed = Date.now() - t0;

    if (rawText && rawText.trim()) {
      console.log(`[AI Provider]: Gemini model "${model}" succeeded in ${elapsed}ms.`);
      return { success: true, text: rawText, elapsed };
    }
    return { success: false, elapsed, error: 'Empty response returned from Gemini' };
  } catch (err) {
    const elapsed = Date.now() - t0;
    const isTimeout = err.name === 'AbortError' || err.code === 20;
    if (isTimeout) {
      console.warn(`[AI Provider]: Gemini model "${model}" TIMED OUT after ${elapsed}ms (limit: ${effectiveTimeout}ms). Falling back...`);
      return { success: false, timedOut: true, elapsed, error: `Timed out after ${effectiveTimeout}ms` };
    }
    console.warn(`[AI Provider]: Gemini model "${model}" failed after ${elapsed}ms: ${err.message}`);
    return { success: false, elapsed, error: err.message };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Text Generation Fallback Runner following MODEL_CHAIN order:
 * 1. gemini-3.8-flash -> 2. gemini-3.6-flash -> 3. claude-fable-5 -> 4. claude-sonnet-5
 */
async function generateTextWithFallback({ prompt, systemPrompt, jsonMode = false, validate = null }) {
  const skipProviders = new Set();
  if (!hasValidGeminiKey()) {
    console.warn('[AI Provider]: GEMINI_API_KEY not configured. Skipping Gemini models.');
    skipProviders.add('gemini');
  }
  if (!hasValidClaudeKey()) {
    console.warn('[AI Provider]: ANTHROPIC_API_KEY not configured. Skipping Claude models.');
    skipProviders.add('claude');
  }

  for (const { provider, model } of MODEL_CHAIN) {
    if (skipProviders.has(provider)) continue;

    console.log(`[AI Provider]: Attempting ${provider} model "${model}" (timeout: ${MODEL_TIMEOUT_MS}ms)...`);
    const res = provider === 'gemini'
      ? await callGemini({ model, prompt, systemPrompt, jsonMode, timeoutMs: MODEL_TIMEOUT_MS })
      : await callClaude({ model, systemPrompt, prompt, timeoutMs: MODEL_TIMEOUT_MS });

    if (res.success && res.text) {
      if (!validate || validate(res.text)) {
        console.log(`[AI Provider]: Request answered by "${model}" (${provider}) in ${res.elapsed}ms.`);
        return {
          text: res.text,
          modelUsed: model,
          provider,
          elapsed: res.elapsed,
        };
      }
      console.warn(`[AI Provider]: Model "${model}" (${provider}) output failed validation. Falling back...`);
    }

    if (isRetryableAuthError(res.error)) {
      console.warn(`[AI Provider]: ${provider} authentication/credit error (${res.error}). Skipping remaining ${provider} models.`);
      skipProviders.add(provider);
    }
  }

  throw new Error('All AI models in the fallback chain failed to generate a response.');
}

/**
 * Multimodal Document Extraction Fallback Runner following MODEL_CHAIN order:
 * 1. gemini-3.8-flash -> 2. gemini-3.6-flash -> 3. claude-fable-5 -> 4. claude-sonnet-5
 */
async function generateMultimodalWithFallback({ files, inlineParts, promptText, validate = null }) {
  const hasGeminiKey = hasValidGeminiKey();
  const hasClaudeKey = hasValidClaudeKey();

  // Eagerly extract raw text from any uploaded PDF documents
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

  const skipProviders = new Set();
  if (!hasGeminiKey) {
    console.warn('[AI Provider]: GEMINI_API_KEY not configured. Skipping Gemini multimodal models.');
    skipProviders.add('gemini');
  }
  if (!hasClaudeKey || !claudeContentBlocks) {
    if (!hasClaudeKey) {
      console.warn('[AI Provider]: ANTHROPIC_API_KEY not configured. Skipping Claude multimodal models.');
    }
    skipProviders.add('claude');
  }

  for (const { provider, model } of MODEL_CHAIN) {
    if (skipProviders.has(provider)) continue;

    console.log(`[AI Provider]: Attempting ${provider} multimodal extraction with "${model}" (timeout: ${MODEL_TIMEOUT_MS}ms)...`);
    const res = provider === 'gemini'
      ? await callGemini({
          model,
          prompt: promptText,
          inlineParts,
          jsonMode: true,
          timeoutMs: MODEL_TIMEOUT_MS,
        })
      : await callClaude({
          model,
          prompt: promptText,
          contentBlocks: claudeContentBlocks,
          maxTokens: 4096,
          timeoutMs: MODEL_TIMEOUT_MS,
        });

    if (res.success && res.text) {
      if (!validate || validate(res.text)) {
        console.log(`[AI Provider]: Multimodal request answered by "${model}" (${provider}) in ${res.elapsed}ms.`);
        return {
          text: res.text,
          modelUsed: model,
          provider,
        };
      }
      console.warn(`[AI Provider]: Model "${model}" (${provider}) returned text but failed validation. Preview: ${res.text.slice(0, 200)}`);
    }

    if (isRetryableAuthError(res.error)) {
      console.warn(`[AI Provider]: ${provider} authentication/credit error (${res.error}). Skipping remaining ${provider} models.`);
      skipProviders.add(provider);
    }
  }

  // 3. Fallback: Direct Text Prompt using Raw Extracted PDF Text
  // If multimodal vision API calls failed or timed out, but text was extracted from the PDF,
  // pass the raw text directly to the text-generation ladder (avoids base64 image/vision errors).
  if (extractedPdfText && extractedPdfText.trim().length > 20) {
    console.log(`[AI Provider]: Multimodal vision calls exhausted. Falling back to direct TEXT prompt with ${extractedPdfText.length} characters of extracted PDF text...`);
    const textExtractionPrompt = `${promptText}\n\n=== VERBATIM DOCUMENT TEXT TRANSCRIPTION ===\n${extractedPdfText}`;

    if (hasClaudeKey || hasGeminiKey) {
      try {
        const textAiRes = await generateTextWithFallback({
          prompt: textExtractionPrompt,
          jsonMode: true,
          validate,
        });
        if (textAiRes && textAiRes.text) {
          console.log(`[AI Provider]: Successfully extracted questions via text model "${textAiRes.modelUsed}".`);
          return {
            text: textAiRes.text,
            modelUsed: `${textAiRes.modelUsed} (text-mode)`,
            provider: textAiRes.provider,
          };
        }
      } catch (textAiErr) {
        console.warn('[AI Provider]: Text AI fallback encountered error:', textAiErr.message);
      }
    }

    // 4. Fallback: Offline Local Rule-Based Question Parser
    // When external AI APIs are totally offline, unconfigured, or rate-limited, parse questions locally!
    console.log('[AI Provider]: Running local offline question parser on extracted PDF text...');
    const localResult = parseQuestionsFromRawText(extractedPdfText);
    if (Array.isArray(localResult.questions) && localResult.questions.length > 0) {
      console.log(`[AI Provider]: Successfully extracted ${localResult.questions.length} questions offline from PDF.`);
      return {
        text: JSON.stringify(localResult),
        modelUsed: 'local-offline-parser',
        provider: 'local',
      };
    }
  }

  // 5. Final error reporting with actionable diagnostics
  const claudeStatus = hasClaudeKey ? 'configured' : 'missing';
  const geminiStatus = hasGeminiKey ? 'configured' : 'missing';
  throw new Error(
    `Document extraction failed across all Claude and Gemini multimodal models. ` +
    `(Claude API key: ${claudeStatus}, Gemini API key: ${geminiStatus}). ` +
    `Please ensure a valid GEMINI_API_KEY or ANTHROPIC_API_KEY is active in your environment, ` +
    `or upload a document with clear, readable text.`
  );
}

/**
 * Unified MCQ Option Generator using MODEL_CHAIN fallback routing.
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

  const { text, modelUsed, provider, elapsed } = await generateTextWithFallback({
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
  generateTextWithFallback,
  generateMultimodalWithFallback,
  generateMcqOptionsUnified,
  cleanJsonCodeblock,
  cleanOptionPrefix,
  isGenericPlaceholderOption,
  CLAUDE_MODELS,
  GEMINI_MODELS,
  MODEL_CHAIN,
  MODEL_TIMEOUT_MS,
  CLAUDE_TIMEOUT_MS,
};

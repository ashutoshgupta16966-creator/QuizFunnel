const express = require('express');
const router = express.Router();
const multer = require('multer');
const Room = require('../models/Room');
const Student = require('../models/Student');
const Question = require('../models/Question');
const db2 = require('../db2');
const {
  verifyCaptcha,
  checkLockout,
  recordFailedAttempt,
  resetLockout,
  checkOtpRateLimit,
  recordOtpRequest,
  getLockoutKey,
  issueFlowToken,
  verifyAndConsumeFlowToken,
  revokeFlowToken,
} = require('../utils/security');
const LEVELS = require('../config/levels');
const { calculateQuizStructure, getGenericCutoff } = LEVELS;
const { parseQuizDocumentWithGemini, sanitizeMcqOptions, cleanOptionPrefix } = require('../controllers/aiVisionController');
const { generateMcqOptionsUnified } = require('../services/aiProvider');
const { cleanBranchValue } = require('../utils/dataSanitizer');

// Short-lived idempotency cache for clone requests to prevent duplicate rooms on double tap
const cloneIdempotencyMap = new Map();
const CLONE_IDEMPOTENCY_TTL_MS = 60 * 1000;

function pruneCloneIdempotencyMap() {
  const now = Date.now();
  for (const [k, v] of cloneIdempotencyMap.entries()) {
    if (v.expiresAt <= now) cloneIdempotencyMap.delete(k);
  }
}

async function generateUniqueRoomCodeForHost(cleanPhone, excludeCode = '') {
  const prefixes = ['ROOM', 'QUIZ', 'CODE', 'LIVE', 'FUN'];
  const excluded = String(excludeCode || '').trim().toUpperCase();
  for (let attempt = 0; attempt < 40; attempt++) {
    const prefix = prefixes[Math.floor(Math.random() * prefixes.length)];
    const suffix = attempt < 20
      ? String(Math.floor(10 + Math.random() * 90))
      : String(Math.floor(100 + Math.random() * 900));
    const candidate = `${prefix}${suffix}`;
    if (candidate === excluded) continue;
    const exists = await Room.exists({
      roomCode: candidate,
      adminPhone: cleanPhone,
      status: 'active',
    });
    if (!exists) return candidate;
  }
  return `CLN${Date.now().toString(36).toUpperCase().slice(-5)}`;
}

function validateCloneableQuestions(rawQuestions) {
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
    return {
      ok: false,
      error: 'This room has no finalized questions to clone. Only rooms with a valid, complete question set can be cloned.',
    };
  }

  const validSections = ['GK', 'Technical', 'Reasoning', 'Aptitude', 'Mixed'];
  const validDifficulties = ['easy', 'medium', 'hard'];
  const validated = [];

  for (let i = 0; i < rawQuestions.length; i++) {
    const q = rawQuestions[i] || {};
    const qText = String(q.questionText || '').trim();
    if (!qText) {
      return { ok: false, error: `Question #${i + 1} is missing question text. Cannot clone an unfinished question set.` };
    }

    const qType = q.questionType === 'direct' ? 'direct' : 'mcq';
    const rawLevel = parseInt(q.level, 10);
    const level = !isNaN(rawLevel) && rawLevel >= 1 ? rawLevel : 1;
    const section = validSections.includes(q.section) ? q.section : 'Technical';
    const difficulty = validDifficulties.includes(q.difficulty) ? q.difficulty : 'medium';
    const explanation = String(q.explanation || '').trim();

    if (qType === 'direct') {
      const directAnswer = String(q.directAnswer || '').trim();
      if (!directAnswer) {
        return { ok: false, error: `Question #${i + 1} (Direct Answer) is missing its correct answer. Cannot clone an unfinished question set.` };
      }
      validated.push({
        questionText: qText,
        questionType: 'direct',
        options: [],
        correctAnswerIndex: -1,
        directAnswer,
        level,
        section,
        difficulty,
        explanation,
      });
    } else {
      const options = Array.isArray(q.options) ? q.options.map((o) => String(o ?? '').trim()) : [];
      if (options.length !== 4 || options.some((o) => !o)) {
        return { ok: false, error: `Question #${i + 1} (MCQ) must have 4 non-empty options. Cannot clone an unfinished question set.` };
      }
      const cIdx = parseInt(q.correctAnswerIndex, 10);
      if (isNaN(cIdx) || cIdx < 0 || cIdx > 3) {
        return { ok: false, error: `Question #${i + 1} (MCQ) has an invalid correct answer index. Cannot clone an unfinished question set.` };
      }
      validated.push({
        questionText: qText,
        questionType: 'mcq',
        options,
        correctAnswerIndex: cIdx,
        directAnswer: String(q.directAnswer || options[cIdx] || '').trim(),
        level,
        section,
        difficulty,
        explanation,
      });
    }
  }

  return { ok: true, questions: validated };
}

function buildCloneStructure(room, questions) {
  const countsByLevel = new Map();
  for (const q of questions) {
    const lvl = q.level || 1;
    countsByLevel.set(lvl, (countsByLevel.get(lvl) || 0) + 1);
  }
  const levelNumbers = Array.from(countsByLevel.keys()).sort((a, b) => a - b);
  const totalLevels = levelNumbers.length > 0 ? Math.max(room.maxLevel || 0, ...levelNumbers) : (room.maxLevel || 1);
  const savedTimers = Array.isArray(room.levelTimers) ? room.levelTimers : [];
  const savedCutoffs = Array.isArray(room.levelCutoffs) ? room.levelCutoffs : [];

  const levels = levelNumbers.map((lvl) => {
    const qCount = countsByLevel.get(lvl) || 0;
    const savedT = savedTimers.find((t) => Number(t.level) === lvl);
    const savedC = savedCutoffs.find((c) => Number(c.level) === lvl);
    const timerSeconds = (savedT && typeof savedT.seconds === 'number' && savedT.seconds > 0)
      ? savedT.seconds
      : (LEVELS[lvl]?.timeSeconds || 600);
    const cutoff = (savedC && typeof savedC.cutoff === 'number' && savedC.cutoff >= 0)
      ? savedC.cutoff
      : getGenericCutoff(qCount, levelNumbers.length === 1 && qCount === 5);
    return {
      level: lvl,
      questions: qCount,
      timerSeconds,
      cutoff,
    };
  });

  return {
    totalQuestions: questions.length,
    totalLevels: levels.length || totalLevels,
    maxLevel: Math.max(...levelNumbers, room.maxLevel || 1),
    levels,
  };
}

async function resolveSourceRoomQuestions(sourceRoom) {
  const normalizedCode = sourceRoom.roomCode.trim().toUpperCase();
  if (Array.isArray(sourceRoom.questions) && sourceRoom.questions.length > 0) {
    return sourceRoom.questions;
  }
  return Question.find({ roomCode: normalizedCode }).sort({ _id: 1 }).lean();
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 15 * 1024 * 1024, // 15MB
    files: 10,
  },
});

function enrichParticipantsWithLevels(participants, roomCode) {
  return Room.enrichParticipantsWithLevels(participants, roomCode);
}

// In-memory store for Admin Demo OTPs: adminPhone -> { otp, expiresAt }
const adminOtpStore = new Map();

/**
 * POST /api/rooms/create
 * Admin creates a new live quiz room.
 * Room Code uniqueness is scoped to (adminPhone + roomCode) for ACTIVE rooms.
 * Different hosts can reuse the same Room Code.
 */
router.post('/create', async (req, res, next) => {
  try {
    const { adminName, adminPhone, roomCode, roomPassword, quizTitle } = req.body;

    if (!adminName?.trim() || !adminPhone?.trim() || !roomCode?.trim() || !roomPassword?.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Admin Name, Phone Number, Room Code, and Room Password are required.',
      });
    }

    const normalizedCode = roomCode.trim().toUpperCase();
    const cleanPhone = adminPhone.trim().replace(/\D/g, '').slice(-10);

    // Phone-scoped uniqueness: same host cannot have two ACTIVE rooms with same code
    const existing = await Room.findOne({ roomCode: normalizedCode, adminPhone: cleanPhone, status: 'active' });
    if (existing) {
      return res.status(400).json({
        success: false,
        error: `You already have an active room with code "${normalizedCode}". Close it first or choose a different code.`,
      });
    }

    // Parse per-level timer overrides: [{ level, seconds }, ...]
    let roomLevelTimers = [];
    if (Array.isArray(req.body.levelTimers)) {
      roomLevelTimers = req.body.levelTimers
        .filter((t) => t && typeof t.level === 'number' && typeof t.seconds === 'number')
        .map((t) => ({ level: Math.max(1, t.level), seconds: Math.max(0, t.seconds) }));
    }

    const targetMaxLevel = req.body.maxLevel
      ? Math.max(1, parseInt(req.body.maxLevel, 10))
      : (roomLevelTimers.length > 0 ? roomLevelTimers.length : 4);

    const roomCustomTime = roomLevelTimers[0]?.seconds || (req.body.customTimeSeconds ? Math.max(0, parseInt(req.body.customTimeSeconds, 10)) : 0);

    const room = await Room.create({
      roomCode: normalizedCode,
      quizTitle: quizTitle?.trim() || '',
      adminName: adminName.trim(),
      adminPhone: cleanPhone,
      roomPassword: roomPassword.trim(),
      maxCapacity: 60,
      status: 'active',
      progressionMode: req.body.progressionMode === 'open_attempt' ? 'open_attempt' : 'level_gated',
      maxLevel: targetMaxLevel,
      customTimeSeconds: roomCustomTime,
      levelTimers: roomLevelTimers,
      participants: [],
    });

    // Db2 dual-write: save room (fire-and-forget, non-blocking)
    try { db2.saveRoom(room); } catch (e) { console.warn('[Db2] saveRoom hook error:', e.message); }

    res.status(201).json({
      success: true,
      data: {
        roomCode: room.roomCode,
        quizTitle: room.quizTitle,
        adminName: room.adminName,
        maxCapacity: room.maxCapacity,
        progressionMode: room.progressionMode,
        maxLevel: room.maxLevel || 4,
        customTimeSeconds: room.customTimeSeconds,
        hostNavToken: cleanPhone ? issueFlowToken('my_rooms_host_nav', cleanPhone, 30 * 60 * 1000, true) : undefined,
        createdAt: room.createdAt,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Middleware wrapper for multer upload handling friendly errors
 */
function handleFileUpload(req, res, next) {
  upload.array('files', 10)(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({
          success: false,
          error: 'Total upload size exceeds 15 MB limit. Please upload fewer or smaller files.',
        });
      }
      if (err.code === 'LIMIT_FILE_COUNT') {
        return res.status(400).json({
          success: false,
          error: 'Maximum 10 files allowed per upload.',
        });
      }
      return res.status(400).json({ success: false, error: err.message });
    } else if (err) {
      return res.status(400).json({ success: false, error: err.message });
    }
    next();
  });
}

/**
 * POST /api/rooms/ai/parse
 * Uploads images/PDFs and parses them with Gemini Vision into structured questions, subject, and unit.
 */
router.post('/ai/parse', handleFileUpload, async (req, res, next) => {
  try {
    // ── CAPTCHA check ──
    const captchaResult = verifyCaptcha(req.body.captchaId, req.body.captchaAnswer);
    if (!captchaResult.ok) {
      return res.status(400).json({ success: false, captchaFailed: true, error: captchaResult.error });
    }

    const files = req.files;
    if (!files || files.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'No files uploaded. Please take a photo or select an image/PDF.',
      });
    }

    const result = await parseQuizDocumentWithGemini(files);
    const roomCode = (req.body?.roomCode || '').trim().toUpperCase();

    if (roomCode && Array.isArray(result.questions) && result.questions.length > 0) {
      try {
        await Question.deleteMany({ roomCode });
        const docs = result.questions.map((q) => {
          const isDirect = q.questionType === 'direct';
          const cleanOpts = Array.isArray(q.options)
            ? q.options.map((o) => cleanOptionPrefix(String(o || '')).trim()).filter(Boolean)
            : [];
          let cIdx = parseInt(q.correctAnswerIndex, 10);
          if (isNaN(cIdx) || cIdx < 0 || (cleanOpts.length > 0 && cIdx >= cleanOpts.length)) {
            cIdx = 0;
          }
          return {
            roomCode,
            questionType: isDirect ? 'direct' : 'mcq',
            level: q.level || 1,
            section: q.section || 'Technical',
            questionText: q.questionText,
            options: cleanOpts.slice(0, 4),
            correctAnswerIndex: isDirect ? -1 : cIdx,
            directAnswer: isDirect ? (q.directAnswer || '') : (cleanOpts[cIdx] || q.directAnswer || ''),
            difficulty: q.difficulty || 'medium',
            explanation: q.explanation || '',
          };
        });
        const inserted = await Question.insertMany(docs);
        result.questions = inserted;
      } catch (dbErr) {
        console.warn('[AI Parse]: Failed to auto-persist questions to DB for roomCode:', dbErr.message);
      }
    }

    res.json(result);
  } catch (err) {
    console.error('[AI Parse Error]:', err.message);
    res.status(400).json({
      success: false,
      error: err.message || 'Failed to parse document with AI.',
    });
  }
});

/**
 * POST /api/rooms/create-ai
 * Confirms reviewed AI-generated questions and creates an isolated live room.
 * Stores questions in Question collection tagged with roomCode.
 */
router.post('/create-ai', async (req, res, next) => {
  try {
    const { adminName, adminPhone, roomCode, roomPassword, quizTitle, subject, unit, questions } = req.body;

    if (!adminName?.trim() || !adminPhone?.trim() || !roomCode?.trim() || !roomPassword?.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Admin Name, Phone Number, Room Code, and Room Password are required.',
      });
    }

    if (!Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'At least one valid question is required to create an AI quiz room.',
      });
    }

    const normalizedCode = roomCode.trim().toUpperCase();
    const cleanPhone = adminPhone.trim().replace(/\D/g, '').slice(-10);

    // Phone-scoped uniqueness: same host cannot have two ACTIVE rooms with same code
    const existing = await Room.findOne({ roomCode: normalizedCode, adminPhone: cleanPhone, status: 'active' });
    if (existing) {
      return res.status(400).json({
        success: false,
        error: `You already have an active room with code "${normalizedCode}". Close it first or choose a different code.`,
      });
    }

    // Clean up any stale questions previously assigned to this room code
    await Question.deleteMany({ roomCode: normalizedCode });

    // Validate and sanitize questions to match QuestionSchema
    const questionDocs = [];
    for (const q of questions) {
      const qText = String(q.questionText || '').trim();
      if (!qText) continue;

      const isDirect = q.questionType === 'direct' ||
        ((!Array.isArray(q.options) || q.options.length === 0) && Boolean(q.directAnswer || q.correctAnswer));

      let lvl = parseInt(q.level, 10);
      if (isNaN(lvl) || lvl < 1) lvl = 1;

      const sec = ['GK', 'Technical', 'Reasoning', 'Aptitude', 'Mixed'].includes(q.section)
        ? q.section
        : 'Technical';

      const diff = ['easy', 'medium', 'hard'].includes(q.difficulty)
        ? q.difficulty
        : 'medium';

      const exp = String(q.explanation || '').trim();

      if (isDirect) {
        const directAns = String(q.directAnswer || q.correctAnswer || '').trim();
        if (!directAns) continue;

        questionDocs.push({
          roomCode: normalizedCode,
          questionType: 'direct',
          level: lvl,
          section: sec,
          questionText: qText,
          options: [],
          correctAnswerIndex: -1,
          directAnswer: directAns,
          difficulty: diff,
          explanation: exp,
        });
      } else {
        // FIX 2 (CRITICAL): The Admin's finalized review is the ABSOLUTE SOURCE OF TRUTH.
        // Clean options, validate correctAnswerIndex, and safeguard that the correct index
        // strictly maps to the admin-confirmed correct option content without drift.
        let cleanOpts = Array.isArray(q.options)
          ? q.options.map((o) => cleanOptionPrefix(String(o || '')).trim()).filter(Boolean)
          : [];

        // If for any reason options are missing (< 4), only then synthesize missing slots
        if (cleanOpts.length < 4) {
          const sanitized = sanitizeMcqOptions(qText, cleanOpts, q.directAnswer || '', q.correctAnswerIndex, sec);
          cleanOpts = sanitized.options;
        }

        let cIdx = parseInt(q.correctAnswerIndex, 10);
        if (isNaN(cIdx) || cIdx < 0 || cIdx >= cleanOpts.length) {
          cIdx = 0;
        }

        const directAns = cleanOpts[cIdx] || '';

        // Safeguard logging before database insertion
        console.log(
          `[Admin Finalized Q#${questionDocs.length + 1}] Lvl ${lvl} | "${qText.slice(0, 45)}..." -> ` +
          `Correct: Option [${['A', 'B', 'C', 'D'][cIdx] || cIdx}] "${directAns}" (Index: ${cIdx})`
        );

        questionDocs.push({
          roomCode: normalizedCode,
          questionType: 'mcq',
          level: lvl,
          section: sec,
          questionText: qText,
          options: cleanOpts.slice(0, 4),
          correctAnswerIndex: cIdx,
          directAnswer: directAns,
          difficulty: diff,
          explanation: exp,
        });
      }
    }

    if (questionDocs.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'No valid questions found. MCQ questions require 4 options, while Direct questions require a correct answer.',
      });
    }

    // Insert questions strictly isolated to this room
    const inserted = await Question.insertMany(questionDocs);
    // Dynamic level count based on rule-based quiz structure and actual questions
    const structure = calculateQuizStructure(questionDocs.length);
    const maxQuestionLevel = questionDocs.length > 0 ? Math.max(...questionDocs.map((q) => q.level || 1), 1) : 1;
    const explicitMaxLevel = req.body.maxLevel ? Math.max(1, parseInt(req.body.maxLevel, 10)) : null;
    const calculatedMaxLevel = explicitMaxLevel || structure.totalLevels || maxQuestionLevel;

    // Parse per-level timer overrides: [{ level, seconds }, ...]
    let roomLevelTimers = [];
    if (Array.isArray(req.body.levelTimers)) {
      roomLevelTimers = req.body.levelTimers
        .filter((t) => t && typeof t.level === 'number' && typeof t.seconds === 'number' && t.level <= calculatedMaxLevel)
        .map((t) => ({ level: Math.min(calculatedMaxLevel, Math.max(1, t.level)), seconds: Math.max(0, t.seconds) }));
    }

    const roomCustomTime = roomLevelTimers[0]?.seconds || parseInt(req.body.customTimeSeconds, 10) || 0;

    const room = await Room.create({
      roomCode: normalizedCode,
      quizTitle: quizTitle?.trim() || (subject ? `${subject} Quiz` : 'AI Generated Quiz'),
      adminName: adminName.trim(),
      adminPhone: cleanPhone,
      roomPassword: roomPassword.trim(),
      maxCapacity: 60,
      status: 'active',
      isAiGenerated: true,
      subject: subject?.trim() || '',
      unit: unit?.trim() || '',
      progressionMode: req.body.progressionMode === 'open_attempt' ? 'open_attempt' : 'level_gated',
      maxLevel: calculatedMaxLevel,
      customTimeSeconds: roomCustomTime,
      levelTimers: roomLevelTimers,
      questions: inserted,
      participants: [],
    });

    // Db2 dual-write: save AI room (fire-and-forget, non-blocking)
    try { db2.saveRoom(room); } catch (e) { console.warn('[Db2] saveRoom hook error:', e.message); }

    res.status(201).json({
      success: true,
      data: {
        roomCode: room.roomCode,
        quizTitle: room.quizTitle,
        subject: room.subject,
        unit: room.unit,
        adminName: room.adminName,
        maxCapacity: room.maxCapacity,
        isAiGenerated: room.isAiGenerated,
        progressionMode: room.progressionMode,
        maxLevel: room.maxLevel || calculatedMaxLevel,
        customTimeSeconds: room.customTimeSeconds,
        questionCount: inserted.length,
        hostNavToken: cleanPhone ? issueFlowToken('my_rooms_host_nav', cleanPhone, 30 * 60 * 1000, true) : undefined,
        createdAt: room.createdAt,
      },
    });
  } catch (err) {
    console.error('[create-ai] Internal error:', err.message, err.stack);
    return res.status(500).json({
      success: false,
      error: err.message || 'Failed to create AI quiz room. Please try again.',
    });
  }
});


/**
 * POST /api/rooms/verify
 * Checks whether room exists, password matches, and capacity is available.
 */
router.post('/verify', async (req, res, next) => {
  try {
    const { roomCode, roomPassword } = req.body;

    if (!roomCode?.trim() || !roomPassword?.trim()) {
      return res.status(400).json({ success: false, error: 'Room Code and Password are required.' });
    }

    const normalizedCode = roomCode.trim().toUpperCase();
    const room = await Room.findOne({ roomCode: normalizedCode });

    if (!room || room.status !== 'active') {
      return res.status(404).json({ success: false, error: 'Room not found or is no longer active.' });
    }

    const idKey = req.body.mobile ? String(req.body.mobile).replace(/\D/g, '').slice(-10) : normalizedCode;
    const verifyLockoutKey = getLockoutKey(idKey, req);
    const verifyLockoutStatus = checkLockout(verifyLockoutKey);
    if (verifyLockoutStatus.locked) {
      return res.status(429).json({
        success: false,
        locked: true,
        remainingSeconds: verifyLockoutStatus.retryAfter,
        retryAfter: verifyLockoutStatus.retryAfter,
        message: `Too many failed attempts. Please wait ${verifyLockoutStatus.retryAfter} seconds.`,
        error: `Too many attempts. Try again in ${verifyLockoutStatus.retryAfter}s`,
      });
    }

    if (room.roomPassword !== roomPassword.trim()) {
      const failResult = recordFailedAttempt(verifyLockoutKey, 'ROOM_PASSWORD_FAIL', idKey, req.ip);
      if (failResult.locked) {
        return res.status(429).json({
        success: false,
        locked: true,
        remainingSeconds: failResult.retryAfter,
        retryAfter: failResult.retryAfter,
        message: `Too many failed attempts. Please wait ${failResult.retryAfter} seconds.`,
        error: `Too many attempts. Try again in ${failResult.retryAfter}s`,
      });
      }
      return res.status(401).json({ success: false, error: 'Incorrect Room Password.' });
    }
    resetLockout(verifyLockoutKey);

    const currentCount = (room.participants || []).length;
    const isFull = currentCount >= (room.maxCapacity || 60);

    res.json({
      success: true,
      data: {
        roomCode: room.roomCode,
        adminName: room.adminName,
        currentCount,
        maxCapacity: room.maxCapacity || 60,
        isFull,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/rooms/join
 * Student joins room session: validates credentials, checks capacity (max 60),
 * registers student, and broadcasts to admin dashboard.
 */
router.post('/join', async (req, res, next) => {
  try {
    const { roomCode, roomPassword, name, mobile, branch, password, captchaId, captchaAnswer, reattemptToken } = req.body;

    if (!roomCode?.trim() || !roomPassword?.trim()) {
      return res.status(400).json({ success: false, error: 'Room Code and Room Password are required.' });
    }

    if (!name?.trim() || !mobile?.trim() || !branch?.trim() || !password?.trim()) {
      return res.status(400).json({ success: false, error: 'Name, Mobile, Branch, and Password are required.' });
    }

    const cleanMobile = String(mobile || '').trim().replace(/\D/g, '').slice(-10);
    if (!/^\d{10}$/.test(cleanMobile)) {
      return res.status(400).json({ success: false, error: 'Mobile number must be exactly 10 digits.' });
    }

    const cleanedBranch = cleanBranchValue(branch);
    if (!cleanedBranch) {
      return res.status(400).json({ success: false, error: 'Please select or enter a valid branch.' });
    }

    const lockoutKey = getLockoutKey(cleanMobile, req);
    const lockoutStatus = checkLockout(lockoutKey);
    if (lockoutStatus.locked) {
      return res.status(429).json({
        success: false,
        locked: true,
        remainingSeconds: lockoutStatus.retryAfter,
        retryAfter: lockoutStatus.retryAfter,
        message: `Too many failed attempts. Please wait ${lockoutStatus.retryAfter} seconds.`,
        error: `Too many attempts. Try again in ${lockoutStatus.retryAfter}s`,
      });
    }

    const normalizedCode = roomCode.trim().toUpperCase();
    const isValidReattemptToken = Boolean(
      reattemptToken &&
      verifyAndConsumeFlowToken(reattemptToken, 'room_reattempt_start', `${normalizedCode}:${cleanMobile}`)
    );

    if (!isValidReattemptToken) {
      const captchaLockKey = getLockoutKey('captcha:room_join:' + cleanMobile, req);
      const captchaLock = checkLockout(captchaLockKey);
      if (captchaLock.locked) {
        return res.status(429).json({
          success: false,
          locked: true,
          remainingSeconds: captchaLock.retryAfter,
          retryAfter: captchaLock.retryAfter,
          captchaFailed: true,
          message: `Too many failed attempts. Please wait ${captchaLock.retryAfter} seconds.`,
          error: `Too many failed attempts. Please wait ${captchaLock.retryAfter} seconds.`,
        });
      }
      const captchaResult = verifyCaptcha(captchaId, captchaAnswer);
      if (!captchaResult.ok) {
        const fail = recordFailedAttempt(captchaLockKey, 'ROOM_JOIN_CAPTCHA_FAIL', cleanMobile, req.ip);
        if (fail.locked) {
          return res.status(429).json({
            success: false,
            locked: true,
            remainingSeconds: fail.retryAfter,
            retryAfter: fail.retryAfter,
            captchaFailed: true,
            message: `Too many failed attempts. Please wait ${fail.retryAfter} seconds.`,
            error: `Too many failed attempts. Please wait ${fail.retryAfter} seconds.`,
          });
        }
        return res.status(400).json({
          success: false,
          captchaFailed: true,
          error: captchaResult.error,
          attemptsRemaining: fail.attemptsRemaining,
        });
      }
      resetLockout(captchaLockKey);
    }

    const room = await Room.findOne({ roomCode: normalizedCode });

    if (!room || room.status !== 'active') {
      return res.status(404).json({ success: false, error: 'Room not found or has been closed by the host.' });
    }

    // Room password verifies entry access credentials
    if (room.roomPassword !== roomPassword.trim()) {
      const failResult = recordFailedAttempt(lockoutKey, 'ROOM_PASSWORD_FAIL', cleanMobile, req.ip);
      if (failResult.locked) {
        return res.status(429).json({
        success: false,
        locked: true,
        remainingSeconds: failResult.retryAfter,
        retryAfter: failResult.retryAfter,
        message: `Too many failed attempts. Please wait ${failResult.retryAfter} seconds.`,
        error: `Too many attempts. Try again in ${failResult.retryAfter}s`,
      });
      }
      return res.status(401).json({ success: false, error: 'Incorrect Room Password.' });
    }
    resetLockout(lockoutKey);

    // ── Entry Lock Check (Server-Side) ────────────────────────────────────
    // Existing students (same roomCode + mobile) can ALWAYS rejoin even when entry is closed,
    // provided their personal PIN matches. Only brand-new phone numbers are blocked.
    const existingParticipant = (room.participants || []).find(
      (p) => String(p.mobile || '').replace(/\D/g, '').slice(-10) === cleanMobile
    );

    if (room.entryOpen === false) {
      if (!existingParticipant) {
        return res.status(403).json({
          success: false,
          entryClosed: true,
          error: 'Entry is closed by the host.',
        });
      }
      const existingStudentRecord = await Student.findOne({ mobile: cleanMobile }).select('password').lean();
      if (existingStudentRecord?.password && existingStudentRecord.password !== password.trim()) {
        const pinFail = recordFailedAttempt(lockoutKey, 'ROOM_PIN_FAIL', cleanMobile, req.ip);
        if (pinFail.locked) {
          return res.status(429).json({
        success: false,
        locked: true,
        remainingSeconds: pinFail.retryAfter,
        retryAfter: pinFail.retryAfter,
        message: `Too many failed attempts. Please wait ${pinFail.retryAfter} seconds.`,
        error: `Too many attempts. Try again in ${pinFail.retryAfter}s`,
      });
        }
        return res.status(401).json({
          success: false,
          error: 'Incorrect personal Password / PIN.',
        });
      }
    }

    // ── Capacity Validation: Max 60 students ─────────────────────────────
    if (!existingParticipant && (room.participants || []).length >= (room.maxCapacity || 60)) {
      return res.status(403).json({
        success: false,
        error: 'Room Full (Max 60 students allowed)',
      });
    }

    // ── STRICT HOST-APPROVED RE-ATTEMPT GUARD ──────────────────────────
    // Only genuine duplicate attempt scenarios (student already completed, failed, or was disqualified)
    // require host approval. Re-entering while in-progress or after a room password change is allowed.
    const isCompletedOrFailed = Boolean(
      existingParticipant && (
        existingParticipant.status === 'completed' ||
        existingParticipant.status === 'eliminated' ||
        existingParticipant.isDisqualified
      )
    );

    if (isCompletedOrFailed) {
      // Check if an approval has been granted by host
      const approvedReq = (room.reattemptRequests || []).find(
        (r) => String(r.mobile || '').replace(/\D/g, '').slice(-10) === cleanMobile && r.status === 'approved'
      );

      if (!approvedReq) {
        // Enforce pending queue
        const existingReq = (room.reattemptRequests || []).find(
          (r) => String(r.mobile || '').replace(/\D/g, '').slice(-10) === cleanMobile && r.status === 'pending'
        );

        if (!existingReq) {
          const newRequest = {
            mobile: cleanMobile,
            name: name.trim(),
            branch: cleanedBranch,
            status: 'pending',
            requestedAt: new Date(),
            previousStatus: existingParticipant.status,
            previousScore: existingParticipant.score || 0,
          };
          await Room.updateOne(
            { roomCode: normalizedCode },
            { $push: { reattemptRequests: newRequest } }
          );

          // Broadcast live alert to admin if active on Live Dashboard
          const io = req.app.get('io');
          if (io) {
            io.to(`room:${normalizedCode}`).emit('admin:reattempt-request', newRequest);
          }
        }

        return res.json({
          success: true,
          status: 'PENDING_HOST_APPROVAL',
          pendingApproval: true,
          reattemptToken: issueFlowToken('room_reattempt_start', `${normalizedCode}:${cleanMobile}`, 15 * 60 * 1000, true),
          roomCode: room.roomCode,
          mobile: cleanMobile,
          name: name.trim(),
          message: 'Waiting for Host Approval... Please ask your Admin to approve your request.',
        });
      }

      // If approved, mark request as consumed
      await Room.updateOne(
        { roomCode: normalizedCode, 'reattemptRequests.mobile': cleanMobile },
        { $set: { 'reattemptRequests.$.status': 'consumed' } }
      );
      if (reattemptToken) {
        revokeFlowToken(reattemptToken);
      }
    }

    // Define isReattemptStudent before any student record updates to avoid temporal dead zone
    const isReattemptStudent = Boolean(existingParticipant && (isCompletedOrFailed || existingParticipant.isReattempt));

    // Register / update student in main Student collection
    let student = await Student.findOne({ mobile: cleanMobile });
    if (!student) {
      student = await Student.create({
        name: name.trim(),
        mobile: cleanMobile,
        branch: cleanedBranch,
        password: password.trim(),
        status: 'in-progress',
        currentLevel: 1,
        levels: [],
      });
    } else {
      // If student already exists, update their record and active round state
      student.name = name.trim();
      student.branch = cleanedBranch;
      if (password && password.trim().length >= 4) {
        student.password = password.trim();
      }
      if (!isReattemptStudent && existingParticipant) {
        // Active student rejoining: preserve level, status and level records
        student.status = existingParticipant.status || 'in-progress';
        student.currentLevel = existingParticipant.level || student.currentLevel || 1;
        student.levels = existingParticipant.levels || student.levels || [];
      } else {
        student.status = 'in-progress';
        student.currentLevel = 1;
        student.levels = [];
        student.quizSession = null;
        // Reset cumulative totals so the next attempt starts from zero
        student.totalScore = 0;
        student.totalTimeTaken = 0;
      }
      await student.save();
    }

    // Add or update participant entry in room with strict deduplication
    const prevAttemptData = existingParticipant?.previousAttempt || (existingParticipant ? {
      attemptNumber: 1,
      score: existingParticipant.score || 0,
      timeTaken: existingParticipant.timeTaken || 0,
      level: existingParticipant.level || 1,
      status: existingParticipant.status || 'eliminated',
      isDisqualified: Boolean(existingParticipant.isDisqualified),
      levels: existingParticipant.levels || [],
      joinedAt: existingParticipant.joinedAt,
    } : null);

    const existingAttempts = Array.isArray(existingParticipant?.attempts) && existingParticipant.attempts.length > 0
      ? existingParticipant.attempts
      : (prevAttemptData ? [prevAttemptData] : []);

    const participantDoc = {
      mobile: cleanMobile,
      name: name.trim() || existingParticipant?.name || 'Student',
      branch: cleanedBranch || existingParticipant?.branch || 'CSE',
      level: (!isReattemptStudent && existingParticipant) ? (existingParticipant.level || 1) : 1,
      score: (!isReattemptStudent && existingParticipant) ? (existingParticipant.score || 0) : 0,
      timeTaken: (!isReattemptStudent && existingParticipant) ? (existingParticipant.timeTaken || 0) : 0,
      status: (!isReattemptStudent && existingParticipant) ? (existingParticipant.status || 'in-progress') : 'in-progress',
      isDisqualified: false,
      isReattempt: isReattemptStudent,
      previousAttempt: prevAttemptData,
      attempts: existingAttempts,
      levels: (!isReattemptStudent && existingParticipant) ? (existingParticipant.levels || []) : [],
      joinedAt: existingParticipant?.joinedAt || new Date(),
      lastActive: new Date(),
    };

    // Filter out any duplicate entries for this phone number to guarantee exactly ONE record per unique student
    const otherParticipants = (room.participants || []).filter(
      (p) => String(p.mobile || '').replace(/\D/g, '').slice(-10) !== cleanMobile
    );

    await Room.updateOne(
      { roomCode: normalizedCode },
      { $set: { participants: [...otherParticipants, participantDoc] } }
    );

    // Broadcast live event to admin dashboard
    const io = req.app.get('io');
    if (io) {
      io.to(`room:${normalizedCode}`).emit('student:joined', participantDoc);
    }

    // Db2 dual-write: save participant (fire-and-forget, non-blocking)
    try { db2.saveParticipant(normalizedCode, participantDoc); } catch (e) { console.warn('[Db2] saveParticipant hook error:', e.message); }

    res.json({
      success: true,
      data: {
        student: {
          name: student.name,
          mobile: student.mobile,
          branch: student.branch,
          status: student.status,
          currentLevel: student.currentLevel,
        },
        room: {
          roomCode: room.roomCode,
          quizTitle: room.quizTitle || '',
          adminName: room.adminName,
          maxCapacity: room.maxCapacity,
          isAiGenerated: Boolean(room.isAiGenerated),
          subject: room.subject || '',
          unit: room.unit || '',
          progressionMode: room.progressionMode || 'level_gated',
        },
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/rooms/admin/rejoin
 * Allows an admin to re-connect to a room they created by verifying
 * adminPhone + roomCode + roomPassword.
 * Works regardless of room.status (active OR closed) so admins can view final stats.
 */
router.post('/admin/rejoin', async (req, res, next) => {
  try {
    const { adminPhone, roomCode, roomPassword } = req.body;

    if (!adminPhone || !roomCode || !roomPassword) {
      return res
        .status(400)
        .json({ success: false, error: 'adminPhone, roomCode, and roomPassword are all required.' });
    }

    const normalizedCode = roomCode.trim().toUpperCase();
    const cleanPhone = adminPhone.toString().replace(/\D/g, '').slice(-10);

    const room = await Room.findOne({ roomCode: normalizedCode })
      .select('-questions')
      .sort({ createdAt: -1 })
      .maxTimeMS(6000)
      .lean();

    if (!room) {
      return res.status(404).json({ success: false, error: 'No room found with that Room Code.' });
    }

    // Verify admin phone
    const storedPhone = room.adminPhone?.toString().replace(/\D/g, '').slice(-10) || '';
    if (storedPhone && storedPhone !== cleanPhone) {
      return res.status(401).json({ success: false, error: 'Admin Phone Number does not match.' });
    }

    const rejoinLockoutKey = getLockoutKey(cleanPhone, req);
    const rejoinLockoutStatus = checkLockout(rejoinLockoutKey);
    if (rejoinLockoutStatus.locked) {
      return res.status(429).json({
        success: false,
        locked: true,
        remainingSeconds: rejoinLockoutStatus.retryAfter,
        retryAfter: rejoinLockoutStatus.retryAfter,
        message: `Too many failed attempts. Please wait ${rejoinLockoutStatus.retryAfter} seconds.`,
        error: `Too many attempts. Try again in ${rejoinLockoutStatus.retryAfter}s`,
      });
    }

    // Verify room password
    if (room.roomPassword !== roomPassword.trim()) {
      const failResult = recordFailedAttempt(rejoinLockoutKey, 'ROOM_PASSWORD_FAIL', cleanPhone, req.ip);
      if (failResult.locked) {
        return res.status(429).json({
        success: false,
        locked: true,
        remainingSeconds: failResult.retryAfter,
        retryAfter: failResult.retryAfter,
        message: `Too many failed attempts. Please wait ${failResult.retryAfter} seconds.`,
        error: `Too many attempts. Try again in ${failResult.retryAfter}s`,
      });
      }
      return res.status(401).json({ success: false, error: 'Incorrect Room Password.' });
    }
    resetLockout(rejoinLockoutKey);

    const enrichedParticipants = await enrichParticipantsWithLevels(room.participants || [], normalizedCode);

    res.json({
      success: true,
      data: {
        roomCode: room.roomCode,
        adminName: room.adminName,
        adminPhone: room.adminPhone,
        maxCapacity: room.maxCapacity,
        status: room.status,
        participants: enrichedParticipants,
        participantCount: enrichedParticipants.length,
        roomPassword: room.roomPassword,
        hostNavToken: cleanPhone ? issueFlowToken('my_rooms_host_nav', cleanPhone, 30 * 60 * 1000, true) : undefined,
        createdAt: room.createdAt,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/rooms/admin/my-rooms
 * Returns all rooms (active and closed) created by a specific admin phone number.
 * Requires Admin Phone Number + PIN for host verification.
 * Used for the "My Live Rooms" history hub in the admin role modal.
 */
const handleMyRoomsAccess = async (req, res, next) => {
  try {
    const { adminPhone, adminPIN, captchaId, captchaAnswer, otpToken, hostNavToken } = { ...req.query, ...req.body };

    const cleanPhone = adminPhone ? adminPhone.trim().replace(/\D/g, '').slice(-10) : '';
    const myRoomsLockoutKey = getLockoutKey(cleanPhone, req);

    const lockoutStatus = checkLockout(myRoomsLockoutKey);
    if (lockoutStatus.locked) {
      return res.status(429).json({
        success: false,
        locked: true,
        remainingSeconds: lockoutStatus.retryAfter,
        retryAfter: lockoutStatus.retryAfter,
        message: `Too many failed attempts. Please wait ${lockoutStatus.retryAfter} seconds.`,
        error: `Too many attempts. Try again in ${lockoutStatus.retryAfter}s`,
      });
    }

    const hasValidContinuation = Boolean(
      (otpToken && verifyAndConsumeFlowToken(otpToken, 'my_rooms_after_otp', cleanPhone)) ||
      (hostNavToken && verifyAndConsumeFlowToken(hostNavToken, 'my_rooms_host_nav', cleanPhone))
    );

    if (!hasValidContinuation) {
      const captchaLockKey = getLockoutKey('captcha:my_rooms:' + cleanPhone, req);
      const captchaLock = checkLockout(captchaLockKey);
      if (captchaLock.locked) {
        return res.status(429).json({
          success: false,
          locked: true,
          remainingSeconds: captchaLock.retryAfter,
          retryAfter: captchaLock.retryAfter,
          captchaFailed: true,
          message: `Too many failed attempts. Please wait ${captchaLock.retryAfter} seconds.`,
          error: `Too many failed attempts. Please wait ${captchaLock.retryAfter} seconds.`,
        });
      }
      const captchaResult = verifyCaptcha(captchaId, captchaAnswer);
      if (!captchaResult.ok) {
        const fail = recordFailedAttempt(captchaLockKey, 'MY_ROOMS_CAPTCHA_FAIL', cleanPhone, req.ip);
        if (fail.locked) {
          return res.status(429).json({
            success: false,
            locked: true,
            remainingSeconds: fail.retryAfter,
            retryAfter: fail.retryAfter,
            captchaFailed: true,
            message: `Too many failed attempts. Please wait ${fail.retryAfter} seconds.`,
            error: `Too many failed attempts. Please wait ${fail.retryAfter} seconds.`,
          });
        }
        return res.status(400).json({
          success: false,
          captchaFailed: true,
          error: captchaResult.error,
          attemptsRemaining: fail.attemptsRemaining,
        });
      }
      resetLockout(captchaLockKey);
    }

    if (!adminPhone?.trim()) {
      return res.status(400).json({ success: false, error: 'Phone number is required.' });
    }

    if (!/^\d{10}$/.test(cleanPhone)) {
      return res.status(400).json({ success: false, error: 'Please enter a valid 10-digit phone number.' });
    }


    const rooms = await Room.find({
      $or: [
        { adminPhone: cleanPhone },
        { adminPhone: { $regex: cleanPhone + '$' } },
        { adminPhone: adminPhone.trim() },
      ],
    })
      .sort({ createdAt: -1 })
      .select('roomCode quizTitle adminName adminPhone roomPassword status entryOpen quizStarted progressionMode isAiGenerated subject unit maxLevel maxCapacity participants createdAt updatedAt')
      .lean();

    if (rooms.length === 0) {
      return res.json({
        success: true,
        data: {
          adminPhone: cleanPhone,
          totalRooms: 0,
          rooms: [],
        },
      });
    }

    // If PIN is provided, verify it matches the host's room password
    if (adminPIN && adminPIN.trim()) {
      const pinMatches = rooms.some((r) => r.roomPassword === adminPIN.trim());
      if (!pinMatches) {
        const failResult = recordFailedAttempt(myRoomsLockoutKey, 'MY_ROOMS_AUTH_FAIL', cleanPhone, req.ip);
        if (failResult.locked) {
          return res.status(429).json({
        success: false,
        locked: true,
        remainingSeconds: failResult.retryAfter,
        retryAfter: failResult.retryAfter,
        message: `Too many failed attempts. Please wait ${failResult.retryAfter} seconds.`,
        error: `Too many attempts. Try again in ${failResult.retryAfter}s`,
      });
        }
        return res.status(401).json({
          success: false,
          error: 'Incorrect Host PIN for this phone number.',
        });
      }
      resetLockout(myRoomsLockoutKey);
    }

    const Student = require('../models/Student');
    const roomCodes = rooms.map((r) => r.roomCode.trim().toUpperCase());
    const studentsInHistory = await Student.find({
      'attemptHistory.roomCode': { $in: roomCodes },
    }).select('mobile attemptHistory').lean();

    const historyCountMap = new Map();
    for (const s of studentsInHistory) {
      const cleanM = String(s.mobile || '').replace(/\D/g, '').slice(-10);
      for (const att of (s.attemptHistory || [])) {
        if (att.roomCode) {
          const code = att.roomCode.trim().toUpperCase();
          if (!historyCountMap.has(code)) historyCountMap.set(code, new Set());
          historyCountMap.get(code).add(cleanM);
        }
      }
    }

    const roomList = rooms.map((r) => {
      const code = r.roomCode.trim().toUpperCase();
      const participantMobiles = new Set(
        (r.participants || []).map((p) => String(p.mobile || '').replace(/\D/g, '').slice(-10)).filter(Boolean)
      );
      const fromHistory = historyCountMap.get(code) || new Set();
      for (const m of fromHistory) participantMobiles.add(m);

      const count = participantMobiles.size || (r.participants || []).length;

      return {
        roomCode: r.roomCode,
        quizTitle: r.quizTitle || '',
        adminName: r.adminName,
        status: r.status,
        entryOpen: r.entryOpen !== false,
        quizStarted: Boolean(r.quizStarted),
        progressionMode: r.progressionMode || 'level_gated',
        isAiGenerated: Boolean(r.isAiGenerated),
        subject: r.subject || '',
        unit: r.unit || '',
        maxLevel: r.maxLevel || 4,
        roomPassword: r.roomPassword,
        maxCapacity: r.maxCapacity || 60,
        participantCount: count,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      };
    });

    res.json({
      success: true,
      data: {
        adminPhone: cleanPhone,
        totalRooms: roomList.length,
        rooms: roomList,
        hostNavToken: cleanPhone ? issueFlowToken('my_rooms_host_nav', cleanPhone, 30 * 60 * 1000, true) : undefined,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/rooms/admin/send-otp
 * Generates and stores a 4-digit Demo OTP for Host PIN recovery.
 */
router.get('/admin/my-rooms', handleMyRoomsAccess);
router.post('/admin/my-rooms', handleMyRoomsAccess);

router.post('/admin/send-otp', async (req, res, next) => {
  try {
    const { adminPhone } = req.body;
    if (!adminPhone?.trim()) {
      return res.status(400).json({ success: false, error: 'Admin Phone Number is required.' });
    }

    const cleanPhone = adminPhone.trim().replace(/\D/g, '').slice(-10);
    if (!/^\d{10}$/.test(cleanPhone)) {
      return res.status(400).json({ success: false, error: 'Please enter a valid 10-digit phone number.' });
    }

    const rateCheck = checkOtpRateLimit(cleanPhone);
    if (!rateCheck.allowed) {
      return res.status(429).json({
        success: false,
        error: `Too many OTP requests. Maximum 3 requests per 10 minutes. Try again in ${rateCheck.retryAfter}s.`,
        retryAfter: rateCheck.retryAfter,
      });
    }
    recordOtpRequest(cleanPhone);

    const roomCount = await Room.countDocuments({ adminPhone: cleanPhone });
    if (roomCount === 0) {
      return res.status(404).json({
        success: false,
        error: 'No rooms found associated with this phone number. Please create a room first.',
      });
    }

    const otp = Math.floor(1000 + Math.random() * 9000).toString();
    const expiresAt = Date.now() + 10 * 60 * 1000; // 10 minutes
    adminOtpStore.set(cleanPhone, { otp, expiresAt });

    console.log(`[Admin Host OTP] Phone: ${cleanPhone} -> Generated Demo OTP: ${otp}`);

    res.json({
      success: true,
      message: `4-digit OTP sent successfully to registered phone number.`,
      demoOtp: otp,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/rooms/admin/verify-otp
 * Verifies the 4-digit Demo OTP for Admin PIN recovery.
 */
router.post('/admin/verify-otp', async (req, res, next) => {
  try {
    const { adminPhone, otp } = req.body;
    if (!adminPhone || !otp) {
      return res.status(400).json({ success: false, error: 'Phone number and OTP are required.' });
    }

    const cleanPhone = adminPhone.trim().replace(/\D/g, '').slice(-10);
    const record = adminOtpStore.get(cleanPhone);

    if (!record || record.expiresAt < Date.now()) {
      return res.status(400).json({
        success: false,
        error: 'OTP has expired or is invalid. Please request a new one.',
      });
    }

    if (record.otp !== otp.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Invalid 4-digit OTP code. Please check and try again.',
      });
    }

    res.json({
      success: true,
      message: 'OTP verified successfully.',
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/rooms/admin/reset-pin
 * Updates the Room PIN / Host Password for all rooms created by this admin phone number.
 */
router.post('/admin/reset-pin', async (req, res, next) => {
  try {
    const { adminPhone, otp, newPIN } = req.body;
    if (!adminPhone || !otp || !newPIN) {
      return res.status(400).json({
        success: false,
        error: 'Admin Phone number, OTP, and new PIN are required.',
      });
    }

    const cleanPhone = adminPhone.trim().replace(/\D/g, '').slice(-10);
    const pin = newPIN.trim();
    if (pin.length < 4) {
      return res.status(400).json({
        success: false,
        error: 'New PIN / Password must be at least 4 characters or digits.',
      });
    }

    const record = adminOtpStore.get(cleanPhone);
    if (!record || record.otp !== otp.trim()) {
      return res.status(400).json({
        success: false,
        error: 'OTP verification failed or expired. Please restart password reset.',
      });
    }

    // Update roomPassword for all rooms created by this admin
    const updateResult = await Room.updateMany(
      { adminPhone: cleanPhone },
      { $set: { roomPassword: pin } }
    );

    adminOtpStore.delete(cleanPhone);

    res.json({
      success: true,
      otpToken: issueFlowToken('my_rooms_after_otp', cleanPhone),
      message: 'Host PIN / Room Password updated successfully.',
      modifiedCount: updateResult.modifiedCount,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/rooms/ai/generate-options
 * Uses Gemini to auto-generate 4 plausible MCQ options + correct answer index
 * for a given question text. Used by the admin in the AI Quiz Review editor.
 */
router.post('/ai/generate-options', async (req, res, next) => {
  try {
    const { questionText } = req.body;
    const knownAnswer = String(req.body.knownAnswer || req.body.directAnswer || req.body.correctAnswer || '').trim();

    if (!questionText?.trim()) {
      return res.status(400).json({ success: false, error: 'questionText is required.' });
    }

    const result = await generateMcqOptionsUnified({ questionText, knownAnswer });

    res.json({
      success: true,
      data: {
        ...result,
        correctIndex: result.correctAnswerIndex,
        correctAnswerIndex: result.correctAnswerIndex,
      },
    });
  } catch (err) {
    console.error('[generate-options error]:', err.message);
    res.status(500).json({ success: false, error: err.message || 'Failed to auto-generate options with AI.' });
  }
});

/**
 * POST /api/rooms/ai/update-answer
 * Immediately persists an admin's edited/selected correct answer for a question in MongoDB.
 * Re-fetches and returns the latest saved question document for client verification.
 */
router.post('/ai/update-answer', async (req, res, next) => {
  try {
    const { questionId, roomCode, questionIndex, correctAnswerIndex, directAnswer, options, questionText } = req.body;

    let targetQuestion = null;

    if (questionId) {
      targetQuestion = await Question.findById(questionId);
    }

    if (!targetQuestion && roomCode && Number.isInteger(questionIndex)) {
      const qs = await Question.find({ roomCode: roomCode.trim().toUpperCase() }).sort({ _id: 1 });
      if (qs[questionIndex]) {
        targetQuestion = qs[questionIndex];
      }
    }

    if (!targetQuestion && roomCode && questionText) {
      targetQuestion = await Question.findOne({
        roomCode: roomCode.trim().toUpperCase(),
        questionText: questionText.trim(),
      });
    }

    const cIdx = parseInt(correctAnswerIndex, 10);
    const validCIdx = isNaN(cIdx) || cIdx < 0 ? 0 : cIdx;
    let finalDirect = String(directAnswer || '').trim();

    if (!targetQuestion) {
      // If question document does not exist yet in DB, create it tagged with roomCode
      if (roomCode) {
        targetQuestion = await Question.create({
          roomCode: roomCode.trim().toUpperCase(),
          questionType: Array.isArray(options) && options.length > 0 ? 'mcq' : 'direct',
          questionText: String(questionText || '').trim(),
          options: Array.isArray(options) ? options.map((o) => cleanOptionPrefix(String(o || '')).trim()) : [],
          correctAnswerIndex: validCIdx,
          directAnswer: finalDirect || (Array.isArray(options) ? (options[validCIdx] || '') : ''),
          level: 1,
          section: 'Technical',
        });
      } else {
        return res.status(404).json({ success: false, error: 'Question not found to update.' });
      }
    } else {
      if (Array.isArray(options) && options.length > 0) {
        targetQuestion.options = options.map((o) => cleanOptionPrefix(String(o || '')).trim());
        targetQuestion.questionType = 'mcq';
        targetQuestion.correctAnswerIndex = validCIdx;
        if (!finalDirect && targetQuestion.options[validCIdx]) {
          finalDirect = targetQuestion.options[validCIdx];
        }
        targetQuestion.directAnswer = finalDirect;
      } else if (finalDirect) {
        targetQuestion.questionType = 'direct';
        targetQuestion.directAnswer = finalDirect;
        targetQuestion.correctAnswerIndex = -1;
      } else if (typeof correctAnswerIndex === 'number') {
        targetQuestion.correctAnswerIndex = validCIdx;
        if (targetQuestion.options && targetQuestion.options[validCIdx]) {
          targetQuestion.directAnswer = targetQuestion.options[validCIdx];
        }
      }

      await targetQuestion.save();

      // If room already exists, also update embedded room.questions array
      if (roomCode) {
        await Room.updateOne(
          { roomCode: roomCode.trim().toUpperCase(), 'questions._id': targetQuestion._id },
          {
            $set: {
              'questions.$.correctAnswerIndex': targetQuestion.correctAnswerIndex,
              'questions.$.directAnswer': targetQuestion.directAnswer,
              'questions.$.options': targetQuestion.options,
              'questions.$.questionType': targetQuestion.questionType,
            },
          }
        );
      }
    }

    // Re-fetch question from database to verify and return latest saved state
    const verifiedQuestion = await Question.findById(targetQuestion._id).lean();

    console.log(
      `[Update Answer]: Persisted Q ${verifiedQuestion._id} -> Correct Answer: index=${verifiedQuestion.correctAnswerIndex}, direct="${verifiedQuestion.directAnswer}"`
    );

    res.json({
      success: true,
      data: verifiedQuestion,
      message: 'Answer saved successfully',
    });
  } catch (err) {
    console.error('[Update Answer Error]:', err.message);
    res.status(500).json({ success: false, error: err.message || 'Failed to update question answer.' });
  }
});

/**
 * GET /api/rooms/:roomCode/analytics
 * Aggregates per-question performance stats across all students who participated
 * in this room. Returns question text, correct %, wrong %, and most-common
 * wrong answer for each question grouped by level.
 *
 * Requires ?password= query param for admin auth.
 */
router.get('/:roomCode/analytics', async (req, res, next) => {

  try {
    const { roomCode } = req.params;
    const { password } = req.query;
    const normalizedCode = roomCode.trim().toUpperCase();

    // Auth: verify room + password
    const room = await Room.findOne({ roomCode: normalizedCode }).lean();
    if (!room) {
      return res.status(404).json({ success: false, error: 'Room not found.' });
    }
    if (!password || room.roomPassword !== password.trim()) {
      return res.status(401).json({ success: false, error: 'Invalid room credentials.' });
    }

    // Pull in models needed here
    const Student  = require('../models/Student');
    const Question = require('../models/Question');

    // Find all students who have a room attempt for this roomCode
    const students = await Student.find({
      'attemptHistory.roomCode': normalizedCode,
    }).lean();

    // Collect all questionIds seen across all students & levels
    const allQuestionIds = new Set();
    // Map: questionId → { level, correctCount, totalCount, wrongOptionCounts: {origIdx: n} }
    const qStats = {};

    for (const student of students) {
      const roomAttempts = (student.attemptHistory || []).filter(
        (h) => h.roomCode === normalizedCode
      );

      for (const attempt of roomAttempts) {
        const levelsSummary = attempt.levelsSummary || [];

        for (const lvl of levelsSummary) {
          const lvlNum = lvl.level;
          for (const ans of (lvl.answers || [])) {
            const qId = ans.questionId?.toString();
            if (!qId) continue;
            allQuestionIds.add(qId);

            if (!qStats[qId]) {
              qStats[qId] = { level: lvlNum, correctCount: 0, totalCount: 0, wrongOptionCounts: {} };
            }
            qStats[qId].totalCount++;

            if (ans.isCorrect) {
              qStats[qId].correctCount++;
            } else {
              // Map shuffled selectedIndex back to original index
              const origIdx = Array.isArray(ans.shuffleMap) && Number.isInteger(ans.selectedIndex) && ans.selectedIndex >= 0
                ? ans.shuffleMap[ans.selectedIndex]
                : null;
              if (origIdx !== null && origIdx !== undefined) {
                qStats[qId].wrongOptionCounts[origIdx] = (qStats[qId].wrongOptionCounts[origIdx] || 0) + 1;
              }
            }
          }
        }
      }
    }

    // Fetch question texts for all seen question IDs
    const qIdArray = Array.from(allQuestionIds);
    const dbQuestions = await Question.find({ _id: { $in: qIdArray } }).lean();
    const qMap = Object.fromEntries(dbQuestions.map((q) => [q._id.toString(), q]));

    // Build per-level analytics structure
    const byLevel = {};
    for (const [qId, stat] of Object.entries(qStats)) {
      const q = qMap[qId];
      if (!q) continue;

      const lvl = stat.level;
      if (!byLevel[lvl]) byLevel[lvl] = [];

      const correctPct = stat.totalCount > 0
        ? Math.round((stat.correctCount / stat.totalCount) * 100)
        : 0;
      const wrongPct = 100 - correctPct;

      // Find most common wrong answer
      let mostCommonWrongIndex = null;
      let mostCommonWrongCount = 0;
      for (const [idx, count] of Object.entries(stat.wrongOptionCounts)) {
        if (count > mostCommonWrongCount) {
          mostCommonWrongCount = count;
          mostCommonWrongIndex = parseInt(idx, 10);
        }
      }

      byLevel[lvl].push({
        questionId: qId,
        questionText: q.questionText,
        options: q.options,
        correctAnswerIndex: q.correctAnswerIndex,
        section: q.section,
        difficulty: q.difficulty || 'medium',
        totalAttempts: stat.totalCount,
        correctCount: stat.correctCount,
        wrongCount: stat.totalCount - stat.correctCount,
        correctPct,
        wrongPct,
        mostCommonWrongIndex,
        mostCommonWrongText:
          mostCommonWrongIndex !== null && q.options[mostCommonWrongIndex]
            ? q.options[mostCommonWrongIndex]
            : null,
        mostCommonWrongCount,
      });
    }

    // Sort each level's questions by correctPct ascending (hardest first)
    for (const lvl of Object.keys(byLevel)) {
      byLevel[lvl].sort((a, b) => a.correctPct - b.correctPct);
    }

    res.json({
      success: true,
      data: {
        roomCode: normalizedCode,
        totalStudents: students.length,
        byLevel,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/rooms/:roomCode/reattempt-status
 * Student polls for their re-attempt request status.
 */
router.get('/:roomCode/reattempt-status', async (req, res, next) => {
  try {
    const { roomCode } = req.params;
    const { mobile } = req.query;

    if (!roomCode || !mobile) {
      return res.status(400).json({ success: false, error: 'roomCode and mobile are required.' });
    }

    const normalizedCode = roomCode.trim().toUpperCase();
    const cleanMobile = mobile.trim();
    const room = await Room.findOne({ roomCode: normalizedCode }).lean();

    if (!room) {
      return res.status(404).json({ success: false, error: 'Room not found.' });
    }

    const reqEntry = (room.reattemptRequests || [])
      .filter((r) => r.mobile === cleanMobile)
      .sort((a, b) => new Date(b.requestedAt) - new Date(a.requestedAt))[0];

    const student = await Student.findOne({ mobile: cleanMobile }).lean();

    res.json({
      success: true,
      data: {
        status: reqEntry ? reqEntry.status : 'none',
        mobile: cleanMobile,
        student: student ? {
          name: student.name,
          mobile: student.mobile,
          branch: student.branch,
          status: student.status,
          currentLevel: student.currentLevel,
        } : null,
        room: {
          roomCode: room.roomCode,
          adminName: room.adminName,
          maxCapacity: room.maxCapacity,
        },
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/rooms/:roomCode/approve-reattempt
 * Host admin approves a pending re-attempt request.
 */
router.post('/:roomCode/approve-reattempt', async (req, res, next) => {
  try {
    const { roomCode } = req.params;
    const { mobile, password } = req.body;

    if (!roomCode || !mobile || !password) {
      return res.status(400).json({ success: false, error: 'roomCode, mobile, and password are required.' });
    }

    const normalizedCode = roomCode.trim().toUpperCase();
    const cleanMobile = mobile.trim();
    const room = await Room.findOne({ roomCode: normalizedCode });

    if (!room) {
      return res.status(404).json({ success: false, error: 'Room not found.' });
    }

    if (room.roomPassword !== password.trim()) {
      return res.status(401).json({ success: false, error: 'Incorrect room password.' });
    }

    // Mark request status as 'approved' — participant stats are NOT reset here.
    // Stats reset is deferred: happens when the student actually re-joins via POST /join.
    // This preserves the student's previous score/status on Admin Dashboard until
    // the student clicks through and submits their first answer in the new attempt.
    await Room.updateOne(
      { roomCode: normalizedCode, 'reattemptRequests.mobile': cleanMobile },
      { $set: { 'reattemptRequests.$.status': 'approved' } }
    );

    const student = await Student.findOne({ mobile: cleanMobile }).lean();

    // Broadcast socket event ONLY to trigger student auto-redirect from waiting screen.
    // The student will then call POST /join which performs the actual reset.
    const io = req.app.get('io');
    if (io) {
      const payload = {
        mobile: cleanMobile,
        student: student ? {
          name: student.name,
          mobile: student.mobile,
          branch: student.branch,
          status: student.status,
          currentLevel: student.currentLevel,
        } : null,
        room: {
          roomCode: room.roomCode,
          adminName: room.adminName,
          maxCapacity: room.maxCapacity,
        },
      };
      io.to(`room:${normalizedCode}`).emit('reattempt:approved', payload);
      io.to(`room:${normalizedCode}`).emit('reattempt_approved', payload);
      io.to(`room:${normalizedCode}`).emit('REATTEMPT_GRANTED', payload);
      io.to(`room:${normalizedCode}`).emit('reattempt:granted', payload);
    }

    res.json({ success: true, message: 'Re-attempt approved. Student will be redirected to re-join.' });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/rooms/:roomCode/deny-reattempt
 * Host admin denies a pending re-attempt request.
 */
router.post('/:roomCode/deny-reattempt', async (req, res, next) => {
  try {
    const { roomCode } = req.params;
    const { mobile, password } = req.body;

    if (!roomCode || !mobile || !password) {
      return res.status(400).json({ success: false, error: 'roomCode, mobile, and password are required.' });
    }

    const normalizedCode = roomCode.trim().toUpperCase();
    const cleanMobile = mobile.trim();
    const room = await Room.findOne({ roomCode: normalizedCode });

    if (!room) {
      return res.status(404).json({ success: false, error: 'Room not found.' });
    }

    if (room.roomPassword !== password.trim()) {
      return res.status(401).json({ success: false, error: 'Incorrect room password.' });
    }

    // Update request status to 'denied'
    await Room.updateOne(
      { roomCode: normalizedCode, 'reattemptRequests.mobile': cleanMobile },
      { $set: { 'reattemptRequests.$.status': 'denied' } }
    );

    // Broadcast socket event
    const io = req.app.get('io');
    if (io) {
      const denyPayload = {
        mobile: cleanMobile,
        message: 'Re-attempt denied by Host',
      };
      io.to(`room:${normalizedCode}`).emit('reattempt:denied', denyPayload);
      io.to(`room:${normalizedCode}`).emit('reattempt_denied', denyPayload);
    }

    res.json({ success: true, message: 'Re-attempt denied.' });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/rooms/:roomCode/export
 * Generates and downloads styled Excel (.xlsx) file of room results using exceljs.
 */
router.get('/:roomCode/export', async (req, res, next) => {
  try {
    const { roomCode } = req.params;
    const { password } = req.query;

    if (!roomCode) {
      return res.status(400).json({ success: false, error: 'Room code is required.' });
    }

    const normalizedCode = roomCode.trim().toUpperCase();
    const room = await Room.findOne({ roomCode: normalizedCode }).lean();

    if (!room) {
      return res.status(404).json({ success: false, error: 'Room not found.' });
    }

    if (password && room.roomPassword !== password.trim()) {
      return res.status(401).json({ success: false, error: 'Invalid room credentials.' });
    }

    const ExcelJS = require('exceljs');
    const enrichedParticipants = await Room.enrichParticipantsWithLevels(room.participants || [], normalizedCode);

    // Sort by score desc, time taken asc (same as table)
    const sorted = [...enrichedParticipants].sort((a, b) => {
      const scoreA = a.computedTotalScore ?? a.score ?? 0;
      const scoreB = b.computedTotalScore ?? b.score ?? 0;
      if (scoreB !== scoreA) return scoreB - scoreA;
      const timeA = a.computedTotalTime ?? a.timeTaken ?? 0;
      const timeB = b.computedTotalTime ?? b.timeTaken ?? 0;
      return timeA - timeB;
    });

    const formatTimeMMSS = (seconds) => {
      if (!seconds && seconds !== 0) return '00:00';
      const m = Math.floor(seconds / 60);
      const s = seconds % 60;
      return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    };

    const getStatusLabel = (p) => {
      if (p.isDisqualified) return 'Disqualified';
      if (p.status === 'completed' || p.status === 'advanced') return 'Passed';
      if (p.status === 'eliminated') return 'Failed';
      return 'In Progress';
    };

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'QuizFunnel';
    workbook.created = new Date();

    const worksheet = workbook.addWorksheet('Results');

    // 1. Remove Excel default gridline clutter
    worksheet.views = [{ showGridLines: false }];

    // 2. Define columns
    worksheet.columns = [
      { header: 'Rank', key: 'rank', width: 10 },
      { header: 'Student Name', key: 'name', width: 24 },
      { header: 'Phone Number', key: 'phone', width: 18 },
      { header: 'Branch', key: 'branch', width: 14 },
      { header: 'Level Reached', key: 'level', width: 16 },
      { header: 'Total Score', key: 'score', width: 14 },
      { header: 'Completion Time', key: 'time', width: 18 },
      { header: 'Status', key: 'status', width: 16 },
    ];

    // 3. Format header row
    const headerRow = worksheet.getRow(1);
    headerRow.height = 28;
    headerRow.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF111827' } };
    headerRow.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFF3F4F6' },
    };

    headerRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFD1D5DB' } },
        bottom: { style: 'medium', color: { argb: 'FF9CA3AF' } },
        left: colNumber === 1 ? { style: 'thin', color: { argb: 'FFD1D5DB' } } : undefined,
        right: colNumber === worksheet.columns.length ? { style: 'thin', color: { argb: 'FFD1D5DB' } } : undefined,
      };
    });

    // 4. Populate data rows
    sorted.forEach((p, idx) => {
      const row = worksheet.addRow({
        rank: idx + 1,
        name: p.name || '—',
        phone: p.mobile || '—',
        branch: p.branch || '—',
        level: p.level || 1,
        score: p.computedTotalScore ?? p.score ?? 0,
        time: formatTimeMMSS(p.computedTotalTime ?? p.timeTaken ?? 0),
        status: getStatusLabel(p),
      });

      row.height = 24;
      row.font = { name: 'Calibri', size: 10.5, color: { argb: 'FF1F2937' } };

      // Center-align all cells and add light row divider border
      row.eachCell({ includeEmpty: true }, (cell) => {
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        cell.border = {
          bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } },
        };
      });
    });

    // 5. Auto-fit column widths based on content length with sensible minimums
    worksheet.columns.forEach((column) => {
      let maxLength = 0;
      column.eachCell({ includeEmpty: true }, (cell) => {
        const str = cell.value != null ? cell.value.toString() : '';
        if (str.length > maxLength) {
          maxLength = str.length;
        }
      });
      column.width = Math.max(maxLength + 5, 12);
    });

    const filename = `QuizFunnel_Room_${normalizedCode}_Results.xlsx`;
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/rooms/:roomCode/questions
 * Returns dynamic questions for the room, checking both Room.questions array
 * and Question collection, guaranteeing students can load questions reliably.
 */
router.get('/:roomCode/questions', async (req, res, next) => {
  try {
    const { roomCode } = req.params;
    const { level } = req.query;

    if (!roomCode) {
      return res.status(400).json({ success: false, error: 'Room code is required.' });
    }

    const normalizedCode = roomCode.trim().toUpperCase();
    const room = await Room.findOne({ roomCode: normalizedCode }).lean();

    if (!room) {
      return res.status(404).json({ success: false, error: 'Room not found.' });
    }

    let roomQuestions = [];
    if (Array.isArray(room.questions) && room.questions.length > 0) {
      roomQuestions = room.questions;
    } else {
      roomQuestions = await Question.find({ roomCode: normalizedCode }).lean();
    }

    const targetLevel = parseInt(level, 10) || 1;

    // Fallback for manual rooms: load default questions for this level
    if (roomQuestions.length === 0) {
      const defaultFilter = { $or: [{ roomCode: null }, { roomCode: { $exists: false } }, { roomCode: '' }] };
      roomQuestions = await Question.find({ level: targetLevel, ...defaultFilter }).lean();
    }

    // Dynamic level ceiling from room.maxLevel or calculated structure from question count
    const struct = calculateQuizStructure(roomQuestions.length);
    const maxLvl = room.maxLevel || struct.totalLevels || Math.max(...roomQuestions.map((q) => q.level || 1), 1);
    let filteredQuestions = roomQuestions;
    if (!isNaN(targetLevel) && targetLevel >= 1 && targetLevel <= maxLvl) {
      const levelMatches = roomQuestions.filter((q) => q.level === targetLevel);
      if (levelMatches.length > 0) {
        filteredQuestions = levelMatches;
      }
    }

    // Sanitize questions for student: strip correctAnswerIndex and directAnswer
    const clientQuestions = filteredQuestions.map((q) => ({
      _id: q._id,
      questionText: q.questionText,
      questionType: q.questionType || (q.options && q.options.length > 0 ? 'mcq' : 'direct'),
      options: q.options || [],
      level: q.level || targetLevel,
      section: q.section || 'Technical',
      difficulty: q.difficulty || 'medium',
    }));

    // Auto-sync session for student if mobile is provided
    const mobile = (req.headers['x-student-mobile'] || req.query.mobile || '').trim();
    if (mobile && clientQuestions.length > 0) {
      const sessionQuestions = clientQuestions.map((q) => ({
        questionId: q._id,
        questionType: q.questionType,
        shuffleMap: [0, 1, 2, 3],
      }));
      const Student = require('../models/Student');
      await Student.updateOne(
        { mobile },
        {
          $set: {
            quizSession: {
              level: targetLevel,
              startedAt: new Date(),
              questions: sessionQuestions,
            },
          },
        }
      ).catch((e) => console.warn('[syncSession Error]:', e.message));
    }

    const activeLevelTimer = Array.isArray(room.levelTimers)
      ? room.levelTimers.find((t) => t.level === targetLevel)
      : null;
    const resolvedTimer = (activeLevelTimer && activeLevelTimer.seconds > 0)
      ? activeLevelTimer.seconds
      : (LEVELS[targetLevel]?.timeSeconds || 600);

    res.json({
      success: true,
      data: {
        roomCode: room.roomCode,
        quizTitle: room.quizTitle || '',
        subject: room.subject || '',
        unit: room.unit || '',
        isAiGenerated: Boolean(room.isAiGenerated),
        timeSeconds: resolvedTimer,
        customTimeSeconds: resolvedTimer,
        totalLevels: maxLvl,
        questions: clientQuestions,
        total: clientQuestions.length,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/rooms/:roomCode
 * Fetches room details, status, and participant list for the Live Room Dashboard.
 */
router.get('/:roomCode', async (req, res, next) => {
  try {
    const { roomCode } = req.params;
    const { password } = req.query;

    const normalizedCode = roomCode.trim().toUpperCase();
    const room = await Room.findOne({ roomCode: normalizedCode })
      .select('-questions')
      .sort({ createdAt: -1 })
      .maxTimeMS(6000)
      .lean();

    if (!room) {
      return res.status(404).json({ success: false, error: 'Room not found.' });
    }

    // Check optional admin authorization
    if (password && room.roomPassword !== password.trim()) {
      return res.status(401).json({ success: false, error: 'Invalid room credentials.' });
    }
    const isAuthorizedAdmin = Boolean(password && room.roomPassword === password.trim());

    const enrichedParticipants = await enrichParticipantsWithLevels(room.participants || [], normalizedCode);

    const cleanAdminPhone = room.adminPhone ? String(room.adminPhone).replace(/\D/g, '').slice(-10) : '';

    res.json({
      success: true,
      data: {
        roomCode: room.roomCode,
        adminName: room.adminName,
        adminPhone: room.adminPhone,
        maxCapacity: room.maxCapacity,
        status: room.status,
        entryOpen: room.entryOpen !== false,
        quizStarted: Boolean(room.quizStarted),
        participants: enrichedParticipants,
        participantCount: enrichedParticipants.length,
        reattemptRequests: (room.reattemptRequests || []).filter((r) => r.status === 'pending'),
        quizTitle: room.quizTitle || '',
        isAiGenerated: Boolean(room.isAiGenerated),
        subject: room.subject || '',
        unit: room.unit || '',
        progressionMode: room.progressionMode || 'level_gated',
        levelTimers: Array.isArray(room.levelTimers) ? room.levelTimers : [],
        levelCutoffs: Array.isArray(room.levelCutoffs) ? room.levelCutoffs : [],
        roomPassword: isAuthorizedAdmin ? room.roomPassword : undefined,
        hostNavToken: isAuthorizedAdmin && cleanAdminPhone
          ? issueFlowToken('my_rooms_host_nav', cleanAdminPhone, 30 * 60 * 1000, true)
          : undefined,
        createdAt: room.createdAt,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/rooms/:roomCode/close
 * Admin closes the room.
 */
router.post('/:roomCode/close', async (req, res, next) => {
  try {
    const { roomCode } = req.params;
    const { password } = req.body;

    const normalizedCode = roomCode.trim().toUpperCase();
    const room = await Room.findOne({ roomCode: normalizedCode });

    if (!room) {
      return res.status(404).json({ success: false, error: 'Room not found.' });
    }

    if (room.roomPassword !== password?.trim()) {
      return res.status(401).json({ success: false, error: 'Incorrect room password.' });
    }

    // Enrich participant stats before closing to freeze and persist complete final historical records
    const enriched = await Room.enrichParticipantsWithLevels(room.participants || [], normalizedCode);
    room.participants = enriched.map((p) => ({
      mobile: p.mobile,
      name: p.name,
      branch: p.branch,
      level: p.level || 1,
      score: p.score ?? p.computedTotalScore ?? 0,
      timeTaken: p.timeTaken ?? p.computedTotalTime ?? 0,
      status: p.status || 'in-progress',
      isDisqualified: Boolean(p.isDisqualified),
      isReattempt: Boolean(p.isReattempt),
      previousAttempt: p.previousAttempt || null,
      attempts: Array.isArray(p.attempts) ? p.attempts : [],
      levels: Array.isArray(p.levels) ? p.levels : [],
      joinedAt: p.joinedAt || new Date(),
      lastActive: p.lastActive || new Date(),
    }));

    room.status = 'closed';
    await room.save();

    // Db2 dual-write: update room status to closed (fire-and-forget, non-blocking)
    try { db2.saveRoom(room); } catch (e) { console.warn('[Db2] saveRoom close hook error:', e.message); }

    const io = req.app.get('io');
    if (io) {
      io.to(`room:${normalizedCode}`).emit('room_closed', {
        message: 'The Host has ended this room session. 🚪',
      });
      io.to(`room:${normalizedCode}`).emit('room:closed', {
        message: 'The Host has ended this room session. 🚪',
      });
    }

    res.json({ success: true, message: 'Room closed successfully.' });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/rooms/:roomCode/entry-lock
 * Host toggles room entryOpen (Stop Entry / Open Entry). Persisted in MongoDB.
 */
router.post('/:roomCode/entry-lock', async (req, res, next) => {
  try {
    const { roomCode } = req.params;
    const { password, entryOpen } = req.body;

    if (typeof entryOpen !== 'boolean') {
      return res.status(400).json({ success: false, error: 'entryOpen must be a boolean.' });
    }

    const normalizedCode = roomCode.trim().toUpperCase();
    const room = await Room.findOne({ roomCode: normalizedCode });

    if (!room) {
      return res.status(404).json({ success: false, error: 'Room not found.' });
    }

    if (room.roomPassword !== password?.trim()) {
      return res.status(401).json({ success: false, error: 'Incorrect room password.' });
    }

    if (room.status !== 'active') {
      return res.status(400).json({ success: false, error: 'Cannot change entry state on a closed room.' });
    }

    await Room.updateOne({ roomCode: normalizedCode }, { $set: { entryOpen } });

    const io = req.app.get('io');
    if (io) {
      io.to(`room:${normalizedCode}`).emit('room:entry-updated', {
        roomCode: normalizedCode,
        entryOpen,
      });
    }

    res.json({
      success: true,
      data: {
        roomCode: normalizedCode,
        entryOpen,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/rooms/:roomCode/clone-preview
 * Read-only validation and preview of a source room before cloning.
 * Does NOT create a room and does NOT return the source room password.
 */
router.post('/:roomCode/clone-preview', async (req, res, next) => {
  try {
    const { roomCode } = req.params;
    const { adminPhone, password } = req.body;

    const normalizedCode = roomCode.trim().toUpperCase();
    const cleanPhone = String(adminPhone || '').trim().replace(/\D/g, '').slice(-10);

    const query = { roomCode: normalizedCode };
    if (cleanPhone) {
      query.$or = [
        { adminPhone: cleanPhone },
        { adminPhone: { $regex: cleanPhone + '$' } },
        { adminPhone: String(adminPhone).trim() },
      ];
    }

    const sourceRoom = await Room.findOne(query).sort({ createdAt: -1 }).lean();
    if (!sourceRoom) {
      return res.status(404).json({ success: false, error: 'Source room not found.' });
    }

    if (!password || sourceRoom.roomPassword !== String(password).trim()) {
      return res.status(401).json({ success: false, error: 'Incorrect host credentials for this room.' });
    }

    const rawQuestions = await resolveSourceRoomQuestions(sourceRoom);
    const check = validateCloneableQuestions(rawQuestions);
    if (!check.ok) {
      return res.status(400).json({ success: false, error: check.error });
    }

    const summary = buildCloneStructure(sourceRoom, check.questions);
    const levelTimers = summary.levels.map((l) => ({ level: l.level, seconds: l.timerSeconds }));
    const levelCutoffs = summary.levels.map((l) => ({ level: l.level, cutoff: l.cutoff }));

    res.json({
      success: true,
      data: {
        sourceRoomCode: sourceRoom.roomCode,
        quizTitle: sourceRoom.quizTitle || (sourceRoom.subject ? `${sourceRoom.subject} Quiz` : 'Untitled Quiz Session'),
        subject: sourceRoom.subject || '',
        unit: sourceRoom.unit || '',
        adminName: sourceRoom.adminName,
        progressionMode: sourceRoom.progressionMode === 'open_attempt' ? 'open_attempt' : 'level_gated',
        isAiGenerated: Boolean(sourceRoom.isAiGenerated),
        maxLevel: summary.maxLevel,
        levelTimers,
        levelCutoffs,
        summary,
        questions: check.questions,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/rooms/:roomCode/clone
 * Clones a source room into a brand-new independent room with a new unique code,
 * new password (never reuses old password), 0 participants, quizStarted=false, entryOpen=true.
 */
router.post('/:roomCode/clone', async (req, res, next) => {
  try {
    pruneCloneIdempotencyMap();
    const { roomCode } = req.params;
    const {
      adminPhone,
      password,
      newRoomPassword,
      cloneRequestId,
      quizTitle,
      subject,
      unit,
      progressionMode,
      levelTimers,
      questions: editedQuestions,
    } = req.body;

    const cleanPhone = String(adminPhone || '').trim().replace(/\D/g, '').slice(-10);
    const normalizedCode = roomCode.trim().toUpperCase();

    // Prevent duplicate room creation on double-tap
    const idempotencyKey = cloneRequestId ? `${cleanPhone}:${normalizedCode}:${cloneRequestId}` : '';
    if (idempotencyKey && cloneIdempotencyMap.has(idempotencyKey)) {
      const cached = cloneIdempotencyMap.get(idempotencyKey);
      if (cached.pending) {
        return res.status(409).json({ success: false, error: 'Clone already in progress. Please wait.' });
      }
      return res.status(201).json(cached.response);
    }

    const newPwd = String(newRoomPassword || '').trim();
    if (newPwd.length < 4) {
      return res.status(400).json({
        success: false,
        error: 'New Room Password must be at least 4 characters.',
      });
    }

    const query = { roomCode: normalizedCode };
    if (cleanPhone) {
      query.$or = [
        { adminPhone: cleanPhone },
        { adminPhone: { $regex: cleanPhone + '$' } },
        { adminPhone: String(adminPhone).trim() },
      ];
    }

    const sourceRoom = await Room.findOne(query).sort({ createdAt: -1 }).lean();
    if (!sourceRoom) {
      return res.status(404).json({ success: false, error: 'Source room not found.' });
    }

    if (!password || sourceRoom.roomPassword !== String(password).trim()) {
      return res.status(401).json({ success: false, error: 'Incorrect host credentials for this room.' });
    }

    if (newPwd === sourceRoom.roomPassword) {
      return res.status(400).json({
        success: false,
        error: 'Please set a NEW room password different from the original room.',
      });
    }

    const candidateQuestions = Array.isArray(editedQuestions)
      ? editedQuestions
      : await resolveSourceRoomQuestions(sourceRoom);

    const check = validateCloneableQuestions(candidateQuestions);
    if (!check.ok) {
      return res.status(400).json({ success: false, error: check.error });
    }

    if (idempotencyKey) {
      cloneIdempotencyMap.set(idempotencyKey, { pending: true, expiresAt: Date.now() + CLONE_IDEMPOTENCY_TTL_MS });
    }

    try {
      const targetPhone = cleanPhone || String(sourceRoom.adminPhone || '').replace(/\D/g, '').slice(-10);
      const newCode = await generateUniqueRoomCodeForHost(targetPhone, sourceRoom.roomCode);

      // Copy questions verbatim into brand-new Question documents scoped exclusively to newCode
      const questionDocs = check.questions.map((q) => ({
        roomCode: newCode,
        questionType: q.questionType,
        level: q.level,
        section: q.section,
        questionText: q.questionText,
        options: q.questionType === 'mcq' ? [...q.options] : [],
        correctAnswerIndex: q.questionType === 'mcq' ? q.correctAnswerIndex : -1,
        directAnswer: q.directAnswer,
        difficulty: q.difficulty,
        explanation: q.explanation,
      }));

      const inserted = await Question.insertMany(questionDocs);

      const summaryBase = buildCloneStructure(sourceRoom, check.questions);
      const finalLevelTimers = Array.isArray(levelTimers) && levelTimers.length > 0
        ? summaryBase.levels.map((lvl) => {
            const override = levelTimers.find((t) => Number(t.level) === lvl.level);
            return {
              level: lvl.level,
              seconds: (override && typeof override.seconds === 'number' && override.seconds >= 0)
                ? override.seconds
                : lvl.timerSeconds,
            };
          })
        : summaryBase.levels.map((lvl) => ({ level: lvl.level, seconds: lvl.timerSeconds }));

      const finalLevelCutoffs = summaryBase.levels.map((lvl) => ({
        level: lvl.level,
        cutoff: lvl.cutoff,
      }));

      const finalProgressionMode = progressionMode === 'open_attempt'
        ? 'open_attempt'
        : (progressionMode === 'level_gated'
            ? 'level_gated'
            : (sourceRoom.progressionMode === 'open_attempt' ? 'open_attempt' : 'level_gated'));

      const newRoom = await Room.create({
        roomCode: newCode,
        quizTitle: String(quizTitle ?? sourceRoom.quizTitle ?? '').trim(),
        adminName: sourceRoom.adminName,
        adminPhone: targetPhone,
        roomPassword: newPwd,
        maxCapacity: sourceRoom.maxCapacity || 60,
        status: 'active',
        entryOpen: true,
        quizStarted: false,
        isAiGenerated: Boolean(sourceRoom.isAiGenerated),
        subject: String(subject ?? sourceRoom.subject ?? '').trim(),
        unit: String(unit ?? sourceRoom.unit ?? '').trim(),
        progressionMode: finalProgressionMode,
        maxLevel: summaryBase.maxLevel,
        customTimeSeconds: finalLevelTimers[0]?.seconds || 0,
        levelTimers: finalLevelTimers,
        levelCutoffs: finalLevelCutoffs,
        questions: inserted,
        participants: [],
        reattemptRequests: [],
      });

      try { db2.saveRoom(newRoom); } catch (e) { console.warn('[Db2] saveRoom clone hook error:', e.message); }

      const responsePayload = {
        success: true,
        data: {
          roomCode: newRoom.roomCode,
          sourceRoomCode: sourceRoom.roomCode,
          quizTitle: newRoom.quizTitle,
          subject: newRoom.subject,
          unit: newRoom.unit,
          adminName: newRoom.adminName,
          adminPhone: newRoom.adminPhone,
          roomPassword: newRoom.roomPassword,
          maxCapacity: newRoom.maxCapacity,
          status: newRoom.status,
          entryOpen: true,
          quizStarted: false,
          isAiGenerated: newRoom.isAiGenerated,
          progressionMode: newRoom.progressionMode,
          maxLevel: newRoom.maxLevel,
          levelTimers: finalLevelTimers,
          levelCutoffs: finalLevelCutoffs,
          questionCount: inserted.length,
          summary: {
            ...summaryBase,
            levels: summaryBase.levels.map((lvl) => {
              const t = finalLevelTimers.find((item) => item.level === lvl.level);
              return { ...lvl, timerSeconds: t ? t.seconds : lvl.timerSeconds };
            }),
          },
          hostNavToken: targetPhone ? issueFlowToken('my_rooms_host_nav', targetPhone, 30 * 60 * 1000, true) : undefined,
          createdAt: newRoom.createdAt,
        },
      };

      if (idempotencyKey) {
        cloneIdempotencyMap.set(idempotencyKey, {
          pending: false,
          response: responsePayload,
          expiresAt: Date.now() + CLONE_IDEMPOTENCY_TTL_MS,
        });
      }

      return res.status(201).json(responsePayload);
    } catch (innerErr) {
      if (idempotencyKey) cloneIdempotencyMap.delete(idempotencyKey);
      throw innerErr;
    }
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/rooms/:roomCode/rename
 * Host renames a room session.
 */
router.post('/:roomCode/rename', async (req, res, next) => {
  try {
    const { roomCode } = req.params;
    const { quizTitle, adminPhone, password } = req.body;

    if (!roomCode) {
      return res.status(400).json({ success: false, error: 'Room code is required.' });
    }
    if (!quizTitle || !quizTitle.trim()) {
      return res.status(400).json({ success: false, error: 'Quiz title cannot be empty.' });
    }

    const normalizedCode = roomCode.trim().toUpperCase();
    const query = { roomCode: normalizedCode };
    if (adminPhone) {
      query.adminPhone = adminPhone.trim().replace(/\D/g, '').slice(-10);
    }

    const room = await Room.findOne(query);
    if (!room) {
      return res.status(404).json({ success: false, error: 'Room session not found.' });
    }

    if (password && room.roomPassword !== password.trim()) {
      return res.status(401).json({ success: false, error: 'Incorrect room password / PIN.' });
    }

    room.quizTitle = quizTitle.trim();
    await room.save();

    res.json({
      success: true,
      message: 'Room session renamed successfully.',
      data: {
        roomCode: room.roomCode,
        quizTitle: room.quizTitle,
      },
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/rooms/:roomCode/delete or DELETE /api/rooms/:roomCode
 * Permanently deletes room session and student logs, releasing roomCode.
 */
const deleteRoomHandler = async (req, res, next) => {
  try {
    const { roomCode } = req.params;
    const adminPhone = req.body?.adminPhone || req.query?.adminPhone;
    const password = req.body?.password || req.query?.password;

    if (!roomCode) {
      return res.status(400).json({ success: false, error: 'Room code is required.' });
    }

    const normalizedCode = roomCode.trim().toUpperCase();
    const query = { roomCode: normalizedCode };
    if (adminPhone) {
      query.adminPhone = adminPhone.trim().replace(/\D/g, '').slice(-10);
    }

    const room = await Room.findOne(query);
    if (!room) {
      return res.status(404).json({ success: false, error: 'Room session not found.' });
    }

    if (password && room.roomPassword !== password.trim()) {
      return res.status(401).json({ success: false, error: 'Incorrect room password / PIN.' });
    }

    // 1. Delete Room record from MongoDB
    await Room.deleteOne({ _id: room._id });

    // 2. Clean up student attempt records associated with this room code
    await Student.updateMany(
      { 'attemptHistory.roomCode': normalizedCode },
      { $pull: { attemptHistory: { roomCode: normalizedCode } } }
    );

    // 3. Clean up any AI-generated questions associated with this room code
    await Question.deleteMany({ roomCode: normalizedCode });

    res.json({
      success: true,
      message: `Room "${normalizedCode}" deleted successfully. The code is now released for new sessions.`,
    });
  } catch (err) {
    next(err);
  }
};

router.post('/:roomCode/delete', deleteRoomHandler);
router.delete('/:roomCode', deleteRoomHandler);

module.exports = router;

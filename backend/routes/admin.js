const express = require('express');
const router = express.Router();
const Student = require('../models/Student');
const adminAuth = require('../middleware/adminAuth');
const { Parser } = require('@json2csv/plainjs');

const {
  verifyCaptcha,
  checkLockout,
  recordFailedAttempt,
  resetLockout,
  getLockoutKey,
} = require('../utils/security');

/**
 * POST /api/admin/login
 * Admin authentication endpoint with CAPTCHA and lockout protection.
 * Accepts { username, password, captchaId, captchaAnswer }.
 */
router.post('/login', async (req, res) => {
  try {
    const { username, password, captchaId, captchaAnswer } = req.body;
    const adminUser = String(username || 'admin').trim().toLowerCase();
    const lockoutKey = getLockoutKey(adminUser, req);
    const captchaLockKey = getLockoutKey('captcha:admin_login:' + adminUser, req);

    const lockoutStatus = checkLockout(lockoutKey);
    if (lockoutStatus.locked) {
      return res.status(429).json({
        success: false,
        locked: true,
        remainingSeconds: lockoutStatus.retryAfter,
        retryAfter: lockoutStatus.retryAfter,
        message: `Too many failed attempts. Please wait ${lockoutStatus.retryAfter} seconds.`,
        error: `Too many failed attempts. Please wait ${lockoutStatus.retryAfter} seconds.`,
      });
    }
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
      const fail = recordFailedAttempt(captchaLockKey, 'ADMIN_CAPTCHA_FAIL', adminUser, req.ip);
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

    if (!password || password.trim() !== process.env.ADMIN_PASSWORD) {
      const failResult = recordFailedAttempt(lockoutKey, 'ADMIN_LOGIN_FAIL', adminUser, req.ip);
      if (failResult.locked) {
        return res.status(429).json({
          success: false,
          locked: true,
          remainingSeconds: failResult.retryAfter,
          retryAfter: failResult.retryAfter,
          message: `Too many failed attempts. Please wait ${failResult.retryAfter} seconds.`,
          error: `Too many failed attempts. Please wait ${failResult.retryAfter} seconds.`,
        });
      }
      return res.status(401).json({
        success: false,
        error: 'Incorrect password. Please try again.',
      });
    }

    resetLockout(lockoutKey);

    res.json({
      success: true,
      message: 'Admin authenticated successfully.',
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// All routes below require admin authentication
router.use(adminAuth);

const { formatTimeMMSS, clampScore, normalizeSeconds: clampTime } = require('../utils/dataSanitizer');

/**
 * GET /api/admin/students
 * Returns all students with their current level, status, and per-level scores.
 * Supports optional query filters: branch, status, search (name or mobile).
 * Avoids N+1: single MongoDB query with field projection.
 */
router.get('/students', async (req, res, next) => {
  try {
    const { branch, status, search } = req.query;
    const filter = {};

    if (branch) filter.branch = branch;
    if (status) {
      filter.$or = [
        { status },
        { 'attemptHistory.status': status },
      ];
    }
    if (search) {
      const searchOr = [
        { name:   { $regex: search, $options: 'i' } },
        { mobile: { $regex: search, $options: 'i' } },
      ];
      if (filter.$or) {
        filter.$and = [
          { $or: filter.$or },
          { $or: searchOr },
        ];
        delete filter.$or;
      } else {
        filter.$or = searchOr;
      }
    }

    const students = await Student.find(filter)
      // Exclude heavy fields (shuffle maps, full answer arrays)
      .select('-quizSession -levels.answers -__v')
      .sort({ currentLevel: -1, totalScore: -1, createdAt: -1 })
      .lean();

    // Map each student to ensure levels, totalScore, and totalTimeTaken reflect their best or latest completed attempt if current attempt is empty
    const mapped = students.map((s) => {
      let levels = Array.isArray(s.levels) && s.levels.length > 0 ? s.levels : [];
      let totalScore = s.totalScore || 0;
      let totalTime = s.totalTimeTaken || 0;
      let statusVal = s.status;
      let currentLevel = s.currentLevel;

      // If active levels are empty but attemptHistory exists, pull latest/best completed attempt
      if (levels.length === 0 && Array.isArray(s.attemptHistory) && s.attemptHistory.length > 0) {
        const latestAttempt = [...s.attemptHistory].reverse()[0];
        if (latestAttempt) {
          totalScore = latestAttempt.totalScore ?? totalScore;
          totalTime = latestAttempt.totalTimeTaken ?? totalTime;
          statusVal = latestAttempt.status || statusVal;
          currentLevel = latestAttempt.levelReached || currentLevel;
          if (Array.isArray(latestAttempt.levelsSummary) && latestAttempt.levelsSummary.length > 0) {
            levels = latestAttempt.levelsSummary.map((lvl) => ({
              level: lvl.level,
              score: lvl.score || 0,
              timeTaken: lvl.timeTaken || 0,
            }));
          }
        }
      }

      const safeScore = clampScore(totalScore);
      const safeTime  = clampTime(totalTime);

      return {
        ...s,
        levels,
        totalScore: safeScore,
        totalTimeTaken: safeTime,
        timeTakenFormatted: formatTimeMMSS(safeTime),
        status: statusVal,
        currentLevel,
      };
    });

    res.json({ success: true, count: mapped.length, data: mapped });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/admin/leaderboard
 * Returns Level-4 completers (from current run or attemptHistory), sorted by:
 *   1. totalScore DESC  (highest score wins)
 *   2. totalTimeTaken ASC  (faster time wins on tie)
 *
 * This is the final selection ranking.
 */
router.get('/leaderboard', async (req, res, next) => {
  try {
    const completers = await Student.find({
      $or: [
        { status: 'completed' },
        { 'attemptHistory.status': 'completed' },
        { 'attemptHistory.levelReached': { $gte: 4 } },
        { currentLevel: { $gte: 4 }, 'levels.level': 4 },
      ],
    })
      .select('name mobile branch totalScore totalTimeTaken levels attemptHistory status completedAt')
      .lean();

    const ranked = completers.map((s) => {
      const completedHistory = (s.attemptHistory || []).filter(
        (a) => a.status === 'completed' || (a.levelReached && a.levelReached >= 4)
      );
      let bestScore = s.totalScore || 0;
      let bestTime = s.totalTimeTaken || 0;
      let levels = Array.isArray(s.levels) ? s.levels : [];
      let completedAt = s.completedAt;

      for (const att of completedHistory) {
        if (att.totalScore > bestScore || (att.totalScore === bestScore && att.totalTimeTaken < bestTime)) {
          bestScore = att.totalScore;
          bestTime = att.totalTimeTaken;
          if (Array.isArray(att.levelsSummary) && att.levelsSummary.length > 0) {
            levels = att.levelsSummary;
          }
          if (att.attemptDate) completedAt = att.attemptDate;
        }
      }

      const safeScore = clampScore(bestScore);
      const safeTime  = clampTime(bestTime);

      return {
        name: s.name,
        mobile: s.mobile,
        branch: s.branch,
        totalScore: safeScore,
        totalTimeTaken: safeTime,
        timeTakenFormatted: formatTimeMMSS(safeTime),
        l1Score: levels.find((l) => l.level === 1)?.score ?? null,
        l2Score: levels.find((l) => l.level === 2)?.score ?? null,
        l3Score: levels.find((l) => l.level === 3)?.score ?? null,
        l4Score: levels.find((l) => l.level === 4)?.score ?? null,
        completedAt,
      };
    })
    .sort((a, b) => {
      if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
      return a.totalTimeTaken - b.totalTimeTaken;
    })
    .map((item, idx) => ({ ...item, rank: idx + 1 }));

    res.json({ success: true, data: ranked });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/admin/stats
 * Quick summary stats for the admin dashboard header.
 */
router.get('/stats', async (req, res, next) => {
  try {
    const [total, byStatus, completedCount] = await Promise.all([
      Student.countDocuments(),
      Student.aggregate([
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      Student.countDocuments({
        $or: [
          { status: 'completed' },
          { 'attemptHistory.status': 'completed' },
          { 'attemptHistory.levelReached': { $gte: 4 } },
        ],
      }),
    ]);

    const stats = { total, inProgress: 0, eliminated: 0, advanced: 0, completed: completedCount };
    byStatus.forEach(({ _id, count }) => {
      if (_id === 'in-progress') stats.inProgress = count;
      else if (_id === 'eliminated') stats.eliminated = count;
      else if (_id === 'advanced') stats.advanced = count;
      else if (_id in stats && _id !== 'completed') stats[_id] = count;
    });

    res.json({ success: true, data: stats });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/admin/export
 * Streams a CSV file containing all student data.
 * Columns: Name, Mobile, Branch, Status, CurrentLevel, L1-L4 scores, totals.
 */
router.get('/export', async (req, res, next) => {
  try {
    const students = await Student.find()
      .select('-quizSession -levels.answers -__v')
      .lean();

    const rows = students.map((s) => {
      let levels = Array.isArray(s.levels) && s.levels.length > 0 ? s.levels : [];
      let totalScore = s.totalScore || 0;
      let totalTime = s.totalTimeTaken || 0;
      let statusVal = s.status;
      let currentLevel = s.currentLevel;

      if (levels.length === 0 && Array.isArray(s.attemptHistory) && s.attemptHistory.length > 0) {
        const latestAttempt = [...s.attemptHistory].reverse()[0];
        if (latestAttempt) {
          totalScore = latestAttempt.totalScore ?? totalScore;
          totalTime = latestAttempt.totalTimeTaken ?? totalTime;
          statusVal = latestAttempt.status || statusVal;
          currentLevel = latestAttempt.levelReached || currentLevel;
          if (Array.isArray(latestAttempt.levelsSummary) && latestAttempt.levelsSummary.length > 0) {
            levels = latestAttempt.levelsSummary;
          }
        }
      }

      const safeScore = clampScore(totalScore);
      const safeTime  = clampTime(totalTime);

      return {
        Name:                 s.name,
        Mobile:               s.mobile,
        Branch:               s.branch,
        Status:               statusVal,
        CurrentLevel:         currentLevel,
        TotalScore:           safeScore,
        TotalTimeTaken_s:     safeTime,
        TotalTimeTaken_MMSS:  formatTimeMMSS(safeTime),
        Level1_Score:         levels.find((l) => l.level === 1)?.score ?? '',
        Level1_Time_s:        levels.find((l) => l.level === 1)?.timeTaken ?? '',
        Level2_Score:         levels.find((l) => l.level === 2)?.score ?? '',
        Level2_Time_s:        levels.find((l) => l.level === 2)?.timeTaken ?? '',
        Level3_Score:         levels.find((l) => l.level === 3)?.score ?? '',
        Level3_Time_s:        levels.find((l) => l.level === 3)?.timeTaken ?? '',
        Level4_Score:         levels.find((l) => l.level === 4)?.score ?? '',
        Level4_Time_s:        levels.find((l) => l.level === 4)?.timeTaken ?? '',
        RegisteredAt:         s.startedAt ? new Date(s.startedAt).toISOString() : '',
        CompletedAt:          s.completedAt ? new Date(s.completedAt).toISOString() : '',
      };
    });

    const parser = new Parser();
    const csv = parser.parse(rows);

    const filename = `quiz-results-${new Date().toISOString().slice(0, 10)}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
